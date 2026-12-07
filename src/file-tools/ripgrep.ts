import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import { checkCancelled, FileSystem } from "./filesystem.js";
import { discover, globMatcher, isSearchFileIgnored, type Candidate } from "./discovery.js";
import type { GrepInput } from "./schemas.js";
import { fileReference } from "./references.js";

const execFileAsync = promisify(execFile);
const MAX_JSON_LINE = 1024 * 1024;
const MAX_PROCESS_OUTPUT = 32 * 1024 * 1024;
const MAX_RESULT_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_FILES = 64;
const MAX_BATCH_ARGUMENT_BYTES = 12_000;

interface SearchLine {
  number: number;
  text: string;
  match: boolean;
}

export interface SearchFile {
  path: string;
  absolute: string;
  lines: SearchLine[];
}

export interface SearchResult {
  files: SearchFile[];
  matches: number;
  limited: boolean;
}

interface JsonField {
  text?: string;
  bytes?: string;
}

interface RgEvent {
  type: string;
  data: {
    path?: JsonField;
    lines?: JsonField;
    line_number?: number;
    binary_offset?: number | null;
  };
}

function fieldText(field?: JsonField): string {
  if (field?.text !== undefined) return field.text;
  if (field?.bytes !== undefined) return Buffer.from(field.bytes, "base64").toString("utf8");
  throw new Error("Ripgrep returned an invalid JSON field.");
}

/** Scan in bounded chunks so a late NUL cannot leak partial binary matches. */
async function isBinary(
  files: FileSystem,
  candidate: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const resolved = await files.resolve(candidate, false, signal);
  const handle = await fs.open(resolved.canonical, "r");

  try {
    if (!(await handle.stat()).isFile()) throw new Error(`Expected a regular file: ${candidate}`);
    const buffer = Buffer.alloc(64 * 1024);

    while (true) {
      checkCancelled(signal);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return false;
      if (buffer.subarray(0, bytesRead).includes(0)) return true;
    }
  } finally {
    await handle.close();
  }
}

export class Ripgrep {
  private readonly children = new Set<ChildProcess>();
  private readonly pending = new Set<Promise<void>>();

  constructor(readonly executable: string) {}

