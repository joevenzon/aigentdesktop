export interface FileReference { path: string; line?: number; column?: number }
export interface FileMatch { start: number; end: number; reference: FileReference }

/** Pure syntax validation. No filesystem access, URI schemes, or commands. */
export function parseFileReference(raw: unknown, explicit = false): FileReference | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 10000) return undefined;
  let path = raw;
  const marked = !explicit && path.startsWith('@');
  if (marked) path = path.slice(1);
  const location = /:(\d+)(?::(\d+))?$/.exec(path);
  let line: number | undefined, column: number | undefined;
  if (location) {
    line = Number(location[1]); column = location[2] === undefined ? undefined : Number(location[2]);
    if (!Number.isSafeInteger(line) || line < 1 || (column !== undefined && (!Number.isSafeInteger(column) || column < 1))) return undefined;
    path = path.slice(0, location.index);
  }
  if (!path || path.trim() !== path || /[\u0000-\u001f\u007f<>"|?*]/.test(path) || (!explicit && /[@#]/.test(path))) return undefined;
  // A drive prefix is the only permitted colon. Reject URLs, UNC shares, and
  // drive-relative paths; opening a link must never dispatch an arbitrary URI.
  const drive = /^[a-z]:[\\/]/i.test(path);
  if ((drive ? path.slice(2) : path).includes(':') || /^[\\/]{2}/.test(path) || /[\\/]$/.test(path)) return undefined;
  const filename = path.split(/[\\/]/).at(-1)!;
  if (filename === '.' || filename === '..') return undefined;
  const hasExtension = /[^.\s]\.[\p{L}\p{N}_-]+$/u.test(filename) || /^\.[\p{L}\p{N}_-]+$/u.test(filename);
  if (!(explicit || marked) && (!hasExtension || (!/[\\/]/.test(path) && line === undefined))) return undefined;
  // Inline-code callers additionally constrain ambiguous, extensionless names.
  return { path, ...(line === undefined ? {} : { line }), ...(column === undefined ? {} : { column }) };
}

export function inlineFileReference(raw: string): FileReference | undefined {
  if (raw.includes('@') && !raw.startsWith('@') && !/[\\/]/.test(raw)) return undefined;
  const ref = parseFileReference(raw, !raw.startsWith('@'));
  if (!ref) return undefined;
  return raw.startsWith('@') || /[\\/]/.test(ref.path) || /\.[\p{L}\p{N}_-]+$/u.test(ref.path) ? ref : undefined;
}

/** Markdown destinations are percent-encoded; ordinary message text isn't. */
export function fileLinkDestination(raw: unknown): FileReference | undefined {
  if (typeof raw !== 'string') return undefined;
  try { return parseFileReference(decodeURIComponent(raw), true); } catch { return undefined; }
}

/** One pass over bounded tokens, including @"paths with spaces":30. */
export function findFileReferences(text: string): FileMatch[] {
  const matches: FileMatch[] = [];
  const tokens = /@?"[^"\r\n]+"(?::\d+(?::\d+)?)?|@?'[^'\r\n]+'(?::\d+(?::\d+)?)?|`[^`\r\n]+`|[^\s<>()[\]{}"'`,;]+/gu;
  for (const match of text.matchAll(tokens)) {
    let raw = match[0], end = match.index + raw.length;
    const quoted = /^@?["'`]/.test(raw);
    if (quoted) {
      const offset = raw.startsWith('@') ? 1 : 0, quote = raw[offset]!;
      const close = raw.lastIndexOf(quote);
      raw = raw.slice(offset + 1, close) + raw.slice(close + 1);
    } else {
      raw = raw.replace(/[.!:]+$/, ''); end = match.index + raw.length;
    }
    const reference = quoted ? inlineFileReference(raw) ?? (match[0].startsWith('@') ? parseFileReference(raw, true) : undefined) : parseFileReference(raw);
    if (reference) matches.push({ start: match.index, end, reference });
  }
  return matches;
}
