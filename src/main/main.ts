import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, protocol, safeStorage, shell,
  type IpcMainEvent, type MenuItemConstructorOptions } from 'electron';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:net';
import { basename, join, normalize, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BashSessions } from '../bash-sessions';
import { ChatProvider } from '../chat-provider';
import type { ChatHost, Disposable } from '../host';
import { JsonMemento } from '../memento';
import { profileSecretKey } from '../profiles';
import { findBundledRipgrep } from '../ripgrep-path';
import { CredentialStore } from '../secrets';
import { SettingsService } from '../settings';
import { JsonSettingsStore } from '../settings-store';
import { setupProfile, testConnection, type SetupInput } from '../setup';
import type { JsonRecord, Theme } from '../types';
import { errorText, THEMES } from '../types';
import { electronDialogs } from './dialogs';
import { acquireInstance, instancePipe, workspaceKey } from './instances';
import { ViewerPane } from './viewer-pane';

// The app's pages load from this privileged scheme so the chat UI keeps its strict Content Security Policy.
protocol.registerSchemesAsPrivileged([{ scheme: 'aigent', privileges: { standard: true, secure: true } }]);

const MAX_RECENT = 10;
const appRoot = app.getAppPath();
const schema = JSON.parse(readFileSync(join(appRoot, 'settings-schema.json'), 'utf8')).properties;

/**
 * App data layout (E11): roaming data under %APPDATA%\Aigent Desktop, and the encrypted secrets file
 * under %LOCALAPPDATA%\Aigent Desktop because DPAPI ties it to this machine and account.
 */
const paths = {
  userData: app.getPath('userData'),
  localData: join(process.env.LOCALAPPDATA ?? app.getPath('userData'), app.getName()),
  get userSettings() { return join(this.userData, 'settings.json'); },
  get globalState() { return join(this.userData, 'state.json'); },
  get sessions() { return join(this.userData, 'sessions'); },
  get changes() { return join(this.userData, 'changes'); },
  get secrets() { return join(this.localData, 'secrets.bin'); },
  workspace(key: string) { return join(this.userData, 'workspaces', key); }
};

/** Finds the folder to open from the command line: `--folder <path>`, `--folder=<path>`, or a bare existing folder. */
function folderArgument(argv: string[]): string | undefined {
  const args = argv.slice(app.isPackaged ? 1 : 2);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--folder') return args[index + 1] && resolve(args[index + 1]!);
    if (arg.startsWith('--folder=')) return resolve(arg.slice('--folder='.length));
  }
  const bare = args.find(arg => !arg.startsWith('-'));
  try { return bare && statSync(bare).isDirectory() ? resolve(bare) : undefined; }
  catch { return undefined; }
}

const requestedFolder = folderArgument(process.argv);
const instanceKey = requestedFolder ? workspaceKey(requestedFolder) : 'welcome';

// Chromium's caches are per instance, so instances never share a locked cache folder.
app.setPath('sessionData', join(paths.userData, 'instances', instanceKey));

// Windows groups taskbar buttons by this ID; it matches the installer's appId so pinned shortcuts and
// running windows share one taskbar entry.
app.setAppUserModelId('com.aigent.desktop');

const globalState = new JsonMemento(paths.globalState);
const secrets = new CredentialStore(paths.secrets, {
  encrypt: async plain => {
    if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Secure storage is not available on this system.');
    return safeStorage.encryptStringAsync(plain);
  },
  decrypt: async data => (await safeStorage.decryptStringAsync(data)).result
});

let mainWindow: BrowserWindow | undefined;
let instanceServer: Server | undefined;

/** Returns recent folders, most recent first, dropping any that no longer exist. */
function recentFolders(): string[] {
  const saved = globalState.get<unknown>('recentFolders');
  return (Array.isArray(saved) ? saved : []).filter((folder): folder is string => {
    try { return typeof folder === 'string' && statSync(folder).isDirectory(); } catch { return false; }
  });
}

