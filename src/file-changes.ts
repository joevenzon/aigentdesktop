import { createHash, randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { promises as fs } from 'node:fs';
import { decodeText, FileSystem, isMissing, slash, type FileMutationObserver, type ResolvedPath } from './file-tools/filesystem';

/** Describes a file's net changes against its first pre-edit version in a chat. */
export interface FileChange {
  id: string;
  path: string;
  added: number;
  removed: number;
  binary?: boolean;
}

interface OriginalFile { id: string; path: string; existed: boolean; committed: boolean }
interface Manifest { version: 1; files: OriginalFile[] }

/** Counts inserted and deleted lines using a shortest edit path, preserving line endings. */
export function countLineChanges(original: string, current: string): Pick<FileChange, 'added' | 'removed'> {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const before = lines(original), after = lines(current);
  let start = 0, endBefore = before.length, endAfter = after.length;

  // Strip unchanged edges so small edits in large files need only a small frontier.
  while (start < endBefore && start < endAfter && before[start] === after[start]) start++;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--; endAfter--;
  }
  const beforeMiddle = before.slice(start, endBefore), afterMiddle = after.slice(start, endAfter);
  const beforeValues = new Set(beforeMiddle), afterValues = new Set(afterMiddle);

  // Lines absent from the other version cannot match. Removing them keeps broad rewrites cheap.
  const a = beforeMiddle.filter(line => afterValues.has(line));
  const b = afterMiddle.filter(line => beforeValues.has(line));
  const removed = beforeMiddle.length - a.length, added = afterMiddle.length - b.length;
  const n = a.length, m = b.length;
  if (!n || !m) return { added: added + m, removed: removed + n };
  const frontier = new Map<number, number>([[1, 0]]);

  for (let distance = 0; distance <= n + m; distance++) {
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const left = frontier.get(diagonal - 1) ?? -Infinity;
      const right = frontier.get(diagonal + 1) ?? -Infinity;
      let x = diagonal === -distance || (diagonal !== distance && left < right) ? right : left + 1;
      let y = x - diagonal;

      // Follow matching lines for free before choosing another insertion or deletion.
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      frontier.set(diagonal, x);
      if (x >= n && y >= m) return { added: added + (distance + m - n) / 2, removed: removed + (distance + n - m) / 2 };
    }
  }
  throw new Error('Could not compute file changes.');
}

/**
 * Stores immutable pre-edit bytes of each file a chat changes, outside the workspace, and restores
 * the chat's changed-file list. Each chat has its own storage folder named by its session ID.
 */
export class FileChanges implements FileMutationObserver {
  private readonly originals = new Map<string, OriginalFile>();
  private writes: Promise<void> = Promise.resolve();

  private constructor(private files: FileSystem, private storage: FileSystem, private directory: string,
    private changed: () => Promise<void> | void) {}

