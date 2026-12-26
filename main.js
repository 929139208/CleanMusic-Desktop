'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const api = require('./apis');
const scanner = require('./scanner');

let win = null;
let proxyPort = 0;
const configPath = () => path.join(app.getPath('userData'), 'config.json');
const cacheDir = () => path.join(app.getPath('userData'), 'cache');

function readConfig() {
  try { return JSON.parse(fs.readFileSync(configPath(), 'utf8')); }
  catch (e) { return {}; }
}
function writeConfig(cfg) {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {}
}
function updateConfig(patch) {
  const cfg = Object.assign(readConfig(), patch);
  writeConfig(cfg);
  return cfg;
}

function refererFor(url) {
  const u = String(url || '').toLowerCase();
  if (u.includes('music.163.com')) return 'https://music.163.com/';
  if (u.includes('gdstudio.xyz')) return 'https://music.gdstudio.xyz/';
  if (u.includes('gequhai.com')) return 'https://www.gequhai.com/';
  if (u.includes('yinyueku.cn')) return 'https://www.yinyueku.cn/';
  return 'https://www.yinyueku.cn/';
}

function mimeFor(file) {
  switch (path.extname(file).toLowerCase()) {
    case '.flac': return 'audio/flac'; case '.wav': return 'audio/wav';
    case '.m4a': return 'audio/mp4'; case '.ogg': case '.oga': return 'audio/ogg';
    case '.aac': return 'audio/aac'; case '.opus': return 'audio/opus';
    case '.mp3': return 'audio/mpeg';
    case '.jpg': case '.jpeg': return 'image/jpeg'; case '.png': return 'image/png';
    case '.webp': return 'image/webp'; default: return 'application/octet-stream';
  }
}
/** ID3 内嵌封面落盘目录：避免把几十 KB 的 base64 塞进歌曲对象与配置 */
function embedCoverDir() { return path.join(app.getPath('userData'), 'embed-covers'); }
function materializeEmbeddedCovers(list) {
  let dirReady = false;
  for (const s of list) {
    const raw = s.picUrl;
    if (typeof raw !== 'string' || !raw.startsWith('data:image/')) continue;
    const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw);
    if (!m) { s.picUrl = ''; continue; }
    const ext = m[1].toLowerCase() === 'png' ? 'png' : m[1].toLowerCase() === 'webp' ? 'webp' : 'jpg';
    const b64 = m[2].replace(/\s+/g, '');
    const name = crypto.createHash('md5').update(b64).digest('hex') + '.' + ext;
    const f = path.join(embedCoverDir(), name);
    if (!dirReady) { fs.mkdirSync(embedCoverDir(), { recursive: true }); dirReady = true; }
    if (!fs.existsSync(f)) {
      try { fs.writeFileSync(f, Buffer.from(b64, 'base64')); }
      catch (e) { s.picUrl = ''; continue; }
    }
    s.picUrl = 'embed://' + name;
  }
  return list;
}