  async verify(): Promise<void> {
    try {
      const { stdout } = await execFileAsync(this.executable, ["--version"], {
        windowsHide: true,
        timeout: 5_000,
        maxBuffer: 16_384,
      });

      if (!stdout.startsWith("ripgrep "))
        throw new Error("Executable did not identify itself as ripgrep.");
    } catch (error) {
      throw new Error(
        `Cannot run ripgrep (${this.executable}). Reinstall Aigent Desktop to restore its bundled copy, or install rg on PATH. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async search(files: FileSystem, input: GrepInput, signal?: AbortSignal): Promise<SearchResult> {
    const root = await files.resolve(input.path, false, signal);
    const stat = await fs.stat(root.canonical);
    const result: SearchResult = { files: [], matches: 0, limited: false };
    let resultBytes = 0;
    let activeFile: SearchFile | undefined;
    let stopAfter: number | undefined;
    const candidateNames = new Map<string, string>();

    const receive = (event: RgEvent): boolean => {
      checkCancelled(signal);

      if (event.type === "begin") {
        const absolute = fieldText(event.data.path);
        const display = candidateNames.get(absolute);
        if (display === undefined)
          throw new Error("Ripgrep returned a path outside its validated candidates.");
        activeFile = { path: display, absolute, lines: [] };
      } else if (event.type === "match" || event.type === "context") {
        if (!activeFile || !Number.isSafeInteger(event.data.line_number)) {
          throw new Error("Ripgrep returned invalid line information.");
        }

        const number = event.data.line_number!;
        const match = event.type === "match" && result.matches < input.limit;
        const text = fieldText(event.data.lines);

        if (match) {
          result.matches++;

          if (result.matches === input.limit) {
            result.limited = true;
            stopAfter = number + input.context;
          }
        }

        if (stopAfter === undefined || number <= stopAfter) {
          resultBytes +=
            Buffer.byteLength(text) +
            Buffer.byteLength(fileReference(files, activeFile.absolute, number)) +
            32;
          if (resultBytes > MAX_RESULT_BYTES - 4_096)
            throw new Error("Search output exceeds 2 MiB. Narrow the pattern, limit, or context.");

          // JSON context groups can touch or overlap. Merge by line number.
          const previous = activeFile.lines.at(-1);
          if (previous?.number === number) previous.match ||= match;
          else activeFile.lines.push({ number, text, match });
        }

        if (stopAfter !== undefined && number >= stopAfter) {
          result.files.push(activeFile);
          activeFile = undefined;
          return true;
        }
      } else if (event.type === "end") {
        if (event.data.binary_offset !== null && event.data.binary_offset !== undefined) {
          // Also honor rg's binary detection if a file changed after preflight.
          if (activeFile) result.matches -= activeFile.lines.filter((line) => line.match).length;
        } else if (activeFile?.lines.some((line) => line.match)) {
          result.files.push(activeFile);
        }

        activeFile = undefined;
        if (result.limited) return true;
      }

      return false;
    };

    const run = async (batch: Candidate[]): Promise<void> => {
      candidateNames.clear();
      const paths: string[] = [];

      for (const candidate of batch) {
        // Revalidate immediately before handing a path to the subprocess.
        const fresh = await files.resolve(candidate.absolute, false, signal);
        paths.push(fresh.requested);
        candidateNames.set(fresh.requested, candidate.relative);
      }

      await this.batch(paths, input, files.baseFolder, receive, signal);
    };

    // Validate regexes even when discovery is empty. An explicit '-' reads an
    // empty pipe, preventing rg from searching its working directory instead.
    await this.batch([], input, files.baseFolder, () => false, signal);

    if (stat.isFile()) {
      if (
        globMatcher(input.glob)(files.display(root.requested)) &&
        !(await isSearchFileIgnored(files, root.requested, signal)) &&
        !(await isBinary(files, root.requested, signal))
      ) {
        await run([{ absolute: root.requested, relative: files.display(root.requested) }]);
      }
    } else if (stat.isDirectory()) {
      let batch: Candidate[] = [];
      let argumentBytes = 0;

      for await (const candidate of discover(files, root.requested, {
        gitignore: true,
        glob: input.glob,
        signal,
      })) {
        if (await isBinary(files, candidate.absolute, signal)) continue;
        // Count UTF-16 generously as well as UTF-8 for Windows command limits.
        const size =
          Math.max(Buffer.byteLength(candidate.absolute), candidate.absolute.length * 2) + 3;

        if (
          batch.length &&
          (batch.length >= MAX_BATCH_FILES || argumentBytes + size > MAX_BATCH_ARGUMENT_BYTES)
        ) {
          await run(batch);
          if (result.limited) break;
          batch = [];
          argumentBytes = 0;
        }

        batch.push(candidate);
        argumentBytes += size;
      }

      if (!result.limited && batch.length) await run(batch);
    } else {
      throw new Error(`Expected a regular file or directory: ${input.path}`);
    }

    return result;
  }

  private async batch(
    paths: string[],
    input: GrepInput,
    cwd: string,
    receive: (event: RgEvent) => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    checkCancelled(signal);
    const args = [
      "--no-config",
      "--no-ignore",
      "--hidden",
      "--json",
      "--color",
      "never",
      "--sort",
      "path",
      "--threads",
      "1",
      "--context",
      String(input.context),
      ...(input.ignoreCase ? ["--ignore-case"] : []),
      ...(input.literal ? ["--fixed-strings"] : []),
      "--regexp",
      input.pattern,
      "--",
      ...(paths.length ? paths : ["-"]),
    ];

    const job = new Promise<void>((resolve, reject) => {
      const child = spawn(this.executable, args, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.children.add(child);
      child.stdin.end();
      let buffer = "";
      let outputBytes = 0;
      let stderr = "";
      let failure: Error | undefined;
      let complete = false;

      const stop = (): void => {
        child.kill();
      };
      const cancel = (): void => {
        failure = new Error("Request cancelled.");
        stop();
      };

      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (failure || complete) return;

        try {
          outputBytes += Buffer.byteLength(chunk);
          if (outputBytes > MAX_PROCESS_OUTPUT)
            throw new Error("Ripgrep output exceeds 32 MiB. Narrow the search.");
          buffer += chunk;

          while (true) {
            const newline = buffer.indexOf("\n");
            if (newline < 0) break;
            if (Buffer.byteLength(buffer.slice(0, newline)) > MAX_JSON_LINE)
              throw new Error("Ripgrep returned an oversized line; narrow the search.");
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);

            if (line && receive(JSON.parse(line) as RgEvent)) {
              complete = true;
              stop();
              break;
            }
          }

          if (Buffer.byteLength(buffer) > MAX_JSON_LINE)
            throw new Error("Ripgrep returned an oversized line; narrow the search.");
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error));
          stop();
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 16_384)
          stderr += chunk.toString("utf8").slice(0, 16_384 - stderr.length);
      });
      child.on("error", (error) => {
        failure = error;
      });
      child.on("close", (code) => {
        this.children.delete(child);
        signal?.removeEventListener("abort", cancel);

        if (failure) reject(failure);
        else if (complete || code === 0 || code === 1) resolve();
        else
          reject(
            new Error(
              `Ripgrep search failed (exit ${code}): ${stderr.trim() || "process terminated unexpectedly"}`,
            ),
          );
      });
    });

    this.pending.add(job);
    try {
      await job;
    } finally {
      this.pending.delete(job);
    }
  }

  async close(): Promise<void> {
    for (const child of this.children) child.kill();
    await Promise.allSettled(this.pending);
  }
}
