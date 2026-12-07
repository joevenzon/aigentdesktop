import type { Memento } from './host';
import { readJsonObject, writeFileAtomic } from './json-files';

/**
 * Persists small JSON values in one file. Reads go to the file each time, so several app instances
 * that share the file see each other's updates. A file that cannot be read behaves as empty for reads
 * and is replaced on the next update.
 */
export class JsonMemento implements Memento {
  private writes: Promise<void> = Promise.resolve();

  constructor(private path: string) {}

  get<T>(key: string): T | undefined {
    return this.values()[key] as T | undefined;
  }

  /** Sets a value, or removes it when `value` is undefined. */
  update(key: string, value: unknown): Promise<void> {
    const operation = this.writes.then(async () => {
      const values = this.values();
      if (value === undefined) delete values[key];
      else values[key] = value;
      await writeFileAtomic(this.path, JSON.stringify(values, null, 2));
    });
    this.writes = operation.catch(() => undefined);
    return operation;
  }

  private values(): Record<string, unknown> {
    try { return readJsonObject(this.path); }
    catch { return {}; }
  }
}
