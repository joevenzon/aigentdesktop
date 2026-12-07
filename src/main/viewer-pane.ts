import { BrowserWindow, ipcMain, nativeTheme, shell, WebContentsView, type IpcMainEvent, type WebContents } from 'electron';
import { unwatchFile, watchFile, type Stats } from 'node:fs';
import { basename, join } from 'node:path';
import type { Viewer } from '../host';
import { safeLinkUrl } from '../links';
import { readViewText, ViewerTabs, type ViewerDocument } from '../viewer-documents';

/** How often watched files are checked for changes, in milliseconds. */
const WATCH_INTERVAL_MS = 1000;

/** A position to reveal when a tab is shown. */
interface Reveal { line?: number; column?: number }

/** A rectangle in the chat page's CSS pixels. */
interface PageBounds { x: number; y: number; width: number; height: number }

/**
 * Implements the host's {@link Viewer} as a read-only Monaco pane on the right of the chat window
 * (E5). The pane opens on the first request and shows each file or diff in a tab. Open files are
 * watched, so the pane follows edits made by the agent or other programs. The original side of a
 * diff is fixed when the diff opens.
 *
 * The viewer is its own page in a `WebContentsView`, so it keeps its own Content Security Policy
 * apart from the chat page's. The chat page owns the layout: it shows an empty slot while the
 * viewer is open and reports the slot's bounds, and this class lays the view over that slot.
 *
 * The main process owns the tab list; the page only renders it. Call {@link dispose} when the
 * workspace closes, which closes the page and stops watching files.
 */
export class ViewerPane implements Viewer {
  private view: WebContentsView | undefined;
  /** Whether the view is shown in the chat window. */
  private attached = false;
  private ready = false;
  /** The position to reveal once a new page is ready; only the newest request is kept. */
  private pendingReveal: ({ id: string } & Reveal) | undefined;
  private readonly tabs = new ViewerTabs();
  private readonly watched = new Map<string, (current: Stats, previous: Stats) => void>();
  private readonly ipcListeners: Array<[string, (event: IpcMainEvent, ...args: any[]) => void]> = [];

  /**
   * @param appRoot Folder that contains `dist/` and `media/`.
   * @param host The chat window that holds the pane.
   */
  constructor(private readonly appRoot: string, private readonly host: BrowserWindow) {
    // Messages from the viewer page.
    this.listen(() => this.view?.webContents, 'aigent:viewer:ready', () => this.resync());
    this.listen(() => this.view?.webContents, 'aigent:viewer:select', (_event, id: unknown) => { if (typeof id === 'string') this.tabs.select(id); });
    this.listen(() => this.view?.webContents, 'aigent:viewer:close', (_event, id: unknown) => { if (typeof id === 'string') this.closeTab(id); });

    // Messages from the chat page, which lays out the slot the viewer covers.
    this.listen(() => this.host.webContents, 'aigent:layout:query', () => this.notifyHost());
    this.listen(() => this.host.webContents, 'aigent:layout:viewerBounds', (_event, bounds: unknown) => this.place(bounds));
  }

  async openFile(path: string, line?: number, column?: number): Promise<void> {
    const { document, closed } = this.tabs.open('file', path, basename(path));
    await this.show(document, closed, { line, column });
  }

  async openDiff(title: string, original: () => Promise<string>, currentPath: string): Promise<void> {
    const { document, closed } = this.tabs.open('diff', currentPath, title, await original());
    await this.show(document, closed, {});
  }

  /** Closes the active tab, and the pane with its last tab. Returns false when the pane is closed. */
  closeActiveTab(): boolean {
    const active = this.tabs.active;
    if (!this.attached || !active) return false;
    this.closeTab(active.id);
    return true;
  }

  /** Closes every tab and hides the pane. */
  close(): void {
    for (const document of this.tabs.list()) this.send({ type: 'remove', id: document.id });
    this.tabs.clear();
    this.pendingReveal = undefined;
    this.syncWatches();
    this.detach();
  }

