// Exposes a minimal, file-dialog-only API to the editor page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ustapdfDesktop', {
  openFiles: () => ipcRenderer.invoke('ustapdf:open-files'),
  saveFile: (o) => ipcRenderer.invoke('ustapdf:save-file', o),
  readFile: (p) => ipcRenderer.invoke('ustapdf:read-file', p),
  validatorAvailable: () => ipcRenderer.invoke('ustapdf:validator-available'),
  validate: (data, profile) => ipcRenderer.invoke('ustapdf:validate', data, profile),
  pkiHttp: (url, body, contentType) => ipcRenderer.invoke('ustapdf:pki-http', url, body, contentType),
  readWorkflows: () => ipcRenderer.invoke('ustapdf:workflows-read'),
  writeWorkflows: (text) => ipcRenderer.invoke('ustapdf:workflows-write', text),
  pickFolder: (title) => ipcRenderer.invoke('ustapdf:pick-folder', title),
  writeInFolder: (folder, name, data, overwrite) => ipcRenderer.invoke('ustapdf:write-in-folder', folder, name, data, overwrite),
  showFolder: (folder) => ipcRenderer.invoke('ustapdf:show-folder', folder),
  onOpenFile: (fn) => ipcRenderer.on('ustapdf:open-file', (_e, f) => fn(f)),
});
