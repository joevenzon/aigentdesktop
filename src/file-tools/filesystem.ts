import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { BigIntStats } from "node:fs";

export interface ResolvedPath {
  requested: string;
  canonical: string;
  exists: boolean;
}

export interface FileSnapshot {
  bytes: Buffer;
  stat: BigIntStats;
}

/** Preserves pre-edit bytes and announces committed writes for chat change tracking. */
export interface FileMutationObserver {
  beforeReplace(target: ResolvedPath, original: Buffer | undefined): Promise<void>;
  afterReplace(target: ResolvedPath): Promise<void>;
}

export function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error("Request cancelled.");
  }
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export const compareNames = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export const slash = (value: string): string => value.split(path.sep).join("/");

/** Decode strictly: silently replacing invalid bytes could corrupt an edited file. */
export function decodeText(bytes: Buffer): string {
  let text: string;

  try {
    // Keep the BOM as a character so edits preserve it byte for byte.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(
      "Cannot decode this file as UTF-8. Convert its encoding before reading or editing it.",
    );
  }

  if (/[\u0000-\u0008\u000b\u000e-\u001a\u001c-\u001f]/u.test(text)) {
    throw new Error(
      "Unsupported binary content. Only UTF-8 text and supported images can be read.",
    );
  }

  return text;
}

/**
 * All tools share this policy and mutation queue. These checks are application
 * confinement, not an OS sandbox against hostile concurrent filesystem swaps.
 */
export class FileSystem {
  private readonly mutations = new Map<string, Promise<void>>();
  private readonly temporaryFiles = new Set<string>();

  private constructor(
    readonly baseFolder: string,
    readonly allowOutsideAccess: boolean,
    private readonly observer?: FileMutationObserver,
  ) {}

  static async create(baseFolder: string, allowOutsideAccess = false, observer?: FileMutationObserver): Promise<FileSystem> {
    const canonical = await fs.realpath(path.resolve(baseFolder));

    if (!(await fs.stat(canonical)).isDirectory()) {
      throw new Error(`Base folder must be an existing directory: ${baseFolder}`);
    }

    return new FileSystem(canonical, allowOutsideAccess, observer);
  }