  /**
   * Loads saved originals for a chat. `storageRoot` is the app-data folder for all chats' originals;
   * it is created if missing, but the chat's own folder is created only at the first approved mutation.
   */
  static async create(workspace: string, storageRoot: string, sessionId: string,
    changed: () => Promise<void> | void = () => undefined): Promise<FileChanges> {
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error('Invalid session id for file changes.');
    const files = await FileSystem.create(workspace);
    await fs.mkdir(storageRoot, { recursive: true, mode: 0o700 });
    const storage = await FileSystem.create(storageRoot);
    const directory = join(storage.baseFolder, sessionId);
    const tracker = new FileChanges(files, storage, directory, changed);
    const manifest = await tracker.storagePath('manifest.json');

    try {
      const saved: Manifest = JSON.parse(await fs.readFile(manifest, 'utf8'));
      if (saved.version !== 1 || !Array.isArray(saved.files)) throw new Error('Unsupported file changes manifest.');
      for (const entry of saved.files) {
        if (!entry || typeof entry.path !== 'string' || typeof entry.existed !== 'boolean'
          || typeof entry.committed !== 'boolean') throw new Error('Invalid file changes manifest.');
        const target = await files.resolve(entry.path, true);
        const expected = tracker.entry(target, entry.existed);
        if (entry.id !== expected.id || entry.path !== expected.path) throw new Error('Invalid file changes manifest path.');
        tracker.originals.set(entry.id, entry);
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return tracker;
  }

  /** Builds a stable canonical identity and keeps internal snapshots out of tracked mutations. */
  private entry(target: ResolvedPath, existed: boolean): OriginalFile {
    const local = relative(this.files.baseFolder, target.canonical);
    if (local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) {
      throw new Error('The chat workspace changed. Start a new chat to edit files in this workspace.');
    }
    const path = slash(local);
    const key = process.platform === 'win32' ? path.toLowerCase() : path;
    return { id: createHash('sha256').update(key).digest('hex'), path, existed, committed: false };
  }

  /** Saves the original before replacement; repeated edits never replace the saved baseline. */
  beforeReplace(target: ResolvedPath, original: Buffer | undefined): Promise<void> {
    const entry = this.entry(target, original !== undefined);
    const operation = this.writes.then(async () => {
      if (this.originals.get(entry.id)?.committed) return;
      await this.storageDirectory();
      const originalPath = await this.storagePath(`${entry.id}.original`);

      // Uncommitted snapshots belong to failed attempts and may be refreshed before a retry.
      await fs.writeFile(originalPath, original ?? Buffer.alloc(0), { mode: 0o600 });
      this.originals.set(entry.id, entry);
      try { await this.save(); }
      catch (error) { this.originals.delete(entry.id); throw error; }
    });
    this.writes = operation.catch(() => undefined);
    return operation;
  }

  /** Publishes only committed replacements, even if cancellation arrives after the atomic rename. */
  async afterReplace(target: ResolvedPath): Promise<void> {
    const id = this.entry(target, true).id;
    const operation = this.writes.then(async () => {
      const entry = this.originals.get(id);
      if (!entry) throw new Error('The file original was not saved before replacement.');
      // A completed rename owns this baseline even if checkpointing fails; later writes retry the save.
      entry.committed = true;
      await this.save();
    });
    this.writes = operation.catch(() => undefined);
    await operation;
    await this.changed();
  }

  /** Compares tracked files to their saved bytes; restored files disappear from the visible list. */
  async list(): Promise<FileChange[]> {
    await this.writes;
    const changes: FileChange[] = [];
    for (const entry of this.originals.values()) {
      if (!entry.committed) continue;
      const original = await this.original(entry.id);
      const target = await this.files.resolve(entry.path, true);
      const current = target.exists ? (await this.files.snapshot(entry.path)).bytes : Buffer.alloc(0);
      if (original.equals(current) && entry.existed === target.exists) continue;

      // Binary originals remain reviewable without pretending they have meaningful text line counts.
      let counts: Pick<FileChange, 'added' | 'removed'>, binary = false;
      try { counts = countLineChanges(decodeText(original), decodeText(current)); }
      catch { counts = { added: 0, removed: 0 }; binary = true; }
      changes.push({ id: entry.id, path: entry.path, ...counts, ...(binary ? { binary } : {}) });
    }
    return changes.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Returns a saved original only for a host-recorded file identity. */
  async original(id: string): Promise<Buffer> {
    if (!this.originals.has(id)) throw new Error('This file is not tracked by the chat.');
    return fs.readFile(await this.storagePath(`${id}.original`));
  }

  /** Resolves the live diff target from host-owned metadata, rejecting unknown file identities. */
  async target(id: string): Promise<{ path: string; name: string }> {
    const entry = this.originals.get(id);
    if (!entry) throw new Error('This file is not tracked by the chat.');
    const target = await this.files.resolve(entry.path);
    return { path: target.canonical, name: basename(entry.path) };
  }

  /** Creates confined private storage, refusing links that redirect snapshots elsewhere. */
  private async storageDirectory(): Promise<void> {
    const components = relative(this.storage.baseFolder, this.directory).split(sep);
    let current = this.storage.baseFolder;
    for (const component of components) {
      current = join(current, component);
      await this.storagePath(relative(this.directory, current));
      await fs.mkdir(current, { mode: 0o700 }).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      });
      await this.storagePath(relative(this.directory, current));
    }
  }

  /** Validates every storage access against storage-root confinement and rejects redirected paths. */
  private async storagePath(name: string): Promise<string> {
    const target = await this.storage.resolve(join(this.directory, name), true);
    if (target.requested !== target.canonical) throw new Error('Chat change storage must not contain symbolic links.');
    return target.canonical;
  }

  /** Atomically checkpoints file identities after their immutable originals are durable on disk. */
  private async save(): Promise<void> {
    const target = await this.storagePath('manifest.json');
    const temporary = await this.storagePath(`${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, JSON.stringify({ version: 1, files: [...this.originals.values()] } satisfies Manifest), { flag: 'wx', mode: 0o600 });
      await this.storagePath('manifest.json');
      await fs.rename(temporary, target);
    } finally { await fs.rm(temporary, { force: true }); }
  }
}
