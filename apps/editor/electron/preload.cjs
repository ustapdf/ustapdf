// Exposes a minimal, file-dialog-only API to the editor page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ustapdfDesktop', {
  openFiles: () => ipcRenderer.invoke('ustapdf:open-files'),
  saveFile: (o) => ipcRenderer.invoke('ustapdf:save-file', o),
  readFile: (p) => ipcRenderer.invoke('ustapdf:read-file', p),
  validatorAvailable: () => ipcRenderer.invoke('ustapdf:validator-available'),
  validate: (data, profile) => ipcRenderer.invoke('ustapdf:validate', data, profile),
  pkiHttp: (url, body, contentType) => ipcRenderer.invoke('ustapdf:pki-http', url, body, contentType),
  onOpenFile: (fn) => ipcRenderer.on('ustapdf:open-file', (_e, f) => fn(f)),
});
