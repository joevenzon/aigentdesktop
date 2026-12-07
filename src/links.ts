/** Only user-clicked web and email links may leave the chat page. */
export function safeLinkUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 10000 || /[\u0000-\u0020\u007f]/.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) return undefined;
    if (url.protocol === 'mailto:' && !url.pathname) return undefined;
    return url.toString();
  } catch { return undefined; }
}
