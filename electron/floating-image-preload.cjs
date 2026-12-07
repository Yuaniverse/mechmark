const { contextBridge, ipcRenderer } = require('electron');

// Only the owning floating window can invoke these actions. No renderer
// chooses a window id, filesystem path, clipboard payload, or arbitrary IPC.
contextBridge.exposeInMainWorld('floatingHost', {
  getState: () => ipcRenderer.invoke('floating:action', 'state'),
  ready: () => ipcRenderer.invoke('floating:action', 'ready'),
  failed: () => ipcRenderer.invoke('floating:action', 'failed'),
  close: () => ipcRenderer.invoke('floating:action', 'close'),
  zoom: value => ipcRenderer.invoke('floating:action', 'zoom', value),
  fit: () => ipcRenderer.invoke('floating:action', 'fit'),
  opacity: value => ipcRenderer.invoke('floating:action', 'opacity', value),
  copy: () => ipcRenderer.invoke('floating:action', 'copy'),
  startDrag: () => ipcRenderer.invoke('floating:action', 'drag-start'),
  moveDrag: () => ipcRenderer.send('floating:drag', 'drag-move'),
  endDrag: () => ipcRenderer.send('floating:drag', 'drag-end'),
  startResize: corner => ipcRenderer.invoke('floating:action', 'resize-start', corner),
  moveResize: () => ipcRenderer.send('floating:drag', 'resize-move'),
  endResize: () => ipcRenderer.send('floating:drag', 'resize-end'),
  onState(cb) {
    const listener = (_event, value) => cb(value);
    ipcRenderer.on('floating:state', listener);
    return () => ipcRenderer.removeListener('floating:state', listener);
  },
});