/** 本地 HTTP 代理：给音频与封面加 Referer，支持 Range 拖动进度 */
const proxyServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  // 本地文件/缓存代理：让 file:// 音频也变成同源，Web Audio EQ 才能生效
  if (u.pathname === '/file') {
    const file = u.searchParams.get('path');
    if (!file) { res.writeHead(400); return res.end('bad path'); }
    try {
      const st = fs.statSync(file);
      const range = req.headers.range;
      let start = 0, end = st.size - 1, status = 200;
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m) {
          if (m[1]) start = Number(m[1]);
          if (m[2]) end = Math.min(Number(m[2]), st.size - 1);
          status = 206;
        }
      }
      const headers = {
        'Content-Type': mimeFor(file),
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Cache-Control': 'no-store'
      };
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
      res.writeHead(status, headers);
      fs.createReadStream(file, { start, end }).pipe(res);
    } catch (e) { res.writeHead(404); res.end('not found'); }
    return;
  }
  if (u.pathname === '/embed') {
    const f = u.searchParams.get('f') || '';
    if (!/^[a-f0-9]{32}\.(jpg|png|webp)$/.test(f)) { res.writeHead(400); return res.end('bad file'); }
    try {
      const file = path.join(embedCoverDir(), f);
      const buf = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': mimeFor(file), 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400' });
      return res.end(buf);
    } catch (e) { res.writeHead(404); return res.end('not found'); }
  }
  const target = u.searchParams.get('url');
  if (!target || !/^https?:\/\//i.test(target)) { res.writeHead(400); return res.end('bad url'); }
  const isAudio = u.pathname === '/stream';
  const headers = {
    'User-Agent': api.UA,
    'Referer': refererFor(target)
  };
  if (isAudio && req.headers.range) headers['Range'] = req.headers.range;
  if (u.searchParams.get('origin')) headers['Origin'] = u.searchParams.get('origin');
  const doFetch = (url, redirects) => {
    api.request(url, { method: 'GET', headers, maxRedirect: 0, timeout: 20000 })
      .then(r => {
        if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.location && redirects > 0) {
          const next = new URL(r.headers.location, url).toString();
          return doFetch(next, redirects - 1);
        }
        const out = {
          'Content-Type': r.headers['content-type'] || (isAudio ? 'audio/mpeg' : 'image/jpeg')
        };
        if (r.headers['content-range']) out['Content-Range'] = r.headers['content-range'];
        if (r.headers['content-length']) out['Content-Length'] = r.headers['content-length'];
        if (r.headers['accept-ranges']) out['Accept-Ranges'] = r.headers['accept-ranges'];
        out['Cache-Control'] = 'no-store';
        res.writeHead(r.status === 200 || r.status === 206 ? r.status : (r.status || 502), out);
        res.end(r.buffer);
      })
      .catch(err => { if (!res.headersSent) res.writeHead(502); res.end(String(err.message || err)); });
  };
  doFetch(target, 5);
});