/** Moves `folder` to the top of the recent list. */
async function rememberFolder(folder: string): Promise<void> {
  const key = workspaceKey(folder);
  await globalState.update('recentFolders', [folder, ...recentFolders().filter(item => workspaceKey(item) !== key)].slice(0, MAX_RECENT));
}

/** Brings this instance's window to the front. */
function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Serves the app's own files from `media/` and `dist/`; everything else is refused. */
function registerAppProtocol(): void {
  protocol.handle('aigent', async request => {
    const url = new URL(request.url);
    if (url.host !== 'app') return new Response('Not found', { status: 404 });
    const relativePath = normalize(decodeURIComponent(url.pathname)).replace(/^[\\/]+/, '');
    const file = resolve(appRoot, relativePath);
    const inside = relative(appRoot, file);
    if (!/^(media|dist)[\\/]/.test(relativePath) || inside.startsWith('..') || inside.includes(`..${sep}`)) {
      return new Response('Not found', { status: 404 });
    }

    // The chat page is a template: each load gets a fresh script nonce.
    if (relativePath.replaceAll('\\', '/') === 'media/index.html') {
      const nonce = randomBytes(24).toString('hex');
      const html = (await readFile(file, 'utf8')).replaceAll('{{nonce}}', nonce)
        .replaceAll('{{cspSource}}', "'self'")
        .replaceAll('{{scriptUri}}', 'aigent://app/dist/app.js')
        .replaceAll('{{themeUri}}', 'aigent://app/media/theme.css')
        .replaceAll('{{styleUri}}', 'aigent://app/media/styles.css');
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return net.fetch(pathToFileURL(file).toString());
  });
}

/** Keeps a window on its own pages: navigation and new windows are refused, and links open only through the host. */
function lockDown(window: BrowserWindow): void {
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Offer the usual text editing commands, including spelling suggestions.
  window.webContents.on('context-menu', (_event, params) => {
    const items: MenuItemConstructorOptions[] = [
      ...params.dictionarySuggestions.slice(0, 5).map(suggestion => ({ label: suggestion, click: () => window.webContents.replaceMisspelling(suggestion) })),
      ...(params.dictionarySuggestions.length ? [{ type: 'separator' as const }] : []),
      { role: 'cut', enabled: params.editFlags.canCut }, { role: 'copy', enabled: params.editFlags.canCopy },
      { role: 'paste', enabled: params.editFlags.canPaste }, { type: 'separator' }, { role: 'selectAll' }
    ];
    Menu.buildFromTemplate(items).popup({ window });
  });
}

/** Starts another instance of this app with `args`, keeping a custom user data folder if one was given. */
function launchInstance(args: string[]): void {
  const userDataDir = app.commandLine.getSwitchValue('user-data-dir');
  const all = [...(app.isPackaged ? [] : [appRoot]), ...(userDataDir ? [`--user-data-dir=${userDataDir}`] : []), ...args];
  spawn(process.execPath, all, { detached: true, stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } }).unref();
}

/** Starts another instance for `folder`; that instance focuses an existing window for the folder or opens one. */
function launchFolder(folder: string): void { launchInstance(['--folder', folder]); }

/** Asks for a folder and opens it, in this instance when `here` is true and no window holds one yet. */
async function pickFolder(here: (folder: string) => Promise<void> | void): Promise<void> {
  const options = { title: 'Open Folder', properties: ['openDirectory' as const, 'createDirectory' as const] };
  const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
  if (!result.canceled && result.filePaths[0]) await here(result.filePaths[0]);
}

/** What the menu reaches in a workspace instance: the chat, its viewer pane, and their window. */
interface MenuWorkspace { chat: ChatProvider; viewer: ViewerPane; window: BrowserWindow }

/** The menu of this instance, kept so the chat page's menu button can show the same items. */
let appMenu: Menu | undefined;

/**
 * Returns the items of the app menu. `workspace` is set in a workspace instance so chat and viewer
 * commands can reach it. There, Ctrl+W closes the viewer's active tab, and the window once the
 * viewer is closed. Unpackaged builds add reload and developer tools for development.
 */
