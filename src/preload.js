'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('elle', {
  // System
  getSystemInfo:    ()     => ipcRenderer.invoke('get-system-info'),
  openModelsFolder: ()     => ipcRenderer.invoke('open-models-folder'),
  openLog:          ()     => ipcRenderer.invoke('open-log'),
  // Engine
  downloadEngine:   ()     => ipcRenderer.invoke('download-engine'),
  // Models
  downloadModel:    id     => ipcRenderer.invoke('download-model', id),
  cancelDownload:   id     => ipcRenderer.invoke('cancel-download', id),
  deleteModel:      id     => ipcRenderer.invoke('delete-model', id),
  startModel:       id     => ipcRenderer.invoke('start-model', id),
  stopModel:        ()     => ipcRenderer.invoke('stop-model'),
  // Chat — fire-and-forget (send, not invoke) so IPC channel is freed immediately
  chatStream:       args   => ipcRenderer.send('chat-start', args),
  abortChat:        ()     => ipcRenderer.invoke('abort-chat'),
  // Settings
  getSettings:      ()     => ipcRenderer.invoke('get-settings'),
  setSettings:      s      => ipcRenderer.invoke('set-settings', s),
  // Window
  minimize: () => ipcRenderer.send('window-minimize'),
  maximize: () => ipcRenderer.send('window-maximize'),
  close:    () => ipcRenderer.send('window-close'),
  // Events — returns unsubscribe function
  on(channel, fn) {
    const allowed = [
      'engine-progress','model-download-progress','model-loaded',
      'model-unloaded','server-log','chat-token','chat-done','chat-error',
    ];
    if (!allowed.includes(channel)) return () => {};
    const wrapped = (_, ...args) => fn(...args);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
});
