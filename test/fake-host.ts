import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatHost, Disposable, InputBoxOptions, Memento, QuickPickItem } from '../src/host';
import type { JsonRecord } from '../src/types';
import { JsonSettingsStore } from '../src/settings-store';
import { findBundledRipgrep } from '../src/ripgrep-path';

const schema = JSON.parse(readFileSync('settings-schema.json', 'utf8')).properties;

/** Options for {@link fakeHost}. Paths default to folders inside `directory`. */
export interface FakeHostOptions {
  /** Temporary folder that holds the workspace, the app data, and the settings files. */
  directory: string;
  /** Initial user settings, by short key. */
  user?: Record<string, unknown>;
  /** Answers each text prompt; the default cancels. */
  inputBox?: (options: InputBoxOptions) => string | undefined;
  /** Answers each confirmation; the default confirms. */
  confirm?: (message: string) => boolean;
}

/** Wraps a Map as a {@link Memento}. */
function mapMemento(values: Map<string, unknown>): Memento {
  return { get: <T>(key: string) => values.get(key) as T | undefined,
    update: async (key, value) => { if (value === undefined) values.delete(key); else values.set(key, value); } };
}

/**
 * Builds an in-memory {@link ChatHost} over a real {@link JsonSettingsStore}, for driving the chat core
 * in tests the same way the desktop app does. `config` reads and writes user settings by short key:
 * assigning or deleting a property rewrites the user settings file and notifies listeners immediately.
 */
export function fakeHost(options: FakeHostOptions) {
  const workspaceFolder = join(options.directory, 'workspace');
  const appData = join(options.directory, 'app');
  const userPath = join(appData, 'settings.json');
  mkdirSync(workspaceFolder, { recursive: true });
  mkdirSync(appData, { recursive: true });

  // Seed user settings in the on-disk form, with full keys.
  const full = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).map(([key, value]) => [`aigent.${key}`, value]));
  writeFileSync(userPath, JSON.stringify(full(options.user ?? {})));
  const store = new JsonSettingsStore(userPath, join(workspaceFolder, '.aigent', 'settings.json'), schema);

  // Direct edits stand in for a user editing settings.json while the app runs.
  const userValues = () => Object.fromEntries(Object.entries(JSON.parse(readFileSync(userPath, 'utf8')) as Record<string, unknown>)
    .map(([key, value]) => [key.replace(/^aigent\./, ''), value]));
  const rewrite = (values: Record<string, unknown>) => { writeFileSync(userPath, JSON.stringify(full(values))); store.reloadAll(); };
  const config = new Proxy({} as Record<string, any>, {
    get: (_target, key: string) => store.inspect(key)?.globalValue,
    set: (_target, key: string, value) => { rewrite({ ...userValues(), [key]: value }); return true; },
    deleteProperty: (_target, key: string) => { const values = userValues(); delete values[key]; rewrite(values); return true; }
  });

  // Every host call is recorded so tests can assert on it.
  const messages: JsonRecord[] = [];
  const secrets = new Map<string, string>();
  const globalState = new Map<string, unknown>(), workspaceState = new Map<string, unknown>();
  const openedLinks: string[] = [], openedFiles: Array<{ path: string; line?: number; column?: number }> = [];
  const diffs: Array<{ title: string; original: () => Promise<string>; currentPath: string }> = [];
  const prompts: InputBoxOptions[] = [], notifications: string[] = [], warnings: string[] = [];
  let listener: ((message: JsonRecord) => void) | undefined;

  const host: ChatHost = {
    version: '1.2.3-test', workspaceFolder,
    sessionsPath: join(appData, 'sessions'), changesPath: join(appData, 'changes'),
    configuration: store,
    onDidChangeConfiguration: change => store.onDidChange(change),
    secrets: { get: async key => secrets.get(key), store: async (key, value) => { secrets.set(key, value); },
      delete: async key => { secrets.delete(key); } },
    globalState: mapMemento(globalState), workspaceState: mapMemento(workspaceState),
    ui: {
      post: message => { messages.push(structuredClone(message)); },
      onMessage: callback => { listener = callback; return { dispose: () => { if (listener === callback) listener = undefined; } } as Disposable; },
      reveal: async () => undefined
    },
    dialogs: {
      inputBox: async prompt => { prompts.push(prompt); return options.inputBox?.(prompt); },
      confirm: async message => options.confirm?.(message) ?? true,
      quickPick: async <T extends QuickPickItem>() => undefined as T | undefined,
      notify: async message => { notifications.push(message); return undefined; },
      warn: message => { warnings.push(message); }
    },
    viewer: {
      openFile: async (path, line, column) => { openedFiles.push({ path, line, column }); },
      openDiff: async (title, original, currentPath) => { diffs.push({ title, original, currentPath }); }
    },
    openExternal: async url => { openedLinks.push(url); },
    ripgrepPath: () => findBundledRipgrep(process.cwd())
  };

  return { host, store, config, workspaceFolder, appData, userPath, messages, secrets, globalState, workspaceState,
    openedLinks, openedFiles, diffs, prompts, notifications, warnings,
    /** Sends a message as the chat UI would. */
    receive: (message: JsonRecord) => listener?.(message),
    dispose: () => store.dispose() };
}