function menuItems(workspace?: MenuWorkspace): MenuItemConstructorOptions[] {
  const recent = recentFolders();
  const chat = workspace?.chat;

  // Folder commands, available in every window.
  const folderItems: MenuItemConstructorOptions[] = [
    { label: 'Open Folder…', accelerator: 'CmdOrCtrl+O', click: () => void pickFolder(launchFolder) },
    { label: 'Open Recent', enabled: recent.length > 0, submenu: recent.map(folder => ({ label: folder, click: () => launchFolder(folder) })) },
    { type: 'separator' }
  ];

  // Chat and viewer commands, only in a workspace window.
  const chatItems: MenuItemConstructorOptions[] = chat ? [
    { label: 'New Chat', accelerator: 'CmdOrCtrl+N', click: () => void chat.newChat() },
    { label: 'Settings', accelerator: 'CmdOrCtrl+,', click: () => void chat.openSettings() },
    { type: 'separator' }
  ] : [];
  const closeItems: MenuItemConstructorOptions[] = workspace ? [
    { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => { if (!workspace.viewer.closeActiveTab()) workspace.window.close(); } },
    { label: 'Close Viewer', accelerator: 'CmdOrCtrl+Shift+W', click: () => workspace.viewer.close() },
    { label: 'Close Window', click: () => workspace.window.close() }
  ] : [{ role: 'close' }];

  // Development tools stay out of packaged builds.
  const developerItems: MenuItemConstructorOptions[] = app.isPackaged ? [] : [
    { type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' },
    ...(workspace ? [{ label: 'Toggle Viewer Developer Tools', click: () => workspace.viewer.toggleDevTools() }] : [])
  ];

  return [...folderItems, ...chatItems, ...closeItems, { role: 'quit' }, ...developerItems];
}

/**
 * Sets the application menu. Windows hide the menu bar (see createWindow), so the menu serves
 * its keyboard shortcuts, and the chat page's menu button pops up the same items.
 */
function buildMenu(workspace?: MenuWorkspace): void {
  appMenu = Menu.buildFromTemplate(menuItems(workspace));
  Menu.setApplicationMenu(appMenu);
}

/**
 * Pops up the app menu in `window` at (`x`, `y`), given in the page's CSS pixels. The chat
 * page's menu button calls this with its bottom-left corner.
 */
function popupAppMenu(window: BrowserWindow, x: unknown, y: unknown): void {
  if (!appMenu || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const zoom = window.webContents.getZoomFactor();
  appMenu.popup({ window, x: Math.round(x * zoom), y: Math.round(y * zoom) });
}

/** Returns the window background that matches theme.css for the current theme; it shows before a page paints. */
function windowBackground(): string {
  return nativeTheme.shouldUseDarkColors ? '#1c1d20' : '#f7f7f8';
}

/**
 * Applies the user's theme setting to this instance and follows later changes to it, including edits
 * to the settings file. Electron passes the chosen theme to every page's prefers-color-scheme, so the
 * pages restyle themselves; only window backgrounds are repainted here. An unknown value follows the system.
 */
function followThemeSetting(store: JsonSettingsStore): void {
  const apply = () => {
    const theme = store.inspect<unknown>('theme')?.globalValue;
    nativeTheme.themeSource = THEMES.includes(theme as Theme) ? theme as Theme : 'system';
  };
  apply();
  store.onDidChange(change => { if (change.affects('theme')) apply(); });
}

// Repaint window backgrounds when the theme changes, from the setting or from the system.
nativeTheme.on('updated', () => {
  for (const window of BrowserWindow.getAllWindows()) window.setBackgroundColor(windowBackground());
});

/**
 * Creates a window for one of the app's pages, hidden until its first paint. The window has no
 * visible menu bar, not even on Alt, but the application menu stays attached so its shortcuts work.
 */
function createWindow(page: string, preload: string, options: Electron.BrowserWindowConstructorOptions): BrowserWindow {
  const window = new BrowserWindow({
    show: false, backgroundColor: windowBackground(), ...options,
    webPreferences: { preload: join(appRoot, 'dist', preload), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true }
  });
  window.setMenuBarVisibility(false);
  lockDown(window);
  window.once('ready-to-show', () => window.show());
  void window.loadURL(`aigent://app/media/${page}`);
  return window;
}

/**
 * Opens the settings shared by the welcome window and the chat, and applies their theme to this instance.
 * `folder` is undefined on the welcome screen.
 */
function openSettingsStore(folder: string | undefined): JsonSettingsStore {
  const store = new JsonSettingsStore(paths.userSettings, folder && join(folder, '.aigent', 'settings.json'), schema);
  followThemeSetting(store);
  return store;
}

/**
 * Shows the welcome window (E3). Without `folder`, it offers Open Folder and recent folders, plus model
 * setup when no profile exists. With `folder`, it shows only setup and calls `continueWith` once a profile is saved.
 */
function showWelcome(store: JsonSettingsStore, folder?: string, continueWith?: () => void): BrowserWindow {
  const settings = new SettingsService(store, { workspaceFolder: folder ?? paths.userData, bashSupported: false });
  const state = () => ({ version: app.getVersion(), recent: recentFolders(), needsSetup: !settings.hasProfiles(), folder });
  const window = createWindow('welcome.html', 'welcome-preload.js', { width: 640, height: 640, minWidth: 420, title: 'Aigent Desktop' });

  // Opening a folder hands it to its own instance and closes this one.
  const open = (target: string) => { launchFolder(target); window.close(); };
  const handlers: Record<string, (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown> = {
    'aigent:welcome:state': () => state(),
    'aigent:welcome:openFolder': () => pickFolder(open),
    'aigent:welcome:openRecent': (_event, target: unknown) => { if (typeof target === 'string' && recentFolders().includes(target)) open(target); },
    'aigent:welcome:removeRecent': async (_event, target: unknown) => {
      await globalState.update('recentFolders', recentFolders().filter(item => item !== target));
      buildMenu();
      return state();
    },
    'aigent:welcome:testConnection': (_event, input: SetupInput, apiKey: unknown) => testConnection(input, typeof apiKey === 'string' ? apiKey : ''),
    'aigent:welcome:saveProfile': async (_event, input: SetupInput, apiKey: unknown) => {
      try {
        // Save the key before the profile, so a profile never appears without its key.
        const profile = setupProfile(input);
        if (typeof apiKey === 'string' && apiKey.trim()) await secrets.store(profileSecretKey(profile), apiKey);
        await store.updateMany({ modelProfiles: [profile], defaultProfileId: profile.id }, 'user');
        if (continueWith) { continueWith(); window.close(); }
        return { ok: true, state: state() };
      } catch (error) { return { ok: false, message: errorText(error) }; }
    }
  };

  // Handlers belong to this window only; they are removed when it closes.
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...args) => event.sender === window.webContents ? handler(event, ...args) : undefined);
  }
  window.on('closed', () => { for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel); });
  return window;
}

