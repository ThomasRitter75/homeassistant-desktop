/**
 * Preload script of the main window. It runs before every page that is loaded
 * in the window: the local pages in web/ and also the Home Assistant instance.
 *
 * It exposes window.electron as a bridge to the ipcMain handlers in src/ipc.js
 * (contextIsolation keeps the page itself away from Node and Electron APIs).
 * Every page that is loaded in the window can call these functions.
 */
const { contextBridge, ipcRenderer } = require('electron');

console.log('preload script loaded');

contextBridge.exposeInMainWorld('electron', {
    // Setup page (index.html): ask for the current instance / receive its URL.
    getHaInstance: () => ipcRenderer.send("get-ha-instance"),
    onReceiveHaInstance: (callback) => ipcRenderer.on("receive-ha-instance", (event, url) => callback(url)),
    // Setup page: search the network for instances / receive the result.
    getInstances: () => ipcRenderer.send("get-instances"),
    onReceiveInstances: (callback) => ipcRenderer.on("receive-instances", (event, result) => callback(result)),
    // Setup page: save a URL as the instance and switch to it.
    sendHaInstance: (url) => ipcRenderer.send("get-ha-instance", url),
    // Error and sleep pages: buttons.
    reconnect: () => ipcRenderer.send('reconnect'),
    restart: () => ipcRenderer.send('restart'),
    // Error page: status messages from the retry loop in networking.js.
    onRetryUpdate: (callback) => ipcRenderer.on('retry-update', (event, data) => callback(data)),
    onRetrySuccess: (callback) => ipcRenderer.on('retry-success', (event, data) => callback(data)),
    onRetryError: (callback) => ipcRenderer.on('retry-error', (event, data) => callback(data)),
});

// F5 asks the main process to reload the page, bypassing the cache (if "F5 Refreshes" is on).
window.addEventListener('keydown', (event) => {
  if (event.key === 'F5') {
    event.preventDefault();
    ipcRenderer.send("reload-window");
  }
});