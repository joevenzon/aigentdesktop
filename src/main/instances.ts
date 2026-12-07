import { createHash } from 'node:crypto';
import { createConnection, createServer, type Server } from 'node:net';
import { userInfo } from 'node:os';
import { resolve, sep } from 'node:path';

/** Normalizes a folder path so that the same folder always produces the same key (case-insensitive on Windows). */
export function workspaceKey(folder: string, platform = process.platform): string {
  let path = resolve(folder);
  if (path.length > 1 && path.endsWith(sep) && !/^[a-z]:\\$/i.test(path)) path = path.slice(0, -1);
  const normalized = platform === 'win32' ? path.toLowerCase() : path;
  return createHash('sha256').update(normalized).digest('hex').slice(0, 32);
}

/** Returns the pipe or socket path that the instance owning `key` listens on. Per user, so users never collide. */
export function instancePipe(key: string, platform = process.platform): string {
  const user = createHash('sha256').update(userInfo().username).digest('hex').slice(0, 8);
  return platform === 'win32' ? `\\\\.\\pipe\\aigent-desktop-${user}-${key}` : `/tmp/aigent-desktop-${user}-${key}.sock`;
}

/** Sends one request to the instance that owns `pipe`. Resolves false when no instance answers. */
export function signalInstance(pipe: string, request: object, timeoutMs = 2000): Promise<boolean> {
  return new Promise(resolvePromise => {
    const socket = createConnection(pipe);
    const finish = (delivered: boolean) => { clearTimeout(timer); socket.destroy(); resolvePromise(delivered); };
    const timer = setTimeout(() => finish(false), timeoutMs);

    // The owner answers "ok" once it has handled the request.
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.once('data', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * Claims the instance lock for `pipe` by listening on it. Resolves the server when this process now
 * owns the lock, or undefined when another live instance owns it. Each incoming request is passed to
 * `onRequest` and acknowledged. Closing the returned server releases the lock.
 */
export function claimInstance(pipe: string, onRequest: (request: Record<string, unknown>) => void): Promise<Server | undefined> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer(socket => {
      let buffer = '';
      socket.setEncoding('utf8');

      // Requests are one JSON line each; malformed input is ignored.
      socket.on('data', chunk => {
        buffer += chunk;
        const end = buffer.indexOf('\n');
        if (end < 0) return;
        try { onRequest(JSON.parse(buffer.slice(0, end))); } catch { /* Ignore malformed requests. */ }
        socket.end('ok');
      });
      socket.on('error', () => undefined);
    });

    // Another instance listening already means the lock is taken.
    server.once('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') resolvePromise(undefined);
      else reject(error);
    });
    server.listen(pipe, () => resolvePromise(server));
  });
}

/**
 * Makes this process the only instance for `pipe`: when another instance already owns it, sends it
 * `request` (for example, to focus its window) and resolves undefined. Retries briefly so that two
 * instances starting at the same moment settle on one owner.
 */
export async function acquireInstance(pipe: string, request: object, onRequest: (request: Record<string, unknown>) => void): Promise<Server | undefined> {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await signalInstance(pipe, request)) return undefined;
    const server = await claimInstance(pipe, onRequest);
    if (server) return server;
    await new Promise(resolveWait => setTimeout(resolveWait, 100 * (attempt + 1)));
  }
  throw new Error('Another Aigent Desktop instance holds this folder but does not respond.');
}