/** Opens the chat window for `folder` and runs the chat core behind it until the window closes. */
async function openChat(folder: string, store: JsonSettingsStore): Promise<void> {
  const key = workspaceKey(folder);
  const workspaceState = new JsonMemento(join(paths.workspace(key), 'state.json'));
  const bounds = workspaceState.get<Electron.Rectangle>('windowBounds');
  const window = mainWindow = createWindow('index.html', 'preload.js', {
    width: bounds?.width ?? 1400, height: bounds?.height ?? 900, x: bounds?.x, y: bounds?.y, minWidth: 480, minHeight: 420,
    title: `${basename(folder)} — Aigent`
  });
  window.on('page-title-updated', event => event.preventDefault());

  // Messages from this window's chat UI, and the UI's saved view state.
  const listeners = new Set<(message: JsonRecord) => void>();
  const fromThisWindow = (event: IpcMainEvent) => event.sender === window.webContents;
  ipcMain.on('aigent:ui', (event, message) => {
    if (fromThisWindow(event) && message && typeof message === 'object') for (const listener of listeners) listener(message);
  });
  ipcMain.on('aigent:getState', event => { if (fromThisWindow(event)) event.returnValue = workspaceState.get('uiState') ?? null; });
  ipcMain.on('aigent:setState', (event, state) => { if (fromThisWindow(event)) void workspaceState.update('uiState', state); });
  ipcMain.on('aigent:menu:open', (event, x, y) => { if (fromThisWindow(event)) popupAppMenu(window, x, y); });

  // File links and changed files open in a read-only viewer pane on the right of this window.
  const viewer = new ViewerPane(appRoot, window);

  const host: ChatHost = {
    version: app.getVersion(), workspaceFolder: folder, sessionsPath: paths.sessions, changesPath: paths.changes,
    configuration: store,
    onDidChangeConfiguration: listener => store.onDidChange(listener),
    secrets, globalState, workspaceState,
    ui: {
      post: message => { if (!window.isDestroyed()) window.webContents.send('aigent:host', message); },
      onMessage: listener => { listeners.add(listener); return { dispose: () => { listeners.delete(listener); } } as Disposable; },
      reveal: async () => focusMainWindow()
    },
    dialogs: electronDialogs(appRoot, () => window.isDestroyed() ? undefined : window),
    viewer,
    openExternal: url => shell.openExternal(url),
    ripgrepPath: () => findBundledRipgrep(appRoot),
    shells: new BashSessions()
  };
  const chat = new ChatProvider(host);
  chat.attach();
  buildMenu({ chat, viewer, window });

  // A reload of the page starts the UI over; it says "ready" again before it receives state.
  window.webContents.on('did-start-loading', () => chat.uiReloaded());

  // Closing stops running chats and saves them before the window goes away.
  let closing = false;
  window.on('close', event => {
    if (closing) return;
    event.preventDefault();
    closing = true;
    if (!window.isMinimized() && !window.isMaximized()) void workspaceState.update('windowBounds', window.getBounds());
    viewer.dispose();
    void chat.shutdown().catch(() => undefined).finally(() => {
      store.dispose();
      window.destroy();
    });
  });
}

