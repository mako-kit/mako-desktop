'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld(
  'mako',
  Object.freeze({
    submit: (text) => ipcRenderer.invoke('mako:submit', text),
    decide: (callId, decision) => ipcRenderer.invoke('mako:decide', callId, decision),
    cancel: () => ipcRenderer.invoke('mako:cancel'),
    resume: () => ipcRenderer.invoke('mako:resume'),
    getState: () => ipcRenderer.invoke('mako:state'),
    setWindowTheme: (theme) => ipcRenderer.send('mako:window-theme', theme),
    onMessage: (callback) => {
      ipcRenderer.on('mako:message', (_event, message) => callback(message));
    },
  }),
);
