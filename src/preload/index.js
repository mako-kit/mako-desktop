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
    steer: (text) => ipcRenderer.invoke('mako:steer', text),
    enqueue: (text) => ipcRenderer.invoke('mako:enqueue', text),
    cancelQueued: (id) => ipcRenderer.invoke('mako:cancel-queued', id),
    pickImages: () => ipcRenderer.invoke('mako:pick-images'),
    discardImage: (token) => ipcRenderer.invoke('mako:discard-image', token),
    openArtifact: (url) => ipcRenderer.invoke('mako:open-artifact', url),
    getCapabilities: () => ipcRenderer.invoke('mako:capabilities-get'),
    setCapabilityEnabled: (target, enabled) => ipcRenderer.invoke('mako:capabilities-set', target, enabled),
    getModelAccess: () => ipcRenderer.invoke('mako:model-access-get'),
    testModelAccess: (payload) => ipcRenderer.invoke('mako:model-access-test', payload),
    saveModelAccess: (payload) => ipcRenderer.invoke('mako:model-access-save', payload),
    retryModelAccess: () => ipcRenderer.invoke('mako:model-access-retry'),
    revealModelAccess: (target) => ipcRenderer.invoke('mako:model-access-reveal', target),
    listModelConnections: () => ipcRenderer.invoke('mako:model-connections-list'),
    readModelCredential: (id) => ipcRenderer.invoke('mako:model-connections-read-credential', id),
    saveModelConnection: (payload) => ipcRenderer.invoke('mako:model-connections-save', payload),
    deleteModelConnection: (id) => ipcRenderer.invoke('mako:model-connections-delete', id),
    setCurrentModelConnection: (id) => ipcRenderer.invoke('mako:model-connections-set-current', id),
    deleteModelCredential: (id) => ipcRenderer.invoke('mako:model-connections-delete-credential', id),
    fetchModels: (payload) => ipcRenderer.invoke('mako:model-connections-fetch-models', payload),
    listSessions: () => ipcRenderer.invoke('mako:sessions-list'),
    createSession: (name) => ipcRenderer.invoke('mako:sessions-create', name),
    activateSession: (id) => ipcRenderer.invoke('mako:sessions-activate', id),
    setApprovalMode: (id, mode) => ipcRenderer.invoke('mako:sessions-approval', id, mode),
    setSessionModelSettings: (payload) => ipcRenderer.invoke('mako:sessions-model-settings', payload),
    setWindowTheme: (theme) => ipcRenderer.send('mako:window-theme', theme),
    onMessage: (callback) => {
      ipcRenderer.on('mako:message', (_event, message) => callback(message));
    },
  }),
);
