import { BrowserWindow, dialog, ipcMain, Notification, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import type { Dialogs, InputBoxOptions, QuickPickItem } from '../host';

/** One open prompt window and how to answer it. */
interface PendingPrompt {
  request: Record<string, unknown>;
  validate?: (value: string) => string | undefined;
  finish(answer: unknown): void;
}

const prompts = new Map<number, PendingPrompt>();
let handlersInstalled = false;

/** Routes prompt-window IPC to the prompt that owns the sending window. Installed once per process. */
function installHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  ipcMain.handle('aigent:prompt:request', (event: IpcMainInvokeEvent) => prompts.get(event.sender.id)?.request);
  ipcMain.handle('aigent:prompt:validate', (event: IpcMainInvokeEvent, value: unknown) =>
    typeof value === 'string' ? prompts.get(event.sender.id)?.validate?.(value) : 'Invalid value.');
  ipcMain.on('aigent:prompt:done', (event: IpcMainEvent, answer: unknown) => prompts.get(event.sender.id)?.finish(answer));
}

/**
 * Implements the host's {@link Dialogs} with Electron: text and list prompts open a small modal window
 * over `parent()`, confirmations and warnings use native message boxes, and notifications use the
 * operating system's notifications when the app is not focused.
 *
 * @param appRoot Folder that contains `dist/` and `media/`.
 * @param parent Returns the window that prompts belong to, if one is open.
 */
export function electronDialogs(appRoot: string, parent: () => BrowserWindow | undefined): Dialogs {
  installHandlers();

  /** Opens one prompt window and resolves its answer; closing the window counts as cancel. */
  const open = (request: Record<string, unknown>, height: number, validate?: (value: string) => string | undefined) =>
    new Promise<unknown>(resolvePromise => {
      const owner = parent();
      const window = new BrowserWindow({
        parent: owner, modal: !!owner, width: 480, height, resizable: true, minimizable: false, maximizable: false,
        show: false, title: String(request.title ?? 'Aigent'),
        webPreferences: { preload: join(appRoot, 'dist', 'prompt-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false }
      });

      // Prompts take no app menu, so its bar and shortcuts never act from a prompt.
      window.removeMenu();
      const id = window.webContents.id;
      let settled = false;
      const finish = (answer: unknown) => {
        if (settled) return;
        settled = true;
        prompts.delete(id);
        if (!window.isDestroyed()) window.close();
        resolvePromise(answer);
      };
      prompts.set(id, { request, validate, finish });

      // The prompt window may not navigate or open other windows.
      window.webContents.on('will-navigate', event => event.preventDefault());
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.on('closed', () => finish(undefined));
      window.once('ready-to-show', () => window.show());
      void window.loadURL('aigent://app/media/prompt.html');
    });

  return {
    inputBox: async (options: InputBoxOptions) => {
      const answer = await open({ kind: 'input', title: options.title, prompt: options.prompt, value: options.value,
        password: !!options.password }, 210, options.validate);
      return typeof answer === 'string' && !options.validate?.(answer) ? answer : undefined;
    },

    quickPick: async <T extends QuickPickItem>(items: T[], options: { title?: string; placeHolder?: string }) => {
      const answer = await open({ kind: 'pick', title: options.title, placeHolder: options.placeHolder,
        items: items.map(item => ({ label: item.label, description: item.description })) }, 380);
      return typeof answer === 'number' && Number.isInteger(answer) ? items[answer] : undefined;
    },

    confirm: async (message: string, action: string) => {
      const owner = parent();
      const options = { type: 'warning' as const, message, buttons: [action, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true };
      const result = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options);
      return result.response === 0;
    },

    notify: async (message: string, ...actions: string[]) => {
      // A focused window already shows approval cards; notify only when the user is elsewhere.
      const owner = parent();
      if (!Notification.isSupported() || owner?.isFocused()) return undefined;
      return new Promise<string | undefined>(resolvePromise => {
        const notification = new Notification({ title: 'Aigent', body: message });
        notification.on('click', () => {
          if (owner && !owner.isDestroyed()) { if (owner.isMinimized()) owner.restore(); owner.focus(); }
          resolvePromise(actions[0]);
        });
        notification.on('close', () => resolvePromise(undefined));
        notification.show();
        owner?.flashFrame(true);
      });
    },

    warn: (message: string) => {
      const owner = parent();
      const options = { type: 'warning' as const, message, buttons: ['OK'], noLink: true };
      void (owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options));
    }
  };
}
