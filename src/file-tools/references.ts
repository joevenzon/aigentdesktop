import { FileSystem } from "./filesystem.js";

/** Explicit links preserve unusual names and point to the resolved workspace file. */
export function fileReference(files: FileSystem, absolute: string, line?: number): string {
  const label = `${files.display(absolute)}${line === undefined ? "" : `:${line}`}`.replace(
    /[\\`*_[\]<>]/gu,
    "\\$&",
  );
  const destination = encodeURI(absolute.replaceAll("\\", "/")).replace(
    /[?#()[\]]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `[${label}](<${destination}${line === undefined ? "" : `:${line}`}>)`;
}
