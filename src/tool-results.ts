export const DEFAULT_MAX_TOOL_RESULT_CHARS = 20000;

/** Limit retained text; the notice is additional and image payloads are unaffected. */
export function truncateToolResultText(text: string, maxChars: number): string {
  if (maxChars === 0 || text.length <= maxChars) return text;
  let end = maxChars;
  // Avoid splitting a UTF-16 surrogate pair at the cutoff.
  const last = text.charCodeAt(end - 1), next = text.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
  return `${text.slice(0, end)}\n\n[Tool result truncated: showing ${end} of ${text.length} characters; ${text.length - end} characters omitted. Request a smaller or more specific result if needed.]`;
}
