'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld(
  'mako',
  Object.freeze({
    submit: (text, imageTokens) => ipcRenderer.invoke('mako:submit', text, imageTokens),
    decide: (callId, decision) => ipcRenderer.invoke('mako:decide', callId, decision),
    cancel: () => ipcRenderer.invoke('mako:cancel'),
    resume: () => ipcRenderer.invoke('mako:resume'),
    getState: () => ipcRenderer.invoke('mako:state'),
    pickImages: () => ipcRenderer.invoke('mako:pick-images'),
    discardImage: (token) => ipcRenderer.invoke('mako:discard-image', token),
    getCapabilities: () => ipcRenderer.invoke('mako:capabilities-get'),
    listSessions: () => ipcRenderer.invoke('mako:sessions-list'),
    createSession: (name) => ipcRenderer.invoke('mako:sessions-create', name),
    activateSession: (id) => ipcRenderer.invoke('mako:sessions-activate', id),
    setApprovalMode: (id, mode) => ipcRenderer.invoke('mako:sessions-approval', id, mode),
    setWindowTheme: (theme) => ipcRenderer.send('mako:window-theme', theme),
    onMessage: (callback) => {
      ipcRenderer.on('mako:message', (_event, message) => callback(message));
    },
  }),
);
