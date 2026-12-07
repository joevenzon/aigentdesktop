import { FileSystem } from "../filesystem.js";
import { Ripgrep } from "../ripgrep.js";
import type { GrepInput } from "../schemas.js";
import { fileReference } from "../references.js";

export async function grepTool(
  files: FileSystem,
  ripgrep: Ripgrep,
  input: GrepInput,
  signal?: AbortSignal,
): Promise<string> {
  const result = await ripgrep.search(files, input, signal);
  const blocks = result.files.map((file) => {
    const rows: string[] = [];
    let previous = 0;

    for (const line of file.lines) {
      if (previous && line.number > previous + 1) rows.push("--");
      // Strip only the line terminator; leave matching text and indentation intact.
      rows.push(
        `${fileReference(files, file.absolute, line.number)}${line.match ? ":" : "-"}${line.text.replace(/\r?\n$/u, "")}`,
      );
      previous = line.number;
    }

    return rows.join("\n");
  });

  return `${blocks.join("\n\n")}${blocks.length ? "\n\n" : ""}${result.matches} matching lines.${result.limited ? " Stopped at the global match limit; additional matches may exist. Narrow the search or increase limit." : ""}`;
}
