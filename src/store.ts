import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Session, Turn } from './types';
import { restoreReasoningParts } from './reasoning';

export type SessionSummary = Pick<Session, 'id' | 'title' | 'createdAt' | 'updatedAt' | 'forkedFrom' | 'workspace'>;

/**
 * Returns the main workspace folder a chat belongs to, or undefined when it cannot be determined.
 * Chats saved before the folder was recorded fall back to their file-change or agents.md location.
 */
export function sessionWorkspace(session: Pick<Session, 'workspace' | 'fileChangesWorkspace' | 'workspaceInstructions'>): string | undefined {
  return session.workspace ?? session.fileChangesWorkspace
    ?? (session.workspaceInstructions ? dirname(session.workspaceInstructions.path) : undefined);
}

/** Compares workspace folders by resolved path, ignoring case on Windows where the file system does. */
export function sameWorkspace(a: string, b: string): boolean {
  const normalize = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  return normalize(a) === normalize(b);
}

export function createSession(): Session {
  const now = new Date().toISOString();
  return { version: 1, id: randomUUID(), title: 'New chat', createdAt: now, updatedAt: now, turns: [] };
}
export function forkSession(source: Session, turnId: string): { session: Session; draft: Pick<Turn, 'text' | 'images' | 'enabledTools'> } {
  const index = source.turns.findIndex(turn => turn.id === turnId);
  if (index === -1) throw new Error('The selected user message was not found.');
  const selected = source.turns[index]!;
  const session = createSession();
  session.workspaceInstructions = structuredClone(source.workspaceInstructions);
  session.workspace = sessionWorkspace(source);
  session.modelProfileId = source.modelProfileId;
  session.reasoningEfforts = structuredClone(source.reasoningEfforts);
  session.title = `${source.title.slice(0, 65)} (fork)`;
  session.turns = structuredClone(source.turns.slice(0, index));
  session.forkedFrom = { sessionId: source.id, turnId };
  return { session, draft: { text: selected.text, images: structuredClone(selected.images),
    ...(selected.enabledTools === undefined ? {} : { enabledTools: [...selected.enabledTools] }) } };
}

export class SessionStore {
  private writes: Promise<void> = Promise.resolve();
  constructor(private directory: string) {}
  private path(id: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Invalid session id.');
    return join(this.directory, `${id}.json`);
  }
  async list(): Promise<SessionSummary[]> {
    await this.writes;
    await fs.mkdir(this.directory, { recursive: true });
    const files = (await fs.readdir(this.directory)).filter(file => /^[0-9a-f-]{36}\.json$/i.test(file));
    const entries = await Promise.all(files.map(async (file): Promise<SessionSummary | undefined> => {
      try { const session = await this.load(file.slice(0, -5));
        return { id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt, forkedFrom: session.forkedFrom,
          workspace: sessionWorkspace(session) };
      } catch { return undefined; } // Keep corrupt files on disk for manual recovery.
    }));
    return entries.filter((entry): entry is SessionSummary => !!entry).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async load(id: string): Promise<Session> {
    await this.writes;
    const session = JSON.parse(await fs.readFile(this.path(id), 'utf8')) as Session;
    if (session.version !== 1 || session.id !== id || !Array.isArray(session.turns)) throw new Error('Unsupported or damaged chat session.');
    for (const turn of session.turns) {
      restoreReasoningParts(turn);
      // Live activity describes an in-flight request that cannot survive a restart.
      delete turn.activity;
      if (turn.status === 'running') {
        turn.status = 'stopped';
        for (const part of turn.parts) {
          if ((part.kind === 'reasoning' || part.kind === 'tool') && part.startedAt !== undefined && part.endedAt === undefined) {
            const checkpoint = Date.parse(session.updatedAt);
            part.endedAt = Math.max(part.startedAt, Number.isFinite(checkpoint) ? checkpoint : part.startedAt);
          }
          if (part.kind === 'tool' && (part.status === 'running' || part.status === 'queued' || part.status === 'awaiting_approval')) {
            if (part.waitingStartedAt !== undefined) {
              part.waitingMs = (part.waitingMs ?? 0) + Math.max(0, Date.parse(session.updatedAt) - part.waitingStartedAt || 0);
              part.waitingStartedAt = undefined;
            }
            part.status = 'cancelled'; part.result = 'Aigent closed before a result was recorded.';
          }
        }
        turn.parts.push({ id: randomUUID(), kind: 'error', text: 'Generation was interrupted when Aigent closed. Send a follow-up to continue.' });
      }
    }
    return session;
  }
  save(session: Session): Promise<void> {
    const path = this.path(session.id);
    // Snapshot before enqueueing: later mutations cannot change an earlier checkpoint.
    const snapshot = JSON.stringify(session);
    const operation = this.writes.then(async () => {
      await fs.mkdir(this.directory, { recursive: true });
      const temp = `${path}.${randomUUID()}.tmp`;
      await fs.writeFile(temp, snapshot, { mode: 0o600 });
      await fs.rename(temp, path);
    });
    this.writes = operation.catch(() => undefined);
    return operation;
  }
  delete(id: string): Promise<void> {
    const path = this.path(id);
    const operation = this.writes.then(() => fs.rm(path, { force: true }));
    this.writes = operation.catch(() => undefined);
    return operation;
  }
}
