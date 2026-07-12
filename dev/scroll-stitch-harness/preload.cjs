const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cursorTest', {
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  send: (channel, ...args) => ipcRenderer.send(channel, ...args),
  on: (channel, cb) => ipcRenderer.on(channel, (_e, ...args) => cb(...args)),
});
