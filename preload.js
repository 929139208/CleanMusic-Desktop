'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch, ...args) => ipcRenderer.invoke(ch, ...args);
contextBridge.exposeInMainWorld('desktop', {
  configGet: () => invoke('config:get'),
  configSet: (patch) => invoke('config:set', patch),
  proxyPort: () => invoke('app:proxyPort'),
  winCtrl: (action) => invoke('app:winCtrl', action),
  version: () => invoke('app:version'),
  openExternal: (url) => invoke('app:openExternal', url),
  probeAudio: (url) => invoke('app:probeAudio', url),
  sheets: () => invoke('sheets:get'),
  search: (q) => invoke('api:search', q),
  searchNetease: (q) => invoke('api:searchNetease', q),
  loadSheet: (p) => invoke('api:loadSheet', p),
  resolveUrl: (s, forceBackup) => invoke('api:resolveUrl', s, forceBackup),
  resolvePic: (s) => invoke('api:resolvePic', s),
  resolveLyric: (s) => invoke('api:resolveLyric', s),
  matchLyric: (s) => invoke('api:matchLyric', s),
  matchLyricByQuery: (q) => invoke('api:matchLyricByQuery', q),
  matchCover: (s) => invoke('api:matchCover', s),
  lookupQuark: (s) => invoke('api:lookupQuark', s),
  scanLocal: (dirs) => invoke('local:scan', dirs),
  defaultDirs: () => invoke('local:defaultDirs'),
  pickDirs: () => invoke('local:pickDirs'),
  pickFiles: () => invoke('local:pickFiles'),
  cacheStatus: () => invoke('cache:status'),
  cachePath: (s) => invoke('cache:path', s),
  cacheClear: () => invoke('cache:clear'),
  cacheDownload: (s) => invoke('cache:download', s),
  onDownloadDone: (cb) => ipcRenderer.on('download:done', (e, data) => cb(data))
});