  /** Opens or closes developer tools for the viewer page, if it exists. */
  toggleDevTools(): void {
    if (this.view && !this.view.webContents.isDestroyed()) this.view.webContents.toggleDevTools();
  }

  /** Closes the viewer page and stops watching files. The viewer can be used again afterwards. */
  dispose(): void {
    this.close();
    if (this.view && !this.view.webContents.isDestroyed()) this.view.webContents.close();
    this.view = undefined;
    this.ready = false;
    for (const [channel, listener] of this.ipcListeners) ipcMain.removeListener(channel, listener);
    this.ipcListeners.length = 0;
  }

  /** Sends a newly opened or reused tab to the page, showing and focusing the pane as needed. */
  private async show(document: ViewerDocument, closed: ViewerDocument[], reveal: Reveal): Promise<void> {
    for (const item of closed) this.send({ type: 'remove', id: item.id });
    this.syncWatches();

    // A loaded page receives the tab now; a new page asks for all tabs once it has loaded.
    const view = this.ensureView();
    if (this.ready) this.send(await this.documentMessage(document, reveal));
    else this.pendingReveal = { id: document.id, ...reveal };
    this.attach();

    // Bring the window forward and give the viewer the keyboard.
    if (this.host.isMinimized()) this.host.restore();
    this.host.show();
    view.webContents.focus();
  }

  /** Builds the message that shows a tab, reading the current file from disk. */
  private async documentMessage(document: ViewerDocument, reveal: Reveal, activate = true): Promise<Record<string, unknown>> {
    const current = await readViewText(document.path);
    return {
      type: 'show', activate, id: document.id, kind: document.kind, title: document.title, path: document.path,
      text: current.text, notice: current.notice,
      ...(document.kind === 'diff' ? { original: document.original ?? '' } : {}),
      ...(reveal.line === undefined ? {} : { line: reveal.line, column: reveal.column })
    };
  }

  /** Sends every open tab to a page that has just loaded or reloaded, then activates the right one. */
  private async resync(): Promise<void> {
    this.ready = true;
    const active = this.tabs.active;
    const reveal = this.pendingReveal;
    this.pendingReveal = undefined;
    for (const document of this.tabs.list()) {
      const position = reveal?.id === document.id ? reveal : {};
      this.send(await this.documentMessage(document, position, document === active));
    }
    if (active) this.send({ type: 'select', id: active.id });
  }

  /** Closes one tab, and the pane with its last tab. */
  private closeTab(id: string): void {
    if (!this.tabs.close(id)) return;
    this.send({ type: 'remove', id });
    this.syncWatches();

    // The pane closes with its last tab; otherwise it shows the tab that is now active.
    const active = this.tabs.active;
    if (active) this.send({ type: 'select', id: active.id });
    else this.close();
  }

