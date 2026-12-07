import { contextBridge, ipcRenderer } from 'electron';

/*
 * Connects the viewer page to the main process. The main process owns the tab list: it sends
 * "show", "update", "select", and "remove" messages, and the page reports tab clicks and closes.
 * `ready` asks for every open tab, after the first load and after a reload.
 */
contextBridge.exposeInMainWorld('aigentViewer', {
  ready: () => ipcRenderer.send('aigent:viewer:ready'),
  select: (id: string) => ipcRenderer.send('aigent:viewer:select', id),
  close: (id: string) => ipcRenderer.send('aigent:viewer:close', id),
  onMessage: (listener: (message: unknown) => void) => {
    ipcRenderer.on('aigent:viewer', (_event, message) => listener(message));
  }
});
