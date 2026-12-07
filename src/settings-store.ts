import { unwatchFile, watchFile } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { Configuration, ConfigurationChange, ConfigurationInspection, ConfigurationTarget, Disposable } from './host';
import { readJsonObject, writeFileAtomic } from './json-files';

const PREFIX = 'aigent.';

/** One setting's schema entry; only the default is used here. */
export interface SettingSchema { default?: unknown }

/** One settings file and the last values read from it. */
interface Layer { path: string; values: Record<string, unknown>; problem?: string }

/**
 * Implements {@link Configuration} over two JSON files (E6): user settings and workspace
 * settings, where workspace values override user values. Files store full keys such as `aigent.maxIterations`;
 * callers use the short key (`maxIterations`). Defaults come from the settings schema.
 *
 * Both files are polled for external edits. A file that cannot be parsed keeps its last good values and
 * is reported by {@link problems}, so callers can fail closed. Writes rewrite the whole file; comments
 * in an edited file are not preserved.
 */
export class JsonSettingsStore implements Configuration, Disposable {
  private user: Layer;
  private workspace: Layer;
  private listeners = new Set<(change: ConfigurationChange) => void>();
  private writes: Promise<void> = Promise.resolve();
  private watching = false;

  /**
   * @param userPath Path of the user settings file; it need not exist yet.
   * @param workspacePath Path of the workspace settings file; it need not exist yet. Undefined when no
   *   workspace is open: the workspace layer is then empty and cannot be written.
   * @param schema Setting schemas keyed by full key, for example `aigent.maxIterations`.
   */
  constructor(userPath: string, private workspacePath: string | undefined, private schema: Record<string, SettingSchema>) {
    this.user = { path: userPath, values: {} };
    this.workspace = { path: workspacePath ?? '', values: {} };
    this.reloadAll();
  }

  get<T>(key: string, fallback: T): T {
    const full = PREFIX + key;
    const value = this.workspace.values[full] ?? this.user.values[full] ?? this.schema[full]?.default;
    return (value === undefined ? fallback : structuredClone(value)) as T;
  }

  inspect<T>(key: string): ConfigurationInspection<T> | undefined {
    const full = PREFIX + key;
    const clone = (value: unknown) => value === undefined ? undefined : structuredClone(value) as T;
    return { defaultValue: clone(this.schema[full]?.default), globalValue: clone(this.user.values[full]),
      workspaceValue: clone(this.workspace.values[full]) };
  }

  /** Sets one value in the target file, or removes it when `value` is undefined, then notifies listeners. */
  update(key: string, value: unknown, target: ConfigurationTarget): Promise<void> {
    return this.updateMany({ [key]: value }, target);
  }

  /** Sets several values in the target file with one write and one notification. Undefined values are removed. */
  async updateMany(changes: Record<string, unknown>, target: ConfigurationTarget): Promise<void> {
    const unknown = Object.keys(changes).filter(key => !(PREFIX + key in this.schema));
    if (unknown.length) throw new Error(`Unknown setting: ${unknown.map(key => PREFIX + key).join(', ')}`);
    if (target === 'workspace' && !this.workspacePath) throw new Error('No workspace is open.');
    const layer = target === 'user' ? this.user : this.workspace;

    // Serialize writes and start from the file on disk, so concurrent edits by other instances survive.
    const operation = this.writes.then(async () => {
      const values = readJsonObject(layer.path);
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) delete values[PREFIX + key];
        else values[PREFIX + key] = value;
      }
      await writeFileAtomic(layer.path, JSON.stringify(values, null, 2) + '\n');
      this.apply(layer, values, undefined);
    });
    this.writes = operation.catch(() => undefined);
    await operation;
  }

  /** Describes settings files that currently fail to parse. Empty when both files are valid. */
  problems(): string[] {
    return [this.user, this.workspace].flatMap(layer => layer.problem ? [layer.problem] : []);
  }

  /** Registers a listener for value changes from this store or from external edits. Starts watching on first use. */
  onDidChange(listener: (change: ConfigurationChange) => void): Disposable {
    this.listeners.add(listener);
    if (!this.watching) {
      this.watching = true;
      for (const layer of this.layers()) watchFile(layer.path, { interval: 1000 }, () => this.reload(layer));
    }
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  /** Rereads one file now; also used by the file watcher. */
  reload(layer: Layer = this.user): void {
    try {
      this.apply(layer, readJsonObject(layer.path), undefined);
    } catch (error) {
      // Keep the last good values; a half-saved edit must not drop restrictions.
      const problem = `Could not read ${layer.path}: ${error instanceof Error ? error.message : String(error)}`;
      this.apply(layer, layer.values, problem);
    }
  }

  /** Rereads both files. */
  reloadAll(): void { for (const layer of this.layers()) this.reload(layer); }

  /** Lists the layers backed by a file. */
  private layers(): Layer[] { return this.workspacePath ? [this.user, this.workspace] : [this.user]; }

  /** Stores new values for a layer and reports which aigent keys changed. */
  private apply(layer: Layer, values: Record<string, unknown>, problem: string | undefined): void {
    const keys = new Set([...Object.keys(layer.values), ...Object.keys(values)]);
    const changed = [...keys].filter(key => key.startsWith(PREFIX) && !isDeepStrictEqual(layer.values[key], values[key]));
    const problemChanged = layer.problem !== problem;
    layer.values = values;
    layer.problem = problem;
    if (!changed.length && !problemChanged) return;

    // A key matches its own name and every enclosing section (`bash.enabled` also matches `bash`).
    const affected = changed.map(key => key.slice(PREFIX.length));
    const change: ConfigurationChange = {
      affects: key => problemChanged || affected.some(name => name === key || name.startsWith(key + '.'))
    };
    for (const listener of [...this.listeners]) listener(change);
  }

  dispose(): void {
    this.listeners.clear();
    if (this.watching) for (const layer of this.layers()) unwatchFile(layer.path);
    this.watching = false;
  }
}