  private assertAllowed(candidate: string): void {
    if (this.allowOutsideAccess) return;

    // path.relative compares components (and Windows drives/case) correctly.
    const relative = path.relative(this.baseFolder, candidate);

    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`Access denied outside base folder: ${candidate}`);
    }
  }

  async resolve(input = ".", allowMissing = false, signal?: AbortSignal): Promise<ResolvedPath> {
    checkCancelled(signal);

    if (input.includes("\0")) throw new Error("Paths must not contain NUL characters.");

    const requested = path.resolve(this.baseFolder, input);

    // Reject Windows device namespaces and alternate data streams. They do not
    // have the ordinary file/component semantics that this resolver validates.
    if (process.platform === "win32") {
      if (
        /^\\\\[?.]\\/u.test(requested) ||
        requested.slice(path.parse(requested).root.length).includes(":")
      ) {
        throw new Error("Windows device paths and alternate data streams are not supported.");
      }
    }

    this.assertAllowed(requested);

    let root = this.baseFolder;

    if (this.allowOutsideAccess) {
      // Start at the common ancestor instead of unnecessarily inspecting every
      // ancestor from the volume root (some OS accounts cannot inspect those).
      while (true) {
        const relative = path.relative(root, requested);
        if (
          relative !== ".." &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative)
        )
          break;
        const parent = path.dirname(root);
        if (parent === root) {
          root = path.parse(requested).root;
          break;
        }
        root = parent;
      }
    }
    const components = path.relative(root, requested).split(path.sep).filter(Boolean);
    let current = root;
    let canonical = await fs.realpath(root);
    this.assertAllowed(canonical);

    for (let index = 0; index < components.length; index++) {
      checkCancelled(signal);
      current = path.join(current, components[index]!);
      let entry;

      try {
        entry = await fs.lstat(current);
      } catch (error) {
        if (!allowMissing || !isMissing(error)) throw error;

        // Every existing ancestor has already passed both checks. Project the
        // missing suffix onto its canonical parent without creating anything.
        canonical = path.join(canonical, ...components.slice(index));
        this.assertAllowed(canonical);
        return { requested, canonical, exists: false };
      }

      try {
        canonical = await fs.realpath(current);
      } catch (error) {
        if (entry.isSymbolicLink() && isMissing(error)) {
          throw new Error(`Dangling link cannot be accessed: ${current}`);
        }

        throw error;
      }

      this.assertAllowed(canonical);
      const target = entry.isSymbolicLink() ? await fs.stat(current) : entry;

      if (index < components.length - 1 && !target.isDirectory()) {
        throw new Error(`Path component is not a directory: ${current}`);
      }

      if (!target.isDirectory() && !target.isFile()) {
        throw new Error(`Special files are not supported: ${current}`);
      }
    }

    return { requested, canonical, exists: true };
  }

  async directory(input?: string, signal?: AbortSignal): Promise<ResolvedPath> {
    const resolved = await this.resolve(input, false, signal);

    if (!(await fs.stat(resolved.canonical)).isDirectory()) {
      throw new Error(`Expected a directory: ${resolved.requested}`);
    }

    return resolved;
  }

  async snapshot(input: string, signal?: AbortSignal): Promise<FileSnapshot> {
    const resolved = await this.resolve(input, false, signal);
    const handle = await fs.open(resolved.canonical, "r");

    try {
      const stat = await handle.stat({ bigint: true });

      if (!stat.isFile()) throw new Error(`Expected a regular file: ${resolved.requested}`);
      checkCancelled(signal);
      const bytes = await handle.readFile({ signal });
      checkCancelled(signal);
      return { bytes, stat };
    } finally {
      await handle.close();
    }
  }

  display(absolute: string): string {
    const relative = path.relative(this.baseFolder, absolute);
    return slash(relative === "" ? "." : path.isAbsolute(relative) ? absolute : relative);
  }

  /** Queue by canonical target, so two different links cannot bypass the lock. */
  async mutate<T>(
    input: string,
    operation: (target: ResolvedPath) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const initial = await this.resolve(input, true, signal);
    const key = process.platform === "win32" ? initial.canonical.toLowerCase() : initial.canonical;
    const previous = this.mutations.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = previous.then(() => gate);
    this.mutations.set(key, pending);

    try {
      await previous;
      checkCancelled(signal);
      const fresh = await this.resolve(input, true, signal);

      if (fresh.canonical !== initial.canonical) {
        throw new Error(`Conflict: the target changed while waiting to write: ${input}`);
      }

      return await operation(fresh);
    } finally {
      release();
      if (this.mutations.get(key) === pending) this.mutations.delete(key);
    }
  }

  /**
   * Prepare beside the target, check for observable external changes, then
   * rename atomically. There is deliberately no non-atomic overwrite fallback.
   */
  async replace(
    target: ResolvedPath,
    bytes: Buffer,
    original: FileSnapshot | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    let fresh = await this.resolve(target.requested, true, signal);
    this.assertSameTarget(target, fresh);

    // Create parents one component at a time, revalidating before every mkdir.
    const missing: string[] = [];
    let parent = path.dirname(fresh.canonical);

    while (true) {
      const resolved = await this.resolve(parent, true, signal);
      if (resolved.exists) {
        await this.directory(parent, signal);
        break;
      }

      missing.push(parent);
      parent = path.dirname(parent);
    }

    for (const directory of missing.reverse()) {
      await this.resolve(directory, true, signal);
      await fs.mkdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await this.directory(directory, signal);
    }

    fresh = await this.resolve(target.requested, true, signal);
    this.assertSameTarget(target, fresh);
    const temporary = path.join(
      path.dirname(fresh.canonical),
      `.file-interface-${randomUUID()}.tmp`,
    );
    this.temporaryFiles.add(temporary);
    let created = false;

    try {
      await this.resolve(temporary, true, signal);
      const mode = original ? Number(original.stat.mode & 0o7777n) : 0o666;
      const handle = await fs.open(temporary, "wx", mode);
      created = true;

      try {
        await handle.writeFile(bytes);
        if (original) await handle.chmod(mode);
        await handle.sync();
      } finally {
        await handle.close();
      }

      fresh = await this.resolve(target.requested, true, signal);
      this.assertSameTarget(target, fresh);

      // Save chat originals before the final conflict check and atomic replacement.
      await this.observer?.beforeReplace(fresh, original?.bytes);
      fresh = await this.resolve(target.requested, true, signal);
      this.assertSameTarget(target, fresh);

      if (original) {
        if (!fresh.exists) throw new Error(`Conflict: file was removed: ${target.requested}`);
        const current = await this.snapshot(fresh.requested, signal);
        const keys = ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode"] as const;

        if (
          keys.some((key) => original.stat[key] !== current.stat[key]) ||
          !original.bytes.equals(current.bytes)
        ) {
          throw new Error(
            `Conflict: file changed externally; no replacement applied: ${target.requested}`,
          );
        }
      } else if (fresh.exists) {
        throw new Error(`Conflict: a file appeared before creation: ${target.requested}`);
      }

      fresh = await this.resolve(target.requested, true, signal);
      this.assertSameTarget(target, fresh);
      checkCancelled(signal);
      await fs.rename(temporary, fresh.canonical);
      await this.observer?.afterReplace(fresh);
    } finally {
      if (created) await fs.rm(temporary, { force: true });
      this.temporaryFiles.delete(temporary);
    }
  }

  private assertSameTarget(initial: ResolvedPath, fresh: ResolvedPath): void {
    if (initial.canonical !== fresh.canonical) {
      throw new Error(`Conflict: filesystem target changed: ${initial.requested}`);
    }
  }

  async drain(): Promise<void> {
    await Promise.all(this.mutations.values());
    await Promise.all([...this.temporaryFiles].map((file) => fs.rm(file, { force: true })));
  }
}
