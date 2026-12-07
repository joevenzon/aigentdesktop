import { checkCancelled, decodeText, FileSystem } from "../filesystem.js";
import type { EditInput } from "../schemas.js";
import { fileReference } from "../references.js";

export async function editTool(
  files: FileSystem,
  input: EditInput,
  signal?: AbortSignal,
): Promise<string> {
  return files.mutate(
    input.path,
    async (target) => {
      const original = await files.snapshot(target.requested, signal);
      const text = decodeText(original.bytes);

      // Locate every range in the original content before constructing anything.
      // Advancing by one character also counts overlapping occurrences.
      const ranges = input.edits
        .map((edit, index) => {
          checkCancelled(signal);
          const start = text.indexOf(edit.oldText);

          if (start < 0)
            throw new Error(`Edit ${index + 1}: oldText was not found; no edits applied.`);
          if (text.indexOf(edit.oldText, start + 1) >= 0) {
            throw new Error(
              `Edit ${index + 1}: oldText is ambiguous (multiple occurrences, including overlaps); no edits applied.`,
            );
          }

          return { start, end: start + edit.oldText.length, replacement: edit.newText };
        })
        .sort((left, right) => left.start - right.start);

      for (let index = 1; index < ranges.length; index++) {
        if (ranges[index]!.start < ranges[index - 1]!.end) {
          throw new Error("Edit ranges intersect; no edits applied. Adjacent ranges are allowed.");
        }
      }

      let cursor = 0;
      const pieces: string[] = [];
      let line = 1;
      const locations: number[] = [];
      const newlineCount = (value: string) => {
        let count = 0;
        for (let index = 0; index < value.length; index++) if (value[index] === "\n") count++;
        return count;
      };

      for (const range of ranges) {
        const unchanged = text.slice(cursor, range.start);
        line += newlineCount(unchanged);
        locations.push(line);
        line += newlineCount(range.replacement);
        pieces.push(unchanged, range.replacement);
        cursor = range.end;
      }

      pieces.push(text.slice(cursor));
      await files.replace(target, Buffer.from(pieces.join(""), "utf8"), original, signal);
      // A deletion at EOF can remove its starting line. Clamp links to a line
      // which still exists, including line 1 for an empty result.
      const totalLines = line + newlineCount(text.slice(cursor));
      const links = [...new Set(locations.map((location) => Math.min(location, totalLines)))].map(
        (location) => fileReference(files, target.requested, location),
      );
      return `Edited ${fileReference(files, target.requested)}: ${ranges.length} replacements applied.\nChanged locations (resulting file):\n${links.map((link) => `- ${link}`).join("\n")}`;
    },
    signal,
  );
}
