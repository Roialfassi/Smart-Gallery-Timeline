'use strict';

/*
 * The only bridge between the page and the desktop shell (window.sgtNative). It is
 * absent in a plain browser (`npm start`), so the page feature-detects it. Everything
 * sent from here is checked again in main.js.
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Subscribe to a channel; returns a function that unsubscribes. The IPC event object
// is not passed on, because it would give the page access to ipcRenderer.
function subscribe(channel, cb) {
  const listener = (_event, ...args) => cb(...args);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('sgtNative', {
  isElectron: true,
  pickFolders: () => ipcRenderer.invoke('pick-folders'),
  pickFiles: () => ipcRenderer.invoke('pick-files'),
  pickPhotoDir: () => ipcRenderer.invoke('pick-photo-dir'),
  pickProjectDir: () => ipcRenderer.invoke('pick-project-dir'),
  newProjectDir: () => ipcRenderer.invoke('new-project-dir'),
  pickAudio: () => ipcRenderer.invoke('pick-audio'),
  appVersion: () => ipcRenderer.invoke('app-version'),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),

  // cb(command): new-project, open-project, import-folders, import-files, refresh, close-project
  onMenu: (cb) => {
    const off = subscribe('menu', cb);
    ipcRenderer.send('menu-ready');
    return off;
  },
  // cb({ state, version, notes, canInstall, percent, message }); called at once with the current state
  onUpdate: (cb) => {
    const off = subscribe('update', cb);
    ipcRenderer.invoke('update-state').then(cb, () => {});
    return off;
  },
  // action: install, open-page, skip, later, cancel
  updateAction: (action) => ipcRenderer.invoke('update-action', action),

  getPathForFile: (file) => webUtils.getPathForFile(file),
  showItemInFolder: (path) => ipcRenderer.invoke('show-item-in-folder', path),
  saveFileAs: (sourcePath, suggestedName) => ipcRenderer.invoke('save-file-as', sourcePath, suggestedName),
});