  /** Creates the viewer page if it does not exist. It stays loaded while hidden, until disposed. */
  private ensureView(): WebContentsView {
    if (this.view && !this.view.webContents.isDestroyed()) return this.view;

    const view = this.view = new WebContentsView({
      webPreferences: { preload: join(this.appRoot, 'dist', 'viewer-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false }
    });
    this.ready = false;

    // The background shows before the page paints; it follows the app's theme while the view exists.
    const paintBackground = () => view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#18191b' : '#ffffff');
    paintBackground();
    nativeTheme.on('updated', paintBackground);

    // The page stays put. Web links that Monaco detects open in the browser; nothing else opens.
    const contents = view.webContents;
    contents.on('will-navigate', event => event.preventDefault());
    contents.setWindowOpenHandler(({ url }) => {
      const safe = safeLinkUrl(url);
      if (safe) void shell.openExternal(safe);
      return { action: 'deny' };
    });

    // A reload starts the page over; it asks for the tabs again when it is ready.
    contents.on('did-start-loading', () => { this.ready = false; });
    contents.on('destroyed', () => {
      nativeTheme.off('updated', paintBackground);
      if (this.view !== view) return;
      this.detach();
      this.view = undefined;
      this.ready = false;
    });

    void contents.loadURL('aigent://app/media/viewer.html');
    return view;
  }

  /** Adds the view to the chat window and tells the chat page to make room for it. */
  private attach(): void {
    if (this.attached || !this.view || this.host.isDestroyed()) return;
    this.host.contentView.addChildView(this.view);
    this.attached = true;
    this.notifyHost();
  }

  /** Removes the view from the chat window and gives its space back to the chat page. */
  private detach(): void {
    if (!this.attached) return;
    this.attached = false;
    if (this.view && !this.host.isDestroyed()) this.host.contentView.removeChildView(this.view);
    this.notifyHost();
    if (!this.host.isDestroyed()) this.host.webContents.focus();
  }

  /** Tells the chat page whether the viewer is open. */
  private notifyHost(): void {
    if (!this.host.isDestroyed()) this.host.webContents.send('aigent:layout:viewer', this.attached);
  }

  /** Lays the view over the chat page's slot, converting CSS pixels with the page's zoom. */
  private place(bounds: unknown): void {
    if (!this.attached || !this.view || !isPageBounds(bounds)) return;
    const zoom = this.host.webContents.getZoomFactor();
    const x = Math.round(bounds.x * zoom), y = Math.round(bounds.y * zoom);
    this.view.setBounds({
      x, y,
      width: Math.max(0, Math.round((bounds.x + bounds.width) * zoom) - x),
      height: Math.max(0, Math.round((bounds.y + bounds.height) * zoom) - y)
    });
  }

  /** Watches exactly the files shown by open tabs. */
  private syncWatches(): void {
    const wanted = new Set(this.tabs.paths());

    // Stop watching files that no tab shows.
    for (const [path, listener] of this.watched) {
      if (wanted.has(path)) continue;
      unwatchFile(path, listener);
      this.watched.delete(path);
    }

    // Start watching newly shown files. Polling also notices files that are replaced or recreated.
    for (const path of wanted) {
      if (this.watched.has(path)) continue;
      const listener = (current: Stats, previous: Stats) => {
        if (current.mtimeMs !== previous.mtimeMs || current.size !== previous.size || current.ino !== previous.ino) void this.refresh(path);
      };
      watchFile(path, { interval: WATCH_INTERVAL_MS, persistent: false }, listener);
      this.watched.set(path, listener);
    }
  }

  /** Sends the current text of a changed file to every tab that shows it. */
  private async refresh(path: string): Promise<void> {
    if (!this.ready) return;
    for (const document of this.tabs.forPath(path)) {
      const current = await readViewText(document.path);
      this.send({ type: 'update', id: document.id, text: current.text, notice: current.notice });
    }
  }

  /** Sends one message to the viewer page, if it is loaded. */
  private send(message: Record<string, unknown>): void {
    if (this.ready && this.view && !this.view.webContents.isDestroyed()) this.view.webContents.send('aigent:viewer', message);
  }

  /** Adds an IPC listener that accepts messages only from the page `sender` returns. */
  private listen(sender: () => WebContents | undefined, channel: string, handler: (event: IpcMainEvent, ...args: any[]) => void): void {
    const listener = (event: IpcMainEvent, ...args: any[]) => {
      const expected = sender();
      if (expected && !expected.isDestroyed() && event.sender === expected) handler(event, ...args);
    };
    ipcMain.on(channel, listener);
    this.ipcListeners.push([channel, listener]);
  }
}

/** Checks that a value from the chat page is a rectangle of finite, non-negative sizes. */
function isPageBounds(value: unknown): value is PageBounds {
  if (!value || typeof value !== 'object') return false;
  const { x, y, width, height } = value as Record<string, unknown>;
  return [x, y, width, height].every(item => typeof item === 'number' && Number.isFinite(item))
    && (width as number) >= 0 && (height as number) >= 0;
}
