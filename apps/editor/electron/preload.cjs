// Exposes a minimal, file-dialog-only API to the editor page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ustapdfDesktop', {
  openFiles: () => ipcRenderer.invoke('ustapdf:open-files'),
  saveFile: (o) => ipcRenderer.invoke('ustapdf:save-file', o),
  readFile: (p) => ipcRenderer.invoke('ustapdf:read-file', p),
  validatorAvailable: () => ipcRenderer.invoke('ustapdf:validator-available'),
  validate: (data, profile) => ipcRenderer.invoke('ustapdf:validate', data, profile),
  pkiHttp: (url, body, contentType) => ipcRenderer.invoke('ustapdf:pki-http', url, body, contentType),
  tsaGet: () => ipcRenderer.invoke('ustapdf:tsa-get'),
  claudeStatus: () => ipcRenderer.invoke('ustapdf:claude-status'),
  claudeInstall: (allowDownload) => ipcRenderer.invoke('ustapdf:claude-install', allowDownload),
  tsaSet: (o) => ipcRenderer.invoke('ustapdf:tsa-set', o),
  readWorkflows: () => ipcRenderer.invoke('ustapdf:workflows-read'),
  writeWorkflows: (text) => ipcRenderer.invoke('ustapdf:workflows-write', text),
  pickFolder: (title) => ipcRenderer.invoke('ustapdf:pick-folder', title),
  writeInFolder: (folder, name, data, overwrite) => ipcRenderer.invoke('ustapdf:write-in-folder', folder, name, data, overwrite),
  showFolder: (folder) => ipcRenderer.invoke('ustapdf:show-folder', folder),
  watchReady: () => ipcRenderer.invoke('ustapdf:watch-ready'),
  watchList: () => ipcRenderer.invoke('ustapdf:watch-list'),
  watchAdd: (cfg) => ipcRenderer.invoke('ustapdf:watch-add', cfg),
  watchRemove: (id) => ipcRenderer.invoke('ustapdf:watch-remove', id),
  watchEnable: (id, on) => ipcRenderer.invoke('ustapdf:watch-enable', id, on),
  watchJobDone: (jobId, res) => ipcRenderer.invoke('ustapdf:watch-job-done', jobId, res),
  onWatchJob: (fn) => ipcRenderer.on('ustapdf:watch-job', (_e, job) => fn(job)),
  onWatchEvent: (fn) => ipcRenderer.on('ustapdf:watch-event', (_e, ev) => fn(ev)),
  onOpenFile: (fn) => ipcRenderer.on('ustapdf:open-file', (_e, f) => fn(f)),
});
