import { contextBridge, ipcRenderer } from 'electron';

/*
 * Connects the chat page to the chat core in the main process. The page posts commands and
 * receives state updates as plain message objects, and saves its view state (drafts, pane
 * widths) per workspace so a reload or a later visit restores it.
 */
contextBridge.exposeInMainWorld('aigentChat', {
  postMessage: (message: unknown) => { ipcRenderer.send('aigent:ui', message); },
  onMessage: (listener: (message: unknown) => void) => {
    ipcRenderer.on('aigent:host', (_event, message) => listener(message));
  },
  getState: () => ipcRenderer.sendSync('aigent:getState'),
  setState: (state: unknown) => { ipcRenderer.send('aigent:setState', state); }
});

/*
 * Lets the page make room for the file viewer, which the main process lays over the page. The
 * main process says when the viewer opens or closes, and the page reports where the viewer goes
 * in CSS pixels. Registering a listener also asks for the current state, so a reloaded page catches up.
 */
contextBridge.exposeInMainWorld('aigentLayout', {
  onViewer: (listener: (open: boolean) => void) => {
    ipcRenderer.on('aigent:layout:viewer', (_event, open) => listener(open === true));
    ipcRenderer.send('aigent:layout:query');
  },
  setViewerBounds: (bounds: { x: number; y: number; width: number; height: number }) => {
    ipcRenderer.send('aigent:layout:viewerBounds', { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height });
  }
});

/*
 * Lets the page's menu button show the app menu. The window has no visible menu bar, so this
 * is how the menu's commands, such as Open Folder, are reached with the mouse. `x` and `y` are
 * where the menu's top-left corner goes, in CSS pixels.
 */
contextBridge.exposeInMainWorld('aigentMenu', {
  open: (x: number, y: number) => { ipcRenderer.send('aigent:menu:open', Number(x), Number(y)); }
});
