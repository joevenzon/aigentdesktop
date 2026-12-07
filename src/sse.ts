/** Parse SSE with UTF-8, arbitrary chunk boundaries, CR/LF, and multiline data. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  let first = true;
  const line = (value: string): string | undefined => {
    if (first) { value = value.replace(/^\uFEFF/, ''); first = false; }
    if (!value) { const event = data.length ? data.join('\n') : undefined; data = []; return event; }
    if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
    return undefined;
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let match: RegExpExecArray | null;
      while ((match = /\r\n|\r|\n/.exec(buffer))) {
        if (!done && match[0] === '\r' && match.index === buffer.length - 1) break;
        const event = line(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
        if (event !== undefined) yield event;
      }
      if (done) {
        if (buffer) { const event = line(buffer); if (event !== undefined) yield event; }
        if (data.length) yield data.join('\n');
        break;
      }
      if (buffer.length > 32 * 1024 * 1024) throw new Error('The API sent an oversized SSE event.');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
