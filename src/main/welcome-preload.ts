import { contextBridge, ipcRenderer } from 'electron';

/* Gives the welcome window its actions. Every action runs in the main process; this page holds no secrets. */
contextBridge.exposeInMainWorld('aigentWelcome', {
  state: () => ipcRenderer.invoke('aigent:welcome:state'),
  openFolder: () => ipcRenderer.invoke('aigent:welcome:openFolder'),
  openRecent: (folder: string) => ipcRenderer.invoke('aigent:welcome:openRecent', folder),
  removeRecent: (folder: string) => ipcRenderer.invoke('aigent:welcome:removeRecent', folder),
  testConnection: (input: unknown, apiKey: string) => ipcRenderer.invoke('aigent:welcome:testConnection', input, apiKey),
  saveProfile: (input: unknown, apiKey: string) => ipcRenderer.invoke('aigent:welcome:saveProfile', input, apiKey)
});