/** Starts this instance: a workspace window for a folder from the command line, or the welcome window. */
async function start(): Promise<void> {
  // Only one instance may own each folder (E2), and only one welcome window may be open.
  instanceServer = await acquireInstance(instancePipe(instanceKey), { type: 'focus' }, request => {
    if (request.type === 'focus') focusMainWindow();
  });
  if (!instanceServer) { app.quit(); return; }

  await app.whenReady();
  registerAppProtocol();
  buildMenu();

  if (!requestedFolder) {
    mainWindow = showWelcome(openSettingsStore(undefined));
    return;
  }

  // A folder that cannot be opened falls back to the welcome window with an explanation.
  try {
    if (!statSync(requestedFolder).isDirectory()) throw new Error('Not a folder.');
  } catch (error) {
    dialog.showErrorBox('Cannot open folder', `${requestedFolder}\n\n${errorText(error)}`);
    launchWelcome();
    app.quit();
    return;
  }
  await rememberFolder(requestedFolder);
  const store = openSettingsStore(requestedFolder);

  // First run: set up a model profile before the chat opens.
  if (!new SettingsService(store, { workspaceFolder: requestedFolder, bashSupported: false }).hasProfiles()) {
    mainWindow = showWelcome(store, requestedFolder, () => void openChat(requestedFolder, store));
  } else {
    await openChat(requestedFolder, store);
  }
}

/** Starts a welcome instance, for example after a folder failed to open. */
function launchWelcome(): void { launchInstance([]); }

// Quit when the last window closes, releasing this instance's lock.
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { instanceServer?.close(); });

start().catch(error => {
  dialog.showErrorBox('Aigent Desktop could not start', errorText(error));
  app.exit(1);
});
