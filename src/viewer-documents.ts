import { open, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Largest file the viewer loads. Larger files show a notice instead of their text. */
export const MAX_VIEW_BYTES = 10 * 1024 * 1024;

/** Most tabs the viewer keeps open; opening another closes the least recently opened tab. */
export const MAX_VIEW_TABS = 20;

/** Text the viewer shows for one file. `notice` explains why the text is empty or incomplete. */
export interface ViewText { text: string; notice?: string }

/**
 * Reads a file for display in the read-only viewer. Decodes UTF-8 (with or without a byte order mark)
 * and UTF-16 files that start with a byte order mark. Never throws for ordinary conditions: a missing
 * file, a folder, a file over `maxBytes`, or a binary file returns empty text with a notice, so a diff
 * can still show the other side. Unexpected read errors are reported the same way.
 */
export async function readViewText(path: string, maxBytes = MAX_VIEW_BYTES): Promise<ViewText> {
  // Check what is at the path before reading it.
  let size: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) return { text: '', notice: 'This path is not a file.' };
    size = info.size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { text: '', notice: 'This file does not exist.' };
    return { text: '', notice: `This file cannot be read: ${(error as Error).message}` };
  }
  if (size > maxBytes) {
    return { text: '', notice: `This file is too large to show (${megabytes(size)}; the limit is ${megabytes(maxBytes)}).` };
  }

  // Read at most the limit, in case the file grew after the size check.
  let data: Buffer;
  try {
    const handle = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(size, maxBytes) + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > maxBytes) return { text: '', notice: `This file is too large to show (the limit is ${megabytes(maxBytes)}).` };
      data = buffer.subarray(0, bytesRead);
    } finally { await handle.close(); }
  } catch (error) {
    return { text: '', notice: `This file cannot be read: ${(error as Error).message}` };
  }
  return decodeViewText(data);
}

/**
 * Decodes file contents for the viewer. UTF-16 needs a byte order mark; anything else is UTF-8.
 * Content with NUL bytes (outside UTF-16) is treated as binary and is not shown.
 */
export function decodeViewText(data: Buffer): ViewText {
  // A byte order mark names the encoding.
  if (data[0] === 0xff && data[1] === 0xfe) return { text: data.subarray(2).toString('utf16le') };
  if (data[0] === 0xfe && data[1] === 0xff) return { text: swapBytes(data.subarray(2)).toString('utf16le') };
  const utf8 = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? data.subarray(3) : data;

  // Text files do not contain NUL bytes; checking the start is enough to recognize binary formats.
  if (utf8.subarray(0, 64 * 1024).includes(0)) return { text: '', notice: 'This is a binary file and cannot be shown.' };
  return { text: utf8.toString('utf8') };
}

/** Returns a copy of big-endian UTF-16 data in little-endian order. An odd trailing byte is dropped. */
function swapBytes(data: Buffer): Buffer {
  const swapped = Buffer.alloc(data.length - (data.length % 2));
  for (let index = 0; index + 1 < data.length; index += 2) {
    swapped[index] = data[index + 1]!;
    swapped[index + 1] = data[index]!;
  }
  return swapped;
}

/** Formats a byte count for notices, such as "12.3 MB". */
function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What a viewer tab shows: one file, or a saved original beside the current file. */
export type ViewerDocumentKind = 'file' | 'diff';

/** One open viewer tab. `original` is set only for diffs and never changes after it is opened. */
export interface ViewerDocument {
  id: string;
  kind: ViewerDocumentKind;
  title: string;
  /** Absolute path of the file shown, or of the current side of a diff. */
  path: string;
  original?: string;
}

/**
 * Keeps the viewer's open tabs in the order they were opened, at most one tab of each kind per file,
 * and tracks the active tab. Opening a file that already has a tab of that kind reuses the tab, so a
 * second click on a link moves to the same tab. Holds no files or windows; the caller owns both.
 */
export class ViewerTabs {
  private readonly documents: ViewerDocument[] = [];
  private nextId = 1;
  private activeId: string | undefined;

  constructor(private readonly platform = process.platform, private readonly limit = MAX_VIEW_TABS) {}

  /**
   * Opens a tab for `path`, or reuses the tab of the same kind for that file and gives it the new
   * title and original. The tab becomes the active tab and moves to the end of the order.
   * Returns the tab and any tabs closed because the limit was reached.
   */
  open(kind: ViewerDocumentKind, path: string, title: string, original?: string): { document: ViewerDocument; closed: ViewerDocument[] } {
    const key = this.key(path);
    const index = this.documents.findIndex(item => item.kind === kind && this.key(item.path) === key);

    // Reuse the existing tab for this file, keeping its ID so the window can update it in place.
    const document: ViewerDocument = index >= 0
      ? { ...this.documents.splice(index, 1)[0]!, title, path, ...(kind === 'diff' ? { original: original ?? '' } : {}) }
      : { id: `view-${this.nextId++}`, kind, title, path, ...(kind === 'diff' ? { original: original ?? '' } : {}) };
    this.documents.push(document);
    this.activeId = document.id;

    // Close the oldest tabs beyond the limit.
    const closed = this.documents.length > this.limit ? this.documents.splice(0, this.documents.length - this.limit) : [];
    return { document, closed };
  }

  /** Closes a tab. When it was active, the most recently opened remaining tab becomes active. */
  close(id: string): ViewerDocument | undefined {
    const index = this.documents.findIndex(item => item.id === id);
    if (index < 0) return undefined;
    const [document] = this.documents.splice(index, 1);
    if (this.activeId === id) this.activeId = this.documents.at(-1)?.id;
    return document;
  }

  /** Makes an open tab active. Returns false for an unknown ID. */
  select(id: string): boolean {
    if (!this.get(id)) return false;
    this.activeId = id;
    return true;
  }

  /** Closes every tab. */
  clear(): void {
    this.documents.length = 0;
    this.activeId = undefined;
  }

  get(id: string): ViewerDocument | undefined { return this.documents.find(item => item.id === id); }
  get active(): ViewerDocument | undefined { return this.activeId === undefined ? undefined : this.get(this.activeId); }
  list(): readonly ViewerDocument[] { return this.documents; }

  /** Returns the open tabs that show `path`, of either kind. */
  forPath(path: string): ViewerDocument[] {
    const key = this.key(path);
    return this.documents.filter(item => this.key(item.path) === key);
  }

  /** Returns each file shown by an open tab once, so the caller can watch it for changes. */
  paths(): string[] {
    const unique = new Map<string, string>();
    for (const item of this.documents) if (!unique.has(this.key(item.path))) unique.set(this.key(item.path), item.path);
    return [...unique.values()];
  }

  /** Normalizes a path for comparison; Windows paths compare without regard to case. */
  private key(path: string): string {
    const full = resolve(path);
    return this.platform === 'win32' ? full.toLowerCase() : full;
  }
}
