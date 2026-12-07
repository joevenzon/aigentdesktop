import type { ShellSessions } from './shell';
import type { JsonRecord } from './types';

/** Releases a listener or other resource owned by the caller. */
export interface Disposable { dispose(): void }

/** Names the settings file a write goes to. Workspace values override user values when read. */
export type ConfigurationTarget = 'user' | 'workspace';

/** Reports one setting's value in each layer, so callers can enforce which layer has authority. */
export interface ConfigurationInspection<T> {
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
}

/**
 * Reads and writes `aigent.*` settings by their short key (for example `maxIterations` or `bash.enabled`).
 * `get` returns the merged value (workspace over user over default); `inspect` returns each layer.
 */
export interface Configuration {
  get<T>(key: string, fallback: T): T;
  inspect<T>(key: string): ConfigurationInspection<T> | undefined;
  update(key: string, value: unknown, target: ConfigurationTarget): Promise<void>;
  /** Sets several values in one file at once, notifying listeners once. Undefined values are removed. */
  updateMany?(values: Record<string, unknown>, target: ConfigurationTarget): Promise<void>;
  /** Describes settings files that cannot be read. Tools stay disabled while any problem remains. */
  problems?(): string[];
}

/** Describes which settings changed, using the same short keys as {@link Configuration}. */
export interface ConfigurationChange { affects(key: string): boolean }

/** Stores credentials by name. Values never leave the store except to the request that needs them. */
export interface SecretStorage {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Persists small JSON values between runs, such as the last selected chat. */
export interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Promise<void>;
}

/** Options for a single-line text prompt shown by the host. */
export interface InputBoxOptions {
  title: string;
  prompt?: string;
  value?: string;
  password?: boolean;
  /** Returns an error message for invalid input, or undefined when the value can be accepted. */
  validate?: (value: string) => string | undefined;
}

/** One choice in a host list prompt. */
export interface QuickPickItem { label: string; description?: string }

/** Modal and non-modal prompts that the chat core needs from its host. */
export interface Dialogs {
  /** Asks for one line of text. Resolves undefined when the user cancels. */
  inputBox(options: InputBoxOptions): Promise<string | undefined>;
  /** Asks the user to confirm a destructive action. Resolves true only for the named action. */
  confirm(message: string, action: string): Promise<boolean>;
  /** Asks the user to choose one item. Resolves undefined when the user cancels. */
  quickPick<T extends QuickPickItem>(items: T[], options: { title?: string; placeHolder?: string }): Promise<T | undefined>;
  /** Shows a notification with optional actions. Resolves with the chosen action, if any. */
  notify(message: string, ...actions: string[]): Promise<string | undefined>;
  /** Shows a warning that needs no answer. */
  warn(message: string): void;
}

/** Opens read-only views of workspace files and of changed files against their saved originals. */
export interface Viewer {
  /** Shows an existing file, optionally scrolled to a 1-based line and column. */
  openFile(path: string, line?: number, column?: number): Promise<void>;
  /** Shows the saved original beside the current file at `currentPath`. */
  openDiff(title: string, original: () => Promise<string>, currentPath: string): Promise<void>;
}

/** Carries messages between the chat core and the chat UI. */
export interface UiChannel {
  post(message: JsonRecord): void;
  onMessage(listener: (message: JsonRecord) => void): Disposable;
  /** Brings the chat window to the front. */
  reveal(): Promise<void>;
}

/**
 * Supplies everything the chat core needs from the application that runs it.
 * The desktop app implements it with Electron; tests implement it with in-memory fakes.
 * One host serves exactly one workspace folder for its whole lifetime.
 */
export interface ChatHost {
  /** Application version shown in the settings panel. */
  readonly version: string;
  /** Absolute path of the open workspace folder. */
  readonly workspaceFolder: string;
  /** Folder for chat sessions shared by all workspaces. */
  readonly sessionsPath: string;
  /** Folder for saved originals of changed files; each chat uses a subfolder named by its ID. */
  readonly changesPath: string;
  readonly configuration: Configuration;
  onDidChangeConfiguration(listener: (change: ConfigurationChange) => void): Disposable;
  readonly secrets: SecretStorage;
  /** Values shared by every workspace. */
  readonly globalState: Memento;
  /** Values for this workspace only. */
  readonly workspaceState: Memento;
  readonly ui: UiChannel;
  readonly dialogs: Dialogs;
  readonly viewer: Viewer;
  /** Opens an HTTP, HTTPS, or mailto URL that was already validated by the caller. */
  openExternal(url: string): Promise<void>;
  /** Absolute path of the bundled ripgrep executable, or undefined to search PATH. */
  ripgrepPath(): string | undefined;
  /** Persistent per-chat Bash shells, or undefined when this host offers no Bash. */
  readonly shells?: ShellSessions;
}
