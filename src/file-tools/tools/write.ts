import { FileSystem } from "../filesystem.js";
import type { WriteInput } from "../schemas.js";
import { fileReference } from "../references.js";

export async function writeTool(
  files: FileSystem,
  input: WriteInput,
  signal?: AbortSignal,
): Promise<string> {
  return files.mutate(
    input.path,
    async (target) => {
      const original = target.exists ? await files.snapshot(target.requested, signal) : undefined;
      const bytes = Buffer.from(input.content, "utf8");
      await files.replace(target, bytes, original, signal);
      return `Wrote ${bytes.length} bytes to ${fileReference(files, target.requested, 1)}.`;
    },
    signal,
  );
}
