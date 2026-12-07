import * as fs from "node:fs/promises";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import picomatch from "picomatch";
import { checkCancelled, compareNames, FileSystem, isMissing, slash } from "./filesystem.js";

interface IgnoreLayer {
  directory: string;
  rules: Ignore;
}

export interface Candidate {
  absolute: string;
  relative: string;
}

export function globMatcher(pattern?: string): (relative: string) => boolean {
  if (pattern === undefined) return () => true;
  const match = picomatch(pattern, { dot: true, strictBrackets: true });
  return (relative) => match(pattern.includes("/") ? relative : path.posix.basename(relative));
}

/** Never read a linked ignore file, even if its link points back inside. */
async function loadIgnore(
  files: FileSystem,
  directory: string,
  signal?: AbortSignal,
): Promise<IgnoreLayer | undefined> {
  const filename = path.join(directory, ".gitignore");

  try {
    const stat = await fs.lstat(filename);
    if (stat.isSymbolicLink()) return undefined;
    const target = await files.resolve(filename, false, signal);
    if (!stat.isFile()) throw new Error(`Ignore file is not a regular file: ${filename}`);
    const content = await fs.readFile(target.canonical, { encoding: "utf8", signal });
    return { directory, rules: ignore().add(content) };
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function isIgnored(absolute: string, directory: boolean, layers: IgnoreLayer[]): boolean {
  let ignored = false;

  for (const layer of layers) {
    const relative = slash(path.relative(layer.directory, absolute)) + (directory ? "/" : "");
    const result = layer.rules.test(relative);
    if (result.ignored) ignored = true;
    if (result.unignored) ignored = false;
  }

  return ignored;
}

function isGitMetadata(name: string): boolean {
  return (process.platform === "win32" ? name.toLowerCase() : name) === ".git";
}

async function ignoreAncestors(
  files: FileSystem,
  directory: string,
  signal?: AbortSignal,
): Promise<{ layers: IgnoreLayer[]; excluded: boolean }> {
  const layers: IgnoreLayer[] = [];
  const relative = path.relative(files.baseFolder, directory);

  // Explicit outside searches start their ignore hierarchy at the search
  // directory; never inspect unrelated ancestors or a user's global rules.
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return { layers, excluded: false };
  }

  let current = files.baseFolder;

  for (const component of relative.split(path.sep)) {
    const layer = await loadIgnore(files, current, signal);
    if (layer) layers.push(layer);
    current = path.join(current, component);

    // Git cannot reinclude a file beneath an excluded parent directory.
    if (isGitMetadata(component) || isIgnored(current, true, layers)) {
      return { layers, excluded: true };
    }
  }

  return { layers, excluded: false };
}

/** Apply the same ignore policy to an explicitly requested regular file. */
export async function isSearchFileIgnored(
  files: FileSystem,
  absolute: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const directory = path.dirname(absolute);
  const { layers, excluded } = await ignoreAncestors(files, directory, signal);
  if (excluded || isGitMetadata(path.basename(absolute))) return true;
  const layer = await loadIgnore(files, directory, signal);
  if (layer) layers.push(layer);
  return isIgnored(absolute, false, layers);
}

/**
 * Yield validated regular files in deterministic path order. Discovery owns
 * ignore handling; ripgrep receives explicit files and no ambient config.
 */
export async function* discover(
  files: FileSystem,
  root: string,
  options: { gitignore?: boolean; glob?: string; signal?: AbortSignal } = {},
): AsyncGenerator<Candidate> {
  const { signal } = options;
  const search = await files.directory(root, signal);
  const match = globMatcher(options.glob);
  const ancestors = options.gitignore
    ? await ignoreAncestors(files, search.requested, signal)
    : { layers: [], excluded: false };
  if (ancestors.excluded) return;

  async function* walk(directory: string, inherited: IgnoreLayer[]): AsyncGenerator<Candidate> {
    checkCancelled(signal);
    await files.directory(directory, signal);
    const layers = [...inherited];

    if (options.gitignore) {
      const layer = await loadIgnore(files, directory, signal);
      if (layer) layers.push(layer);
    }

    const entries = await fs.readdir(directory, { withFileTypes: true });

    // Sorting directories as name + '/' makes depth-first output globally
    // ordered as paths, including cases such as "a.txt" versus "a/child".
    entries.sort((left, right) =>
      compareNames(
        left.name + (left.isDirectory() ? "/" : ""),
        right.name + (right.isDirectory() ? "/" : ""),
      ),
    );

    for (const entry of entries) {
      checkCancelled(signal);
      // Saved chat originals must not appear as duplicate workspace search results.
      if (entry.name.toLowerCase() === '.aigentcode') continue;
      if (options.gitignore && isGitMetadata(entry.name)) continue;
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue;

      const absolute = path.join(directory, entry.name);
      if (options.gitignore && isIgnored(absolute, entry.isDirectory(), layers)) continue;
      const resolved = await files.resolve(absolute, false, signal);

      if (entry.isDirectory()) {
        yield* walk(resolved.requested, layers);
      } else {
        const relative = slash(path.relative(search.requested, absolute));
        if (match(relative)) yield { absolute: resolved.requested, relative };
      }
    }
  }

  yield* walk(search.requested, ancestors.layers);
}
