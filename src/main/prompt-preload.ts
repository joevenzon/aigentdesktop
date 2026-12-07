import { contextBridge, ipcRenderer } from 'electron';

/*
 * Gives the prompt window its request and a way to answer it. The window shows one text prompt or
 * one list, then calls `done` with the answer, or with undefined when the user cancels.
 */
contextBridge.exposeInMainWorld('aigentPrompt', {
  request: () => ipcRenderer.invoke('aigent:prompt:request'),
  validate: (value: string) => ipcRenderer.invoke('aigent:prompt:validate', value),
  done: (answer: unknown) => ipcRenderer.send('aigent:prompt:done', answer)
});