/** 解析音频头：FLAC / MP3 / AAC / WAV / M4A / OGG，得到真实格式与码率 */
function parseAudioHeader(buf, info) {
  const b = buf;
  if (b.length >= 4 && b.toString('ascii', 0, 4) === 'fLaC') {
    const off = 4;
    if (b.length >= off + 42 && (b[off] & 0x7f) === 0) {
      const si = off + 4;
      info.sampleRate = (b[si + 10] << 12) | (b[si + 11] << 4) | (b[si + 12] >> 4);
      info.channels = ((b[si + 12] >> 1) & 0x07) + 1;
      info.bits = (((b[si + 12] & 1) << 4) | (b[si + 13] >> 4)) + 1;
    }
    return Object.assign(info, { format: 'FLAC', level: '无损FLAC', lossless: true });
  }
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE') {
    return Object.assign(info, { format: 'WAV', level: '无损WAV', lossless: true });
  }
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') {
    return Object.assign(info, { format: 'M4A / AAC', level: 'AAC' });
  }
  if (b.length >= 4 && b.toString('ascii', 0, 4) === 'OggS') {
    return Object.assign(info, { format: 'OGG', level: 'OGG' });
  }
  let start = 0;
  if (b.length >= 10 && b.toString('ascii', 0, 3) === 'ID3') {
    start = 10 + (((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f));
  }
  for (let i = start; i + 4 < b.length && i < start + 4096; i++) {
    if (b[i] !== 0xff) continue;
    if ((b[i + 1] & 0xe0) === 0xe0 && (b[i + 1] & 0x06) !== 0) {
      const verBits = (b[i + 1] >> 3) & 0x03;
      const layerBits = (b[i + 1] >> 1) & 0x03;
      const brIdx = (b[i + 2] >> 4) & 0x0f;
      const srIdx = (b[i + 2] >> 2) & 0x03;
      const chMode = (b[i + 3] >> 6) & 0x03;
      const v1 = verBits === 3;
      const brTable = v1 ? [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320,0]
                         : [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160,0];
      const srTable = verBits === 3 ? [44100,48000,32000]
                    : verBits === 2 ? [22050,24000,16000] : [11025,12000,8000];
      const kbps = layerBits === 1 ? brTable[brIdx] : 0;
      return Object.assign(info, {
        format: 'MP3', bitrateKbps: kbps || 0,
        sampleRate: srTable[srIdx] || 0, channels: chMode === 3 ? 1 : 2,
        level: kbps >= 320 ? '320K' : kbps >= 192 ? '192K' : kbps >= 128 ? '128K' : kbps ? kbps + 'K' : 'MP3'
      });
    }
    if ((b[i + 1] & 0xf0) === 0xf0 && (b[i + 1] & 0x06) === 0) {
      const srIdx = (b[i + 2] >> 2) & 0x0f;
      const srTable = [96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350];
      return Object.assign(info, {
        format: 'AAC', sampleRate: srTable[srIdx] || 0,
        channels: ((b[i + 2] & 1) << 2) | ((b[i + 3] >> 6) & 3), level: 'AAC'
      });
    }
  }
  const ct = String(info.contentType || '').toLowerCase();
  if (ct.includes('flac')) return Object.assign(info, { format: 'FLAC', level: '无损FLAC', lossless: true });
  if (ct.includes('wav')) return Object.assign(info, { format: 'WAV', level: '无损WAV', lossless: true });
  return Object.assign(info, { level: '在线' });
}
/** 只读前 32KB 音频头，不下载整首歌 */
function probeAudio(url, redirects = 3) {
  return new Promise(resolve => {
    if (!/^https?:\/\//i.test(String(url))) return resolve({ level: '未知', error: '地址无效' });
    let done = false;
    const finish = data => { if (done) return; done = true; resolve(data); };
    let req;
    try {
      const mod = /^https:/i.test(url) ? require('https') : require('http');
      req = mod.get(url, {
        headers: { 'User-Agent': api.UA, 'Referer': refererFor(url), 'Range': 'bytes=0-32767' },
        timeout: 10000
      }, res => {
        if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location && redirects > 0) {
          res.resume();
          let next;
          try { next = new URL(res.headers.location, url).toString(); }
          catch (e) { return finish({ level: '未知', error: '重定向地址无效' }); }
          return probeAudio(next, redirects - 1).then(finish);
        }
        const cr = String(res.headers['content-range'] || '');
        const m = /\/(\d+)$/.exec(cr);
        const info = {
          contentType: String(res.headers['content-type'] || ''),
          sizeBytes: Number(m ? m[1] : res.headers['content-length'] || 0) || 0
        };
        let buf = Buffer.alloc(0);
        res.on('data', chunk => {
          buf = Buffer.concat([buf, chunk]);
          if (buf.length >= 32768 && req) req.destroy();
        });
        res.on('end', () => finish(parseAudioHeader(buf, info)));
        res.on('close', () => finish(parseAudioHeader(buf, info)));
        res.on('error', () => finish(parseAudioHeader(buf, info)));
      });
      req.on('error', () => finish({ level: '未知', error: '无法读取音频头' }));
      req.on('timeout', () => { if (req) req.destroy(); finish({ level: '未知', error: '探测超时' }); });
    } catch (e) { finish({ level: '未知', error: String(e.message || e) }); }
  });
}

