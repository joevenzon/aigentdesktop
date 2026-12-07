import { readFile } from 'node:fs/promises';
import type { SecretStorage } from './host';
import { writeFileAtomic } from './json-files';

/** Encrypts and decrypts the whole secrets file. The desktop app uses Electron safeStorage (DPAPI on Windows). */
export interface Cipher {
  encrypt(plain: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<string>;
}

/**
 * Stores API keys and MCP secrets as one encrypted file of name/value pairs (E8). Names follow the
 * scheme `aigent.profile.<credential>.<endpoint hash>`, `aigent.reviewer.…`, and `aigent.mcp.<name>`.
 *
 * Every read decrypts the file again, so several app instances see each other's changes. Writes in
 * this process are serialized and replace the file in one step. A file that exists but cannot be
 * decrypted makes every call reject, rather than silently losing the stored keys.
 */
export class CredentialStore implements SecretStorage {
  private writes: Promise<void> = Promise.resolve();

  constructor(private path: string, private cipher: Cipher) {}

  async get(key: string): Promise<string | undefined> {
    await this.writes;
    return (await this.load()).get(key);
  }

  /** Stores a value, or removes it when the value is blank. */
  store(key: string, value: string): Promise<void> {
    return this.change(values => {
      if (value.trim()) values.set(key, value.trim());
      else values.delete(key);
    });
  }

  delete(key: string): Promise<void> {
    return this.change(values => { values.delete(key); });
  }

  /** Returns the stored names that start with `prefix`, sorted. */
  async names(prefix: string): Promise<string[]> {
    await this.writes;
    return [...(await this.load()).keys()].filter(name => name.startsWith(prefix)).sort();
  }

  /** Applies one change to the current file contents and writes the encrypted result. */
  private change(update: (values: Map<string, string>) => void): Promise<void> {
    const operation = this.writes.then(async () => {
      const values = await this.load();
      update(values);
      await writeFileAtomic(this.path, await this.cipher.encrypt(JSON.stringify(Object.fromEntries(values))));
    });
    this.writes = operation.catch(() => undefined);
    return operation;
  }

  /** Decrypts and parses the file; entries that are not strings are ignored rather than trusted. */
  private async load(): Promise<Map<string, string>> {
    let data: Buffer;
    try {
      data = await readFile(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await this.cipher.decrypt(data));
    } catch (error) {
      throw new Error(`Could not decrypt the saved credentials: ${error instanceof Error ? error.message : String(error)}`);
    }
    const values = new Map<string, string>();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) if (typeof value === 'string') values.set(key, value);
    }
    return values;
  }
}
