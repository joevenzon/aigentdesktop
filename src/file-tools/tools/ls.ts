import * as fs from "node:fs/promises";
import { checkCancelled, compareNames, FileSystem } from "../filesystem.js";
import type { LsInput } from "../schemas.js";
import path from "node:path";
import { fileReference } from "../references.js";

export async function lsTool(
  files: FileSystem,
  input: LsInput,
  signal?: AbortSignal,
): Promise<string> {
  const directory = await files.directory(input.path, signal);
  const entries = await fs.readdir(directory.requested, { withFileTypes: true });
  checkCancelled(signal);
  entries.sort((left, right) => compareNames(left.name, right.name));
  const visible = entries.slice(0, input.limit);
  // Dirent information lists link names without resolving or traversing them.
  const names = visible.map((entry) =>
    entry.isFile()
      ? fileReference(files, path.join(directory.requested, entry.name))
      : entry.name + (entry.isDirectory() && !entry.isSymbolicLink() ? "/" : ""),
  );

  return `${names.join("\n")}${names.length ? "\n\n" : ""}${visible.length} entries.${entries.length > input.limit ? ` Truncated (${entries.length} total).` : ""}`;
}
