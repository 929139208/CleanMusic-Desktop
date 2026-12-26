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
  // 流式搜索：在线主站/歌曲海每回来一批就回调 onChunk，全部结束回调 onDone(错误文案或 null)
  searchStreaming: (q, onChunk, onDone) => {
    const id = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    let finished = false;
    const onC = (ev, m) => { if (m && m.id === id && typeof onChunk === 'function') onChunk(m.chunk || []); };
    const onD = (ev, m) => {
      if (!m || m.id !== id || finished) return;
      finished = true;
      ipcRenderer.removeListener('api:searchChunk', onC);
      ipcRenderer.removeListener('api:searchDone', onD);
      if (typeof onDone === 'function') onDone(m.error || null);
    };
    ipcRenderer.on('api:searchChunk', onC);
    ipcRenderer.on('api:searchDone', onD);
    invoke('api:searchStreaming', q, id).catch(err => {
      if (finished) return;
      finished = true;
      ipcRenderer.removeListener('api:searchChunk', onC);
      ipcRenderer.removeListener('api:searchDone', onD);
      if (typeof onDone === 'function') onDone((err && err.message) || '搜索失败');
    });
  },
  loadSheet: (p) => invoke('api:loadSheet', p),
  resolveUrl: (s, forceBackup, route) => invoke('api:resolveUrl', s, forceBackup, route),
  warmUrl: (s) => invoke('api:warmUrl', s),
  resolveFullVersion: (s) => invoke('api:resolveFullVersion', s),
  // 单曲手动选音源线路（与主进程 apis.js 的 ROUTE_* 对齐）
  ROUTE_AUTO: 0, ROUTE_OFFICIAL: 1, ROUTE_LOSSLESS: 2, ROUTE_MAIN: 3, ROUTE_BACKUP: 4,
  routeName: (r) => {
    if (r === 1) return '网易云官方 320K';
    if (r === 2) return '网易云无损优先';
    if (r === 3) return '聚合主站';
    if (r === 4) return '歌曲海备用';
    return '自动';
  },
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
