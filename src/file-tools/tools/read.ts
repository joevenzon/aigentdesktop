import * as fs from "node:fs/promises";
import { checkCancelled, decodeText, FileSystem } from "../filesystem.js";
import type { ReadInput } from "../schemas.js";
import { fileReference } from "../references.js";

export const TEXT_BYTE_LIMIT = 51_200;

// Keep returned images small enough to avoid overwhelming model requests and chat history.
export const IMAGE_BYTE_LIMIT = 6 * 1024 * 1024;

type ReadResult = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> };

/** Identifies image formats accepted by the model APIs from their file signatures. */
export function imageMime(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "image/webp";
  return undefined;
}

/** Returns intact image bytes or a bounded page of UTF-8 lines with continuation links. */
export async function readTool(
  files: FileSystem,
  input: ReadInput,
  signal?: AbortSignal,
): Promise<ReadResult> {
  const target = await files.resolve(input.path, false, signal);
  const handle = await fs.open(target.canonical, "r");
  let bytes: Buffer;
  let mime: string | undefined;

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`Expected a regular file: ${target.requested}`);

    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    mime = imageMime(header.subarray(0, bytesRead));

    if (mime && stat.size > IMAGE_BYTE_LIMIT) {
      throw new Error(
        `Image exceeds the ${IMAGE_BYTE_LIMIT}-byte payload ceiling; image bytes are never truncated.`,
      );
    }

    checkCancelled(signal);
    // The positional header read leaves the handle's sequential offset at zero.
    bytes = await handle.readFile({ signal });
    checkCancelled(signal);
  } finally {
    await handle.close();
  }

  if (mime) {
    if (bytes.length > IMAGE_BYTE_LIMIT)
      throw new Error("Image grew beyond the image payload ceiling during reading.");
    return { content: [{ type: "image", data: bytes.toString("base64"), mimeType: mime }] };
  }

  const text = decodeText(bytes);
  // Keep terminators attached to their lines, preserving LF and CRLF exactly.
  const lines = text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const start = input.offset - 1;

  if (start >= lines.length) {
    return {
      content: [
        {
          type: "text",
          text: `[Offset ${input.offset} is beyond the file (${lines.length} lines); empty result.] ${fileReference(files, target.requested)}`,
        },
      ],
    };
  }

  const selected: string[] = [];
  let usedBytes = 0;

  for (let index = start; index < lines.length && selected.length < input.limit; index++) {
    checkCancelled(signal);
    const line = lines[index]!;
    const size = Buffer.byteLength(line, "utf8");

    if (usedBytes + size > TEXT_BYTE_LIMIT) {
      if (selected.length === 0) {
        // Line-only pagination cannot represent an intra-line continuation.
        // Fail explicitly instead of silently discarding a long line's tail.
        throw new Error(
          `Line ${index + 1} is ${size} bytes, exceeding the ${TEXT_BYTE_LIMIT}-byte text ceiling. Line-based pagination cannot return this oversized line; split it before reading.`,
        );
      }

      break;
    }

    selected.push(line);
    usedBytes += size;
  }

  const content: ReadResult["content"] = [{ type: "text", text: selected.join("") }];
  const next = start + selected.length + 1;

  if (next <= lines.length) {
    content.push({
      type: "text",
      text: `[Truncated after ${selected.length} lines / ${usedBytes} bytes. Next offset: ${next}.] ${fileReference(files, target.requested, next)}`,
    });
  }

  return { content };
}