function createWindow() {
  const iconIco = path.join(__dirname, 'icon.ico');
  const iconPng = path.join(__dirname, 'icon.png');
  const iconFile = fs.existsSync(iconIco) ? iconIco : (fs.existsSync(iconPng) ? iconPng : undefined);
  win = new BrowserWindow({
    width: 1100, height: 740, minWidth: 880, minHeight: 600,
    frame: false,
    title: 'CleanMusic 音乐播放器',
    icon: iconFile,
    backgroundColor: '#302b29',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
}

function wrap(task, fallback) {
  return Promise.resolve().then(() => typeof task === 'function' ? task() : task)
    .catch(e => fallback !== undefined ? fallback : { error: e.message || String(e) });
}
function wrapValue(task) {
  return wrap(task).then(r => (r && r.error) ? r : { value: r });
}
function wrapLines(task) {
  return wrap(task).then(r => (r && r.error) ? r : { lines: Array.isArray(r) ? r : [] });
}

ipcMain.handle('config:get', () => readConfig());
ipcMain.handle('config:set', (e, patch) => updateConfig(patch || {}));
ipcMain.handle('app:proxyPort', () => proxyPort);
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('app:winCtrl', (e, action) => {
  if (!win) return;
  if (action === 'min') win.minimize();
  else if (action === 'max') win.isMaximized() ? win.unmaximize() : win.maximize();
  else if (action === 'close') win.close();
});
ipcMain.handle('app:openExternal', (e, url) => {
  if (/^https?:\/\//i.test(String(url))) return shell.openExternal(url);
});
ipcMain.handle('app:probeAudio', (e, url) => wrap(() => probeAudio(url), { level: '未知' }));
ipcMain.handle('sheets:get', () => api.sheets());
ipcMain.handle('api:search', (e, q) => wrap(() => api.search(q), { error: '搜索失败' }));
ipcMain.handle('api:searchNetease', (e, q) => wrap(() => api.searchNetease(q), { error: '网易云搜索失败' }));
// 在线聚合流式搜索：主站与歌曲海谁先回来先推给界面，不用等两边都完成
ipcMain.handle('api:searchStreaming', (e, q, id) => {
  const sender = e.sender;
  const push = (ch, payload) => { try { if (!sender.isDestroyed()) sender.send(ch, payload); } catch (err) {} };
  try {
    api.searchStreaming(String(q || ''),
      chunk => push('api:searchChunk', { id, chunk: chunk || [] }),
      error => push('api:searchDone', { id, error: error || null }));
  } catch (err) {
    push('api:searchDone', { id, error: (err && err.message) || '搜索失败' });
  }
  return { ok: true };
});
ipcMain.handle('api:loadSheet', (e, p) => wrap(() => api.loadSheet(p), { error: '歌单加载失败' }));
ipcMain.handle('api:resolveUrl', (e, s, forceBackup, route) => wrapValue(() => api.resolveUrl(s, forceBackup, route || 0)));
ipcMain.handle('api:warmUrl', async (e, s) => { try { await api.warmUrl(s); } catch (err) {} return { ok: true }; });
ipcMain.handle('api:resolveFullVersion', (e, s) => wrapValue(() => api.resolveFullVersion(s)));
ipcMain.handle('api:resolvePic', (e, s) => wrapValue(() => api.resolvePic(s)));
ipcMain.handle('api:resolveLyric', (e, s) => wrapLines(() => api.resolveLyric(s)));
ipcMain.handle('api:matchLyric', (e, s) => wrapValue(() => api.matchLyric(s)));
ipcMain.handle('api:matchLyricByQuery', (e, q) => wrapValue(() => api.matchLyricByQuery(q)));
ipcMain.handle('api:matchCover', (e, s) => wrapValue(() => api.matchCover(s)));
ipcMain.handle('api:lookupQuark', (e, s) => wrapValue(() => api.lookupQuark(s)));
ipcMain.handle('local:scan', (e, dirs) => wrap(() => materializeEmbeddedCovers(scanner.scan(dirs)), []));
ipcMain.handle('local:defaultDirs', () => scanner.defaultDirs());
ipcMain.handle('local:pickDirs', async () => {
  if (!win) return [];
  const r = await dialog.showOpenDialog(win, {
    title: '选择本地音乐文件夹', properties: ['openDirectory', 'multiSelections']
  });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle('local:pickFiles', async () => {
  if (!win) return [];
  const r = await dialog.showOpenDialog(win, {
    title: '打开本地音频文件', properties: ['openFile', 'multiSelections'],
    filters: [{ name: '音频文件', extensions: ['mp3', 'flac', 'wav', 'm4a', 'ogg', 'aac', 'wma', 'opus', 'ape'] }]
  });
  return r.canceled ? [] : r.filePaths;
});

/** 缓存：在线歌下载到 userData/cache，文件名 = md5(cacheKey).flac/.mp3（按实际格式） */
function cacheFile(song, ext) {
  const key = api.cacheKey(song);
  const md5 = crypto.createHash('md5').update(key, 'utf8').digest('hex');
  return path.join(cacheDir(), md5 + (ext || '.mp3'));
}
function cachedPath(song) {
  for (const ext of ['.flac', '.mp3']) {
    const f = cacheFile(song, ext);
    try { if (fs.statSync(f).size > 0) return f; } catch (e) {}
  }
  return null;
}
function cacheSize() {
  let total = 0;
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    for (const f of fs.readdirSync(cacheDir())) {
      const st = fs.statSync(path.join(cacheDir(), f));
      if (st.isFile()) total += st.size;
    }
  } catch (e) {}
  return total;
}
ipcMain.handle('cache:status', () => ({ size: cacheSize(), dir: cacheDir() }));
ipcMain.handle('cache:path', (e, song) => cachedPath(song));
ipcMain.handle('cache:clear', () => {
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    for (const f of fs.readdirSync(cacheDir())) fs.unlinkSync(path.join(cacheDir(), f));
  } catch (e) {}
  return { ok: true };
});
/** 流式下载到临时文件（不整首读进内存，支持重定向，60s 空闲超时） */
function streamDownload(url, tmp, depth) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(e); }
    const lib = u.protocol === 'http:' ? http : https;
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch (e) {}
      reject(err);
    };
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET',
      headers: { 'User-Agent': api.UA, 'Referer': refererFor(url), 'Accept-Encoding': 'identity' },
      timeout: 60000
    }, res => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && (depth || 0) < 5) {
        res.resume();
        settled = true;
        return resolve(streamDownload(new URL(res.headers.location, u).toString(), tmp, (depth || 0) + 1));
      }
      if (code < 200 || code >= 300) { res.resume(); return fail(new Error('下载失败 HTTP ' + code)); }
      const ws = fs.createWriteStream(tmp);
      res.pipe(ws);
      res.on('error', fail);
      ws.on('error', fail);
      ws.on('finish', () => { if (!settled) { settled = true; resolve(); } });
    });
    req.on('timeout', () => fail(new Error('下载超时')));
    req.on('error', err => { if (!settled) { settled = true; reject(err); } });
    req.end();
  });
}
ipcMain.handle('cache:download', async (e, song) => {
  const key = api.cacheKey(song);
  const md5 = crypto.createHash('md5').update(key, 'utf8').digest('hex');
  const tmp = path.join(cacheDir(), 'dl_' + md5 + '.tmp');
  try {
    const url = await api.resolveUrl(song);
    if (!url) throw new Error('获取下载地址失败');
    fs.mkdirSync(cacheDir(), { recursive: true });
    await streamDownload(url, tmp, 0);
    if (fs.statSync(tmp).size < 1024) throw new Error('下载内容过小');
    // 按文件头判断真实格式，FLAC 存 .flac，保证播放器正确识别无损
    const fd = fs.openSync(tmp, 'r');
    const head = Buffer.alloc(16);
    let n = 0;
    try { n = fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
    const isFlac = n >= 4 && head.toString('ascii', 0, 4) === 'fLaC';
    const target = cacheFile(song, isFlac ? '.flac' : '.mp3');
    const other = cacheFile(song, isFlac ? '.mp3' : '.flac');
    try { if (fs.existsSync(other)) fs.unlinkSync(other); } catch (e2) {}
    if (fs.existsSync(target)) fs.unlinkSync(target);
    fs.renameSync(tmp, target);
    if (win) win.webContents.send('download:done', { key, path: target });
    return { ok: true, path: target, key };
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) {}
    return { error: err.message || String(err) };
  }
});

// 禁用硬件加速，避免部分机器/远程会话下 GPU 进程崩溃
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.disableHardwareAcceleration();

app.whenReady().then(() => {
  // 主站 sign 持久化：搜索时顺手登记，冷启动恢复，网易云歌缺 sign 时免去 10s+ 重搜
  try {
    const cfg0 = readConfig();
    if (cfg0 && cfg0.mainSigns) api.loadSigns(cfg0.mainSigns);
    api.setSignSink((k, v) => {
      try {
        const c = readConfig();
        c.mainSigns = Object.assign({}, c.mainSigns || {}, { [k]: v });
        writeConfig(c);
      } catch (err) {}
    });
  } catch (err) {}
  proxyServer.listen(0, '127.0.0.1', () => { proxyPort = proxyServer.address().port; });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
