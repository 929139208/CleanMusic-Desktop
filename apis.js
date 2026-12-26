'use strict';
/**
 * 音源接口层：从 Android 版完整移植
 *  - 主站 yinyueku.cn（搜索 / 歌单 / 直链 / 封面 / 歌词 / 夸克网盘查询）
 *  - 备用音源 gequhai.com（歌曲海）
 *  - 网易云官方 + GD 镜像无损优先
 *  - 歌词匹配与 LRC 解析（含净化、翻译合并）
 */
const https = require('https');
const http = require('http');
const { URL } = require('url');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const YINYUEKU = 'https://www.yinyueku.cn/api.php';
const GEQUHAI = 'https://www.gequhai.com';
const GD_API = 'https://music-api.gdstudio.xyz/api.php';
const GD_REFERER = 'https://music.gdstudio.xyz/';
let gdCooldownUntil = 0, gdFailStreak = 0; // GD 不可用则暂时跳过，避免每首歌白等
const NETEASE_SEARCH = 'https://music.163.com/api/cloudsearch/pc';
const NETEASE_PLAYLIST = 'https://music.163.com/api/playlist/detail?id=';
const NETEASE_PLAYER = 'https://music.163.com/api/song/enhance/player/url/v1';
const NETEASE_LYRIC = 'https://music.163.com/api/song/lyric';
// 快捷完整源：302 跳转到网易云完整音频（VIP 歌实测 0.4~1.2s 给 7~24MB 完整 MP3）
const METING_API = 'https://api.qijieya.cn/meting/';

const PROVIDER_MAIN = 0;
const PROVIDER_GEQUHAI = 1;
const PROVIDER_NETEASE = 2;

function enc(s) { return encodeURIComponent(s == null ? '' : String(s)); }
function str(v) { return v == null ? '' : String(v); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function parseLong(v) { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : 0; }

/** 通用 HTTP 请求，返回 {text, status, headers, buffer}；自动跟随重定向 */
function request(url, opt = {}) {
  const method = opt.method || 'GET';
  const body = opt.body == null ? null : Buffer.isBuffer(opt.body) ? opt.body : Buffer.from(String(opt.body), 'utf8');
  const timeout = opt.timeout || 12000;
  const maxRedirect = opt.maxRedirect == null ? 5 : opt.maxRedirect;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(e); }
    const lib = u.protocol === 'http:' ? http : https;
    const headers = Object.assign({
      'User-Agent': UA,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Encoding': 'identity'
    }, opt.headers || {});
    if (body != null) headers['Content-Length'] = body.length;
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method, headers, timeout
    }, res => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && maxRedirect > 0) {
        res.resume();
        const next = new URL(res.headers.location, u).toString();
        return resolve(request(next, Object.assign({}, opt, { url: next, maxRedirect: maxRedirect - 1 })));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve({ status: code, headers: res.headers, buffer, text: buffer.toString('utf8'), finalUrl: u.toString() });
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}
async function requestText(url, opt) {
  try { const r = await request(url, opt); return r.status === 200 ? r.text : null; }
  catch (e) { return null; }
}
async function headOk(url, headers) {
  try {
    const r = await request(url, { method: 'HEAD', headers, timeout: 8000 });
    return r.status === 200 || r.status === 302;
  } catch (e) { return false; }
}
async function contentLength(url, headers) {
  try {
    const r = await request(url, { method: 'HEAD', headers, timeout: 6000 });
    return Number(r.headers['content-length'] || 0);
  } catch (e) { return 0; }
}

function sanitize(s) { return str(s).replace(/[\\/:*?"<>|]/g, '_').trim(); }
function makeSong(o) {
  const id = str(o.id || '');
  const s = {
    online: true,
    id: parseLong(id),
    songId: id,
    title: str(o.name || o.title || '未知歌曲'),
    artist: str(o.artist || '未知歌手'),
    album: str(o.album || '未知专辑'),
    duration: o.duration || 0,
    path: '',
    albumId: 0,
    source: str(o.source || 'netease'),
    sign: str(o.sign || ''),
    urlId: str(o.url_id || o.urlId || id),
    picId: str(o.pic_id || o.picId || ''),
    lyricId: str(o.lyric_id || o.lyricId || id),
    quarkRef: str(o.quark_ref || o.quarkRef || ''),
    provider: o.provider == null ? PROVIDER_MAIN : o.provider,
    streamUrl: str(o.streamUrl || ''),
    picUrl: str(o.picUrl || ''),
    cachePath: str(o.cachePath || ''),
    qualityTag: str(o.qualityTag || '')
  };
  return s;
}
function makeLocalSong(o) {
  return {
    online: false, id: o.id || 0, songId: '', title: str(o.title || '未知歌曲'),
    artist: str(o.artist || '未知歌手'), album: str(o.album || '未知专辑'),
    duration: o.duration || 0, path: str(o.path || ''), albumId: 0,
    source: '', sign: '', urlId: '', picId: '', lyricId: '', quarkRef: '',
    provider: PROVIDER_MAIN, streamUrl: '', picUrl: '', cachePath: '', qualityTag: ''
  };
}
function cacheKey(s) {
  const base = sanitize(s.artist) + '|' + sanitize(s.title);
  return s.online ? 'net|' + base : base + '|' + Math.floor((s.duration || 0) / 1000);
}
function dedupKey(s) {
  return str(s.title).toLowerCase().replace(/\s/g, '') + '|' + str(s.artist).toLowerCase().replace(/\s/g, '');
}
function cleanQuery(s) {
  if (!s || !s.title) return '';
  const t = str(s.title).replace(/[（(].*?[)）]/g, '').trim();
  return t || str(s.title).trim();
}
function cleanTitle(s) {
  return str(s).replace(/[（(].*?[)）]/g, '').replace(/\[[^\]]*\]/g, '').trim();
}
function normalArtist(a) { return str(a).replace(/\./g, '').replace(/\s/g, '').toLowerCase(); }
function pickBest(list, origin) {
  const want = cleanQuery(origin);
  const wantArtist = normalArtist(origin && origin.artist);
  if (wantArtist) {
    for (const c of list) {
      if (cleanTitle(c.title) === want && normalArtist(c.artist).includes(wantArtist)) return c;
    }
  }
  for (const c of list) if (cleanTitle(c.title) === want) return c;
  return list[0];
}
function sortByRelevance(list, keyword) {
  const parts = keyword.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const score = s => {
    let sc = 0;
    const t = str(s.title).toLowerCase(), a = str(s.artist).toLowerCase();
    for (const p of parts) {
      if (t === p) sc += 4; else if (t.includes(p)) sc += 2;
      if (a.includes(p)) sc += 3; else if (p.includes(a) && a.length >= 2) sc += 3;
    }
    return sc;
  };
  list.sort((a, b) => score(b) - score(a));
}

// ===== LRC 解析与净化 =====
const TAG = /\[(\d{1,3}):(\d{1,2}(?:\.\d{1,3})?)\]/g;
const JUNK = new RegExp(
  '^\\s*[\\u4e00-\\u9fa5A-Za-z]{2,6}\\s*[:：]' +
  '|^\\s*(?:作词|作曲|编曲|演唱|监制|制作人|出品|发行|录音|混音|母带|吉他|贝斯|鼓|和声|策划|统筹|文案|词|曲|编|唱|OP|SP|原唱|翻唱)\\s*[:：]' +
  '|(?:^|[\\s:：])(?:作词|作曲|编曲|演唱|监制|制作人|出品|发行|录音|混音|母带|吉他|贝斯|鼓|和声|策划|统筹|文案|OP|SP)\\s*[:：]' +
  '|[a-zA-Z0-9.-]+\\.(?:com|cn|net|org|cc|me|tv)' +
  '|https?://|www\\.' +
  '|(?:歌词|LRC|lrc)\\s*(?:由|by|提供|制作|编辑|同步)' +
  '|(?:QQ音乐|网易云音乐|酷狗音乐|汽水音乐|咪咕音乐|5sing|音乐巴士|歌词控)' +
  '|(?:©|℗|®)\\s*\\S+' +
  '|^[\\[\\]()（）【】《》\\s·・.。,_\\-—=+*#|/\\\\]+$', 'i');
function cleanInvisible(s) {
  return str(s).replace(/[\ufeff\u200b\u200c\u200d\u2060]/g, '').replace(/\u00a0/g, ' ').trim();
}
function isJunk(text) {
  const clean = cleanInvisible(text);
  if (!clean) return true;
  if (/^\[[\d:.]+\]$/.test(clean)) return true;
  return JUNK.test(clean);
}
function parseLrc(raw, purify = true) {
  const lines = [];
  if (!raw) return lines;
  for (const row of String(raw).replace(/\r/g, '').split('\n')) {
    TAG.lastIndex = 0;
    const times = [];
    let m, end = 0;
    while ((m = TAG.exec(row)) !== null) {
      times.push(Math.round(Number(m[1]) * 60000 + Number(m[2]) * 1000));
      end = TAG.lastIndex;
    }
    if (!times.length) continue;
    const text = cleanInvisible(row.slice(end));
    if (!text || (purify && isJunk(text))) continue;
    for (const t of times) lines.push({ timeMs: t, text, translation: '' });
  }
  lines.sort((a, b) => a.timeMs - b.timeMs);
  return lines;
}
function mergeTranslation(lines, tlyric) {
  const tl = parseLrc(tlyric);
  for (const t of tl) {
    const idx = indexAt(lines, t.timeMs, 250);
    if (idx >= 0 && !lines[idx].translation) lines[idx].translation = t.text;
  }
  return lines;
}
function indexAt(lines, curMs, tolerance = 0) {
  let lo = 0, hi = lines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].timeMs <= curMs + tolerance) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

// ===== 歌单表 =====
const SHEETS = [
  { id: '19723756', name: '飙升榜', source: 'netease', category: '官方榜单', neteaseId: '19723756', count: 100 },
  { id: '3778678', name: '热歌榜', source: 'netease', category: '官方榜单', neteaseId: '3778678', count: 200 },
  { id: '3779629', name: '新歌榜', source: 'netease', category: '官方榜单', neteaseId: '3779629', count: 100 },
  { id: '2884035', name: '原创榜', source: 'netease', category: '官方榜单', neteaseId: '2884035', count: 100 },
  { id: '7785066739', name: '黑胶VIP热歌榜', source: 'netease', category: '官方榜单', neteaseId: null, count: 50 },
  { id: '2250011882', name: '抖音热歌', source: 'netease', category: '官方榜单', neteaseId: '2250011882', count: 81 },
  { id: 'music179300044856', name: '百听不厌', source: 'my', category: '热门场景', neteaseId: null, count: 823 },
  { id: 'music179300153426', name: '车载DJ', source: 'my', category: '热门场景', neteaseId: null, count: 705 },
  { id: 'music174727210412', name: '高效助眠', source: 'my', category: '热门场景', neteaseId: null, count: 366 },
  { id: 'music174723193145', name: '一人一首成名曲', source: 'my', category: '热门场景', neteaseId: null, count: 320 },
  { id: 'music17472336238', name: 'K歌金曲', source: 'my', category: '热门场景', neteaseId: null, count: 55 },
  { id: 'music179300427690', name: '流行钢琴曲', source: 'my', category: '曲风主题', neteaseId: null, count: 1000 },
  { id: 'music174727460767', name: '红歌经典', source: 'my', category: '曲风主题', neteaseId: null, count: 709 },
  { id: 'music179300323178', name: '欧美流行', source: 'my', category: '曲风主题', neteaseId: null, count: 245 },
  { id: 'music179300550766', name: '流行吉他曲', source: 'my', category: '曲风主题', neteaseId: null, count: 144 },
  { id: 'music174723400571', name: '影视金曲', source: 'my', category: '曲风主题', neteaseId: null, count: 100 },
  { id: 'music174723516789', name: '动漫音乐', source: 'my', category: '曲风主题', neteaseId: null, count: 100 }
];
function sheets() { return SHEETS; }

// ===== 主站结果里记录 url_id → source 的 sign：网易云来源的歌缺 sign 时可走主站完整源，免去重搜 =====
const MAIN_SIGN = new Map();
let signSink = null;
/** 由主进程注入持久化回调（写 userData/config.json 的 mainSigns） */
function setSignSink(fn) { signSink = typeof fn === 'function' ? fn : null; }
/** 启动时恢复历史 sign（避免每次冷启动都要重新搜索一次主站） */
function loadSigns(obj) {
  if (!obj || typeof obj !== 'object') return;
  for (const k of Object.keys(obj)) if (obj[k]) MAIN_SIGN.set(k, String(obj[k]));
}
function rememberSign(o) {
  if (!o) return;
  const sign = str(o.sign);
  const uid = str(o.url_id || o.urlId);
  const src = str(o.source) || 'netease';
  if (!sign || !uid) return;
  const key = src + '|' + uid;
  if (MAIN_SIGN.get(key) === sign) return;
  MAIN_SIGN.set(key, sign);
  if (signSink) { try { signSink(key, sign); } catch (e) {} }
}
function cachedSign(s) {
  if (!s) return '';
  const src = str(s.source), uid = str(s.urlId);
  if (!uid) return '';
  return MAIN_SIGN.get(src + '|' + uid) || MAIN_SIGN.get('netease|' + uid) || '';
}

// ===== 主站 yinyueku.cn =====
async function postYinyueku(body) {
  const resp = await requestText(YINYUEKU, {
    method: 'POST', body, timeout: 25000,
    headers: {
      'User-Agent': UA,
      'Referer': 'https://www.yinyueku.cn/',
      'Origin': 'https://www.yinyueku.cn',
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Accept': 'application/json, text/plain, */*'
    }
  });
  // 主站关闭公共 API 时会返回 HTML 提示页，不能当成 JSON 解析
  if (!resp || resp.trim().startsWith('<')) return null;
  return resp;
}
function parseMainArray(arr) {
  const list = [];
  if (!Array.isArray(arr)) return list;
  for (const o of arr) {
    if (!o || typeof o !== 'object') continue;
    rememberSign(o);
    const ar = Array.isArray(o.artist) ? o.artist.join(' / ') : str(o.artist);
    list.push(makeSong(Object.assign({}, o, { artist: ar || '未知歌手' })));
  }
  return list;
}
function extractUrl(resp) {
  try {
    const o = JSON.parse(resp || '');
    return typeof o.url === 'string' && o.url.startsWith('http') ? o.url : null;
  } catch (e) { return null; }
}
async function searchMain(q) {
  const body = 'types=search&count=20&pages=1&name=' + enc(q);
  const resp = await postYinyueku(body);
  if (!resp) return [];
  const trimmed = resp.trim();
  let arr = trimmed.startsWith('[') ? JSON.parse(trimmed) : (JSON.parse(trimmed).items || []);
  return parseMainArray(arr);
}
async function loadSheet(p) {
  if (p.neteaseId) return loadNeteasePlaylist(p.neteaseId);
  const body = 'types=playlist&id=' + enc(p.id) + '&source=' + enc(p.source);
  const resp = await postYinyueku(body);
  if (!resp) throw new Error('歌单加载失败');
  const trimmed = resp.trim();
  const arr = trimmed.startsWith('[') ? JSON.parse(trimmed) : [];
  return parseMainArray(arr);
}
async function search(keyword) {
  const q = str(keyword).trim();
  if (!q) throw new Error('请输入关键词');
  // 两源并行，避免慢音源串行叠加等待
  const [mainRes, gqhRes] = await Promise.allSettled([searchMain(q), searchGequhaiSync(q)]);
  const mainList = mainRes.status === 'fulfilled' ? (mainRes.value || []) : [];
  const gqhList = gqhRes.status === 'fulfilled' ? (gqhRes.value || []) : [];
  const merged = [], seen = new Set();
  for (const s of mainList) { const k = dedupKey(s); if (seen.add(k)) merged.push(s); }
  for (const s of gqhList) { const k = dedupKey(s); if (seen.add(k)) merged.push(s); }
  if (!merged.length) throw new Error('两个音源都没搜到相关歌曲');
  sortByRelevance(merged, q);
  return merged;
}
/** 流式搜索：主站与歌曲海谁先回就先给一批结果，界面可边搜边显示 */
function searchStreaming(keyword, onChunk, onDone) {
  const q = str(keyword).trim();
  if (!q) { onDone && onDone('请输入关键词'); return; }
  let left = 2, total = 0, done = false;
  const finish = () => {
    if (--left === 0 && !done) { done = true; onDone && onDone(total ? null : '两个音源都没搜到相关歌曲'); }
  };
  Promise.resolve().then(() => searchMain(q)).then(list => {
    total += (list || []).length;
    if (list && list.length && onChunk) onChunk(list);
  }).catch(() => {}).finally(finish);
  Promise.resolve().then(() => searchGequhaiSync(q)).then(list => {
    total += (list || []).length;
    if (list && list.length && onChunk) onChunk(list);
  }).catch(() => {}).finally(finish);
}
async function resolveMainUrl(s) {
  const body = 'types=url&id=' + enc(s.urlId) + '&source=' + enc(s.source) + '&sign=' + enc(s.sign);
  const url = extractUrl(await postYinyueku(body));
  if (url) return url;
  return fallbackResolve(s, false);
}
async function resolveMainPic(s) {
  if (!s.picId) return fallbackResolve(s, true);
  const songId = s.songId || String(s.id);
  const body = 'types=pic&id=' + enc(s.picId) + '&source=' + enc(s.source)
    + '&song=' + enc(songId) + '&sign=' + enc(s.sign);
  const url = extractUrl(await postYinyueku(body));
  return url || fallbackResolve(s, true);
}
async function resolveMainLyric(s) {
  const body = 'types=lyric&id=' + enc(s.lyricId) + '&source=' + enc(s.source) + '&sign=' + enc(s.sign);
  const resp = await postYinyueku(body);
  if (resp) {
    try {
      const o = JSON.parse(resp);
      const raw = str(o.lyric);
      if (raw && !raw.includes('签名错误')) {
        const lines = parseLrc(raw);
        if (str(o.tlyric) && !o.tlyric.includes('签名错误')) mergeTranslation(lines, o.tlyric);
        if (lines.length) return lines;
      }
    } catch (e) {}
  }
  // 主站公共 API 关闭时，直接用网易云歌曲 ID 取歌词
  const sid = s.lyricId || s.songId || String(s.id || '');
  const neteaseLines = lrcFromPair(await neteaseLyricText(sid));
  if (neteaseLines) return neteaseLines;
  return fallbackLyric(s);
}
async function fallbackResolve(s, forPic) {
  const q = cleanQuery(s);
  if (!q) return null;
  const list = await searchGequhaiSync(q);
  if (!list || !list.length) return null;
  const hit = pickBest(list, s);
  return forPic ? resolveGequhaiPic(hit) : resolveGequhaiUrl(hit);
}
async function fallbackLyric(s) {
  const q = cleanQuery(s);
  if (!q) return [];
  const list = await searchGequhaiSync(q);
  if (!list || !list.length) return [];
  return resolveGequhaiLyric(pickBest(list, s));
}
async function lookupQuark(s) {
  const name = cleanQuery(s), artist = str(s.artist).trim();
  if (!name || !artist) throw new Error('缺少歌名或歌手，无法查询网盘');
  const url = 'https://www.yinyueku.cn/quark-music.php?action=lookup&name=' + enc(name) + '&artist=' + enc(artist);
  const resp = await requestText(url, {
    headers: { 'User-Agent': UA, 'Referer': 'https://www.yinyueku.cn/', 'Accept': 'application/json' }
  });
  if (!resp) throw new Error('网盘查询失败');
  const o = JSON.parse(resp.trim());
  const song = o.song || {};
  if (o.found && String(song.status || '').toLowerCase() === 'ready'
      && str(song.share_url).startsWith('https://pan.quark.cn/s/')) return song.share_url;
  throw new Error('夸克网盘暂时没有收录这首');
}

// ===== 备用音源 歌曲海 gequhai.com =====
function gqHeaders(extra) {
  return Object.assign({
    'User-Agent': UA,
    'Referer': GEQUHAI + '/',
    'Origin': GEQUHAI,
    'X-Requested-With': 'XMLHttpRequest',
    'X-Custom-Header': 'Key'
  }, extra || {});
}
// 歌曲海搜索/播放页首次直连返回 403 + Set-Cookie，带该 Cookie 重试才 200（实测不带 Cookie 永远 403）
const gqCookies = {};
function gqSaveCookies(headers) {
  if (!headers) return;
  let sc = headers['set-cookie'];
  if (!sc) return;
  if (!Array.isArray(sc)) sc = [sc];
  for (const line of sc) {
    const kv = String(line).split(';')[0];
    const i = kv.indexOf('=');
    if (i > 0) gqCookies[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
}
function gqCookieHeader() {
  const keys = Object.keys(gqCookies);
  return keys.length ? { Cookie: keys.map(k => k + '=' + gqCookies[k]).join('; ') } : {};
}
async function gqRequest(url, opt) {
  const o = Object.assign({ timeout: 12000 }, opt || {});
  for (let attempt = 0; attempt < 4; attempt++) {
    let r;
    try {
      r = await request(url, Object.assign({}, o, {
        headers: Object.assign({ 'User-Agent': UA, 'Referer': GEQUHAI + '/' }, o.headers || {}, gqCookieHeader())
      }));
    } catch (e) { return null; }
    gqSaveCookies(r.headers);
    if (r.status === 200) return r.text;
    if (r.status !== 403) return null;
  }
  return null;
}
function gqMatch(html, variable, quote) {
  const p = html.indexOf(variable);
  if (p < 0) return null;
  const eq = html.indexOf('=', p + variable.length);
  if (eq < 0) return null;
  const q1 = html.indexOf(quote, eq);
  if (q1 < 0) return null;
  const q2 = html.indexOf(quote, q1 + 1);
  if (q2 < 0) return null;
  return html.slice(q1 + 1, q2);
}
function stripTags(s) {
  return str(s).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
}
function extractGqDiv(html, id) {
  const p = html.indexOf('id="' + id + '"');
  if (p < 0) return null;
  const gt = html.indexOf('>', p);
  if (gt < 0) return null;
  const close = html.indexOf('</div>', gt);
  return close < 0 ? null : html.slice(gt + 1, close);
}
function parseGqSearch(html) {
  const items = [];
  for (const row of html.split('<tr>')) {
    const m = row.match(/href="\/play\/(\d+)"/);
    if (!m) continue;
    const linkPos = row.indexOf('/play/' + m[1]);
    const aStart = row.lastIndexOf('<a', linkPos);
    const aEnd = row.indexOf('</a>', linkPos);
    let name = null, artist = '';
    if (aStart >= 0 && aEnd > aStart) name = stripTags(row.slice(row.indexOf('>', aStart) + 1, aEnd));
    if (aEnd > 0) {
      const nextTd = row.indexOf('<td', aEnd);
      if (nextTd >= 0) {
        const gt = row.indexOf('>', nextTd), close = row.indexOf('</td>', gt);
        if (gt > 0 && close > gt) artist = stripTags(row.slice(gt + 1, close));
      }
    }
    if (name) items.push({ uid: m[1], name, artist: artist || '未知歌手' });
  }
  return items;
}
async function searchGequhaiSync(keyword) {
  const q = str(keyword).trim();
  if (!q) return [];
  try {
    await gqRequest(GEQUHAI + '/api/s', {
      method: 'POST', body: 'keyword=' + enc(q),
      headers: gqHeaders({ 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' })
    });
  } catch (e) {}
  const html = await gqRequest(GEQUHAI + '/search?s=' + enc(q), {
    headers: { 'User-Agent': UA, 'Referer': GEQUHAI + '/' }
  });
  if (!html) return null;
  return parseGqSearch(html).map(it => makeSong({
    id: it.uid, name: it.name, artist: it.artist, album: '未知专辑',
    url_id: it.uid, lyric_id: it.uid, source: 'gequhai', provider: PROVIDER_GEQUHAI
  }));
}
function gqUid(s) {
  if (s && /^\d+$/.test(str(s.urlId))) return str(s.urlId);
  if (s && /^\d+$/.test(str(s.songId))) return str(s.songId);
  return null;
}
async function resolveGequhaiUrl(s) {
  const uid = gqUid(s);
  if (!uid) return null;
  const html = await gqRequest(GEQUHAI + '/play/' + uid, {
    headers: { 'User-Agent': UA, 'Referer': GEQUHAI + '/' }
  });
  if (!html) return null;
  let playId = gqMatch(html, 'window.play_id', "'") || gqMatch(html, 'window.play_id', '"');
  if (!playId || playId.length < 8) return null;
  const resp = await gqRequest(GEQUHAI + '/api/music', {
    method: 'POST', body: 'id=' + enc(playId) + '&type=0&uid=' + enc(uid),
    headers: gqHeaders({ 'X-Requested-With': 'http', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' })
  });
  return extractUrl(resp);
}
async function resolveGequhaiPic(s) {
  const uid = gqUid(s);
  if (!uid) return null;
  const html = await gqRequest(GEQUHAI + '/play/' + uid, {
    headers: { 'User-Agent': UA, 'Referer': GEQUHAI + '/' }
  });
  if (!html) return null;
  const cover = gqMatch(html, 'window.mp3_cover', "'") || gqMatch(html, 'window.mp3_cover', '"');
  return cover && cover.startsWith('http') ? cover : null;
}
async function resolveGequhaiLyric(s) {
  const uid = gqUid(s);
  if (!uid) return [];
  const html = await gqRequest(GEQUHAI + '/play/' + uid, {
    headers: { 'User-Agent': UA, 'Referer': GEQUHAI + '/' }
  });
  if (!html) return [];
  let raw = extractGqDiv(html, 'content-lrc2');
  if (!raw || !raw.trim()) raw = extractGqDiv(html, 'content-lrc');
  if (!raw || !raw.trim()) return [];
  const lrc = raw.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
  return parseLrc(lrc);
}

// ===== 网易云音源 =====
const COVER_MARK = /翻唱|cover|\blive\b|现场|dj|remix|伴奏|纯音乐|钢琴|吉他|弦乐|女声|男声|童声|合唱|史诗|史詩|治愈|改编|串烧|片段|剪辑|[（(\[【]\s*原唱|^原唱\s*[:：]/i;
function neteaseHeaders(extra) {
  return Object.assign({ 'User-Agent': UA, 'Referer': 'https://music.163.com/', 'Accept': 'application/json, text/plain, */*' }, extra || {});
}
function songFromNetease(song) {
  if (!song || song.id == null) return null;
  const sid = String(song.id);
  if (sid === '0' || !sid) return null;
  const ar = song.ar || song.artists || [];
  const artist = ar.map(a => str(a.name)).join(' / ') || '未知歌手';
  const al = song.al || song.album || {};
  let cover = str(al.picUrl || '');
  if (cover && !cover.includes('?')) cover += '?param=300y300';
  const s = makeSong({
    id: sid, name: str(song.name || '未知歌曲'), artist,
    album: str(al.name || '网易云音乐'),
    duration: Number(song.dt || song.duration || 0), // 毫秒（界面 fmt 与时长兜底统一按毫秒）
    source: 'netease', provider: PROVIDER_NETEASE
  });
  if (cover) s.picUrl = cover;
  return s;
}
function originalScore(song, title, artist, parts) {
  let score = 0;
  const t = str(title).toLowerCase(), a = str(artist).toLowerCase();
  for (const p of parts) {
    if (p.length < 2) continue;
    if (t === p) score += 6; else if (t.includes(p)) score += 3;
    if (a === p) score += 10; else if (a.includes(p) || p.includes(a)) score += 4;
  }
  const oct = song.originCoverType || 0;
  const origin = song.originSongSimpleData;
  let originArtist = '';
  if (origin && Array.isArray(origin.artists) && origin.artists.length) originArtist = str(origin.artists[0].name).toLowerCase();
  if (oct === 1) score += 10; else if (oct === 0) score += 3; else if (oct === 2) score -= 12; else if (oct >= 3) score -= 14;
  if (origin) {
    score -= 8;
    for (const p of parts) if (p.length >= 2 && originArtist && (originArtist.includes(p) || p.includes(originArtist))) score += 4;
  }
  if (COVER_MARK.test(t)) score -= 10;
  if (!/[（(\[【]/.test(t)) score += 2;
  if (song.hr) score += 2;
  if (song.sq) score += 1;
  return score;
}
async function searchNetease(keyword) {
  const q = str(keyword).trim();
  if (!q) throw new Error('请输入关键词');
  const resp = await requestText(NETEASE_SEARCH, {
    method: 'POST', body: 's=' + enc(q) + '&type=1&limit=30&offset=0',
    headers: neteaseHeaders({ 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' })
  });
  if (!resp) throw new Error('网易云搜索失败');
  const o = JSON.parse(resp);
  const songs = (o.result && o.result.songs) || [];
  const parts = q.toLowerCase().split(/\s+/).filter(Boolean);
  const scored = [];
  for (const raw of songs) {
    const s = songFromNetease(raw);
    if (s) scored.push({ s, sc: originalScore(raw, s.title, s.artist, parts) });
  }
  scored.sort((a, b) => b.sc - a.sc);
  return scored.map(x => x.s);
}
async function loadNeteasePlaylist(listId) {
  const resp = await requestText(NETEASE_PLAYLIST + enc(listId), { headers: neteaseHeaders() });
  if (!resp) throw new Error('歌单加载失败');
  const o = JSON.parse(resp);
  const tracks = (o.result && o.result.tracks) || [];
  return tracks.map(songFromNetease).filter(Boolean);
}
const mirrorCache = new Map();
const MIRROR_TTL = 6 * 60 * 1000;
async function gdMirrorFlac(sid) {
  const hit = mirrorCache.get(sid);
  if (hit && hit.expire > Date.now()) return hit.url;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const url = GD_API + '?types=url&source=netease&id=' + enc(sid) + '&br=999';
      const resp = await requestText(url, {
        headers: { 'User-Agent': UA, 'Referer': GD_REFERER, 'Origin': 'https://music.gdstudio.xyz' }
      });
      if (!resp) { await sleep(attempt === 0 ? 1200 : 2200); continue; }
      const o = JSON.parse(resp);
      if (typeof o.url !== 'string' || !o.url.startsWith('http')) { await sleep(attempt === 0 ? 1200 : 2200); continue; }
      const br = Number(o.br || 0);
      const ext = (o.url.toLowerCase().includes('flac') || br >= 900) ? 'flac' : 'mp3';
      if (ext === 'flac') mirrorCache.set(sid, { url: o.url, expire: Date.now() + MIRROR_TTL });
      return o.url;
    } catch (e) { await sleep(attempt === 0 ? 1200 : 2200); }
  }
  return null;
}
async function neteaseDurationMs(sid) {
  const resp = await requestText('https://music.163.com/api/song/detail?ids=%5B' + sid + '%5D', { headers: neteaseHeaders() });
  try { return Number((JSON.parse(resp).songs || [])[0].dt || 0); } catch (e) { return 0; }
}
/** 读音频头 16 字节：判定真实编码（fLaC / ID3 / ADTS），并取 content-range 总大小 */
async function probeMagic(url) {
  try {
    const referer = /music\.126\.net|music.163.com/i.test(url) ? 'https://music.163.com/' : GD_REFERER;
    const r = await request(url, {
      headers: { Range: 'bytes=0-15', 'User-Agent': UA, 'Referer': referer }, timeout: 6000
    });
    const buf = r.buffer || Buffer.alloc(0);
    const total = Number((String(r.headers['content-range'] || '').split('/')[1] || '').trim()) ||
      Number(r.headers['content-length'] || 0);
    return { magic: buf.slice(0, 4).toString('ascii'), total };
  } catch (e) { return null; }
}
async function verifyQuality(url, claimed, sid) {
  const lower = url.toLowerCase();
  const probe = await probeMagic(url);
  if (probe && probe.magic === 'fLaC') return '无损FLAC';
  const claimLossless = /FLAC|无损|hires|lossless/i.test(str(claimed));
  if (claimLossless && probe) {
    const dur = await neteaseDurationMs(sid);
    if (probe.total > 0 && dur > 0) {
      const kbps = probe.total * 8 / (dur / 1000) / 1000;
      if (kbps >= 900) return '无损FLAC';
      if (kbps >= 320) return '320K';
      if (kbps >= 192) return '192K';
      return '128K';
    }
    return '在线';
  }
  if (claimLossless && lower.includes('flac')) return '无损FLAC';
  if (/320/.test(str(claimed))) return '320K';
  if (/192/.test(str(claimed))) return '192K';
  if (/128/.test(str(claimed))) return '128K';
  return '在线';
}
/** 解析 "0.46 MB" / "8.2MB" / "0B" / "812KB" 之类的大小字符串为 MB，失败返回 -1 */
function parseSizeMb(s) {
  if (s == null) return -1;
  const m = String(s).trim().toUpperCase().match(/([0-9]+(?:\.[0-9]+)?)\s*(TB|GB|MB|KB|B)/);
  if (!m) return -1;
  const v = Number(m[1]);
  switch (m[2]) {
    case 'TB': return v * 1024 * 1024;
    case 'GB': return v * 1024;
    case 'MB': return v;
    case 'KB': return v / 1024;
    default: return v / (1024 * 1024);
  }
}
/**
 * 快捷完整源：meting 接口（api.qijieya.cn/meting/?type=url&id=）302 跳转到网易云完整音频。
 * 用 Range bytes=0-0 读真实总长（不整首下载），>=1.2MB 且非 html 才算完整版；拿不到返回 null。
 */
async function metingFullUrl(sid) {
  if (!sid) return null;
  try {
    const r = await request(METING_API + '?type=url&id=' + enc(sid), {
      headers: { 'User-Agent': UA, Range: 'bytes=0-0' }, timeout: 5500
    });
    if (r.status !== 200 && r.status !== 206) return null;
    let total = 0;
    const cr = String(r.headers['content-range'] || '');
    const slash = cr.lastIndexOf('/');
    if (slash >= 0) total = Number(cr.slice(slash + 1).trim()) || 0;
    if (!total) total = Number(r.headers['content-length'] || 0);
    if (total < 1200000) return null;
    const ct = String(r.headers['content-type'] || '').toLowerCase();
    if (ct.includes('text/html')) return null;
    const u = r.finalUrl || '';
    if (!/^https?:\/\//.test(u) || u.includes('api.qijieya.cn')) return null;
    return u;
  } catch (e) { return null; }
}
async function mirrorRoute(sid, route) {
  try {
    if (route === 0) {
      // 海棠 API：size 形如 "0.46 MB" / "31.2 MB"
      const resp = await requestText('https://musicapi.haitangw.net/music/wy.php?id=' + enc(sid) + '&level=lossless&type=json', { headers: neteaseHeaders() });
      if (resp) {
        const d = JSON.parse(resp).data || {};
        if (typeof d.url === 'string' && d.url.startsWith('http')) return [d.url, d.quality || '在线', parseSizeMb(d.size)];
      }
    } else if (route === 1) {
      // bugpk：size 形如 "8.22MB" / "0B"
      const resp = await requestText('https://api.bugpk.com/api/163_music?ids=' + enc(sid) + '&level=lossless&type=json', { headers: neteaseHeaders() });
      if (resp) {
        const o = JSON.parse(resp);
        if (typeof o.url === 'string' && o.url.startsWith('http')) return [o.url, o.level || '在线', parseSizeMb(o.size)];
      }
    } else if (route === 2) {
      // 官方无损接口：响应带 size 字节数
      const resp = await requestText(NETEASE_PLAYER + '?ids=%5B' + sid + '%5D&level=lossless&encodeType=flac', {
        method: 'POST', body: 'ids=[' + sid + ']&level=lossless&encodeType=flac',
        headers: neteaseHeaders({ 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' })
      });
      if (resp) {
        const d = (JSON.parse(resp).data || [])[0] || {};
        if (typeof d.url === 'string' && d.url.startsWith('http')) {
          const size = Number(d.size || 0);
          return [d.url, Number(d.br || 0) >= 900000 ? '无损FLAC' : '高码率', size > 0 ? size / 1048576 : -1];
        }
      }
    }
  } catch (e) {}
  return null;
}
/**
 * 网易云直链解析（快失败版，与安卓 v10.26 对齐）：
 * 官方 exhigh 320K（0.1~0.2s，自带 size 判试听）→ 试听/无地址时先试 meting 快捷完整源
 * → GD 无损（900ms 限时、连续失败冷却 60s）→ 海棠/bugpk/官方无损（按声明大小过滤试听）。
 * 全失败返回 null，由上层改走主站完整源（主站同一首歌给 8~11MB 完整版）。
 */
async function resolveNeteaseUrl(s) {
  const sid = s.songId || (s.id > 0 ? String(s.id) : '');
  if (!sid) return null;
  // 1) 官方 exhigh：响应自带 size，<1.2MB 即试听（网易云未登录只给 30/45 秒）
  let trial = false;
  try {
    const resp = await requestText(NETEASE_PLAYER + '?ids=%5B' + sid + '%5D&level=exhigh&encodeType=mp3', {
      method: 'POST', body: 'ids=[' + sid + ']&level=exhigh&encodeType=mp3', timeout: 6000,
      headers: neteaseHeaders({ 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' })
    });
    if (resp) {
      const d = (JSON.parse(resp).data || [])[0] || {};
      const size = Number(d.size || 0);
      if (typeof d.url === 'string' && d.url.startsWith('http')) {
        if (!(size > 0 && size < 1200000)) {
          const br = Number(d.br || 0);
          s.qualityTag = br >= 320000 ? '320K' : br >= 192000 ? '192K' : '128K';
          return d.url;
        }
        trial = true;
      }
    }
  } catch (e) {}
  // 2) 试听/没给地址：先试 meting 快捷完整源（实测 0.4~1.2s 拿到完整 MP3）
  const meting = await metingFullUrl(sid);
  if (meting) { s.qualityTag = '320K'; return meting; }
  if (trial) return null; // 官方明确只给试听：交给上层主站完整源
  // 3) GD 音乐台 FLAC（900ms 限时，连续失败冷却 60s）
  if (Date.now() >= gdCooldownUntil) {
    let gd = null;
    try { gd = await Promise.race([gdMirrorFlac(sid), sleep(900).then(() => null)]); } catch (e) {}
    if (gd && gd.startsWith('http')) {
      gdFailStreak = 0;
      s.qualityTag = await verifyQuality(gd, '无损FLAC', sid);
      return gd;
    }
    if (++gdFailStreak >= 2) { gdCooldownUntil = Date.now() + 60000; gdFailStreak = 0; }
  }
  // 4) 海棠 / bugpk / 官方无损：按响应声明的大小先过滤试听，全部不成则失败
  for (const route of [0, 1, 2]) {
    let hit = null;
    try { hit = await mirrorRoute(sid, route); } catch (e) { hit = null; }
    if (!hit || !hit[0] || !/^https?:/.test(hit[0])) continue;
    const sizeMb = Number(hit[2]);
    if (sizeMb > 0 && sizeMb * 1048576 < 2400000) continue; // 声明就是试听/截断
    if (sizeMb < 0 && await isPreviewClip(hit[0], s)) continue; // 大小未知时探一次
    s.qualityTag = await verifyQuality(hit[0], hit[1], sid);
    return hit[0];
  }
  return null;
}
/** 网易云官方搜索（本地歌词匹配主链路，yinyueku 关闭公共 API 后仍稳定可用） */
async function neteaseSearchItems(name) {
  const q = str(name).trim();
  if (!q) return [];
  try {
    const resp = await requestText(NETEASE_SEARCH, {
      method: 'POST',
      body: 's=' + enc(q) + '&type=1&offset=0&limit=30',
      headers: neteaseHeaders({
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Origin': 'https://music.163.com'
      }),
      timeout: 10000
    });
    if (!resp) return [];
    const o = JSON.parse(resp);
    const songs = (o.result && o.result.songs) || [];
    return songs.filter(s => s && s.id).map(s => ({
      id: String(s.id), source: 'netease', sign: '', lyricId: String(s.id),
      name: str(s.name),
      artist: Array.isArray(s.ar) ? s.ar.map(a => str(a.name)).join(' / ') : str(s.artist || ''),
      durationMs: Number(s.dt) || 0,
      picUrl: s.al && s.al.picUrl ? str(s.al.picUrl).replace(/^http:/, 'https:') + '?param=300y300' : ''
    })).filter(h => h.lyricId);
  } catch (e) { return []; }
}
/** 按网易云歌曲 ID 取原始 LRC + 翻译 */
async function neteaseLyricText(sid) {
  if (!sid || !/^\d+$/.test(String(sid))) return null;
  try {
    const resp = await requestText(NETEASE_LYRIC + '?id=' + enc(sid) + '&lv=1&kv=1&tv=-1', {
      headers: neteaseHeaders(), timeout: 10000
    });
    if (!resp) return null;
    const o = JSON.parse(resp);
    const raw = str((o.lrc || {}).lyric).replace(/\r/g, '');
    const tl = str((o.tlyric || {}).lyric).replace(/\r/g, '');
    return raw ? [raw, tl] : null;
  } catch (e) { return null; }
}
function lrcFromPair(pair) {
  if (!pair || !pair[0]) return null;
  const lines = parseLrc(pair[0]);
  if (pair[1]) mergeTranslation(lines, pair[1]);
  return lines.length ? lines : null;
}
async function resolveNeteaseLyric(s) {
  const sid = s.songId || String(s.id || '');
  return lrcFromPair(await neteaseLyricText(sid)) || [];
}

// 试听片段检测：Range 取真实总长度，<1.2MB（约 30s@320K / 75s@128K）判为试听/截断。
// 探测失败不误杀；不做短时长豁免（网易云试听常被标 dt=30s/45s，豁免会放行试听）。
async function isPreviewClip(url, s) {
  if (!url || !/^https?:\/\//.test(url)) return false;
  try {
    const r = await request(url, { headers: { 'User-Agent': UA, Range: 'bytes=0-0' }, timeout: 2500 });
    if (r.status !== 200 && r.status !== 206) return false;
    const cr = r.headers['content-range'];
    let total = 0;
    if (cr) { const p = String(cr).split('/'); total = Number(p[p.length - 1]) || 0; }
    if (!total) total = Number(r.headers['content-length'] || 0);
    if (!total) return false;
    return total < 1200000;
  } catch (e) { return false; }
}

// 试听/失效时升级：先重解析网易云完整源，仍失败再走主站完整版（含按歌名重搜）
async function upgradeFromPreview(s, fallbackUrl) {
  const sid = str(s && s.songId || '');
  const canNetease = String(s && s.source || '').toLowerCase() === 'netease' || /^\d{6,}$/.test(sid);
  if (canNetease) {
    try {
      const u = await resolveNeteaseUrl(s);
      if (u && !(await isPreviewClip(u, s))) return u;
    } catch (e) {}
  }
  return resolveMainFull(s, fallbackUrl);
}

// ===== 统一分流入口（与安卓 v10.26 对齐：快通道 + 直链缓存 + 并发合并 + 单曲手动选源） =====
const ROUTE_AUTO = 0, ROUTE_OFFICIAL = 1, ROUTE_LOSSLESS = 2, ROUTE_MAIN = 3, ROUTE_BACKUP = 4;
function routeName(r) {
  if (r === ROUTE_OFFICIAL) return '网易云官方 320K';
  if (r === ROUTE_LOSSLESS) return '网易云无损优先';
  if (r === ROUTE_MAIN) return '聚合主站';
  if (r === ROUTE_BACKUP) return '歌曲海备用';
  return '自动';
}
const URL_CACHE = new Map();
const URL_TTL = 10 * 60 * 1000;
function urlCacheKey(s) {
  return s ? [str(s.source), str(s.urlId), str(s.sign)].join('|') : '';
}
function invalidateUrl(s) {
  const k = urlCacheKey(s);
  if (k) URL_CACHE.delete(k);
}
async function resolveFastNetease(s) {
  const sid = str(s && s.urlId || '');
  if (!sid || !/^\d{6,}$/.test(sid) || String(s.source || '').toLowerCase() !== 'netease') return null;
  try {
    const body = 'ids=[' + sid + ']&level=exhigh&encodeType=mp3';
    const resp = await requestText(NETEASE_PLAYER + '?ids=%5B' + sid + '%5D&level=exhigh&encodeType=mp3', {
      method: 'POST', body, timeout: 6000,
      headers: neteaseHeaders({ 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' })
    });
    if (!resp) return null;
    const d = (JSON.parse(resp).data || [])[0] || {};
    if (typeof d.url !== 'string' || !d.url.startsWith('http')) return null;
    const size = Number(d.size || 0);
    if (size > 0 && size < 1200000) return null;
    const br = Number(d.br || 0);
    s.qualityTag = br >= 320000 ? '320K' : br >= 192000 ? '192K' : '128K';
    const k = urlCacheKey(s);
    if (k) URL_CACHE.set(k, { url: d.url, expire: Date.now() + URL_TTL });
    return d.url;
  } catch (e) { return null; }
}
async function resolveMainRaw(s) {
  const sign = str(s.sign) || cachedSign(s); // 搜索时顺手登记的主站 sign，省掉一次 10s+ 的重搜
  const u = extractUrl(await postYinyueku('types=url&id=' + enc(s.urlId)
    + '&source=' + enc(s.source) + '&sign=' + enc(sign)));
  return (u && !(await isPreviewClip(u, s))) ? u : null;
}
/** 主站完整源（同一首歌主站给 8~11MB 完整版）：先缓存 sign 直取，仍不行按歌名重搜主站 */
async function resolveMainFull(s, fallbackUrl) {
  try {
    const sign = str(s.sign) || cachedSign(s);
    const url = extractUrl(await postYinyueku('types=url&id=' + enc(str(s.urlId))
      + '&source=' + enc(str(s.source)) + '&sign=' + enc(sign)));
    if (url && !(await isPreviewClip(url, s))) {
      const k = urlCacheKey(s);
      if (k) URL_CACHE.set(k, { url, expire: Date.now() + URL_TTL });
      return url;
    }
    if (fallbackUrl && !(await isPreviewClip(fallbackUrl, s))) return fallbackUrl;
  } catch (e) {
    if (fallbackUrl && !(await isPreviewClip(fallbackUrl, s))) return fallbackUrl;
  }
  return resolveByMainSearch(s);
}
/** 试听兜底：强制重新解析完整版（忽略当前失效直链），每首歌调用一次 */
async function resolveFullVersion(s) {
  if (!s) return null;
  return resolveMainFull(s, null);
}
/** 终极兜底：按歌名搜主站拿到带 sign 的结果再取完整版（网易云来源缺 sign 时必要） */
async function resolveByMainSearch(s) {
  try {
    const q = cleanQuery(s);
    if (!q) return null;
    let list = [];
    try { list = await searchMain(q); } catch (e) {}
    if (list && list.length) {
      const hit = pickBest(list, s);
      const u = await resolveMainRaw(hit);
      if (u) return u;
    }
  } catch (e) {}
  return null;
}
async function resolveMainDirect(s) {
  try {
    const sign = str(s.sign) || cachedSign(s);
    const url = extractUrl(await postYinyueku('types=url&id=' + enc(str(s.urlId))
      + '&source=' + enc(str(s.source)) + '&sign=' + enc(sign)));
    if (url && !(await isPreviewClip(url, s))) return url;
  } catch (e) {}
  return upgradeFromPreview(s, null);
}
/** 同一直链的并发解析请求合并（预取与手动切歌撞同一首只解析一次） */
const PENDING = new Map();
async function resolveAutoCore(s, k) {
  if (s.provider === PROVIDER_NETEASE) {
    // 网易云未登录常给 30/45 秒试听：完整源（exhigh → meting → 无损）拿不到就改走主站完整版
    const u = await resolveNeteaseUrl(s);
    if (u && !(await isPreviewClip(u, s))) {
      if (k) URL_CACHE.set(k, { url: u, expire: Date.now() + URL_TTL });
      return u;
    }
    return (await resolveMainFull(s, null)) || (await fallbackResolve(s, false));
  }
  // 非网易云来源：优先官方 exhigh 快通道（0.1~0.2s，自带 size 判试听），主站 3~4s 兜底
  const fast = await resolveFastNetease(s);
  if (fast) return fast;
  try {
    const sign = str(s.sign) || cachedSign(s);
    const url = extractUrl(await postYinyueku('types=url&id=' + enc(str(s.urlId))
      + '&source=' + enc(str(s.source)) + '&sign=' + enc(sign)));
    if (url) {
      if (!(await isPreviewClip(url, s))) {
        if (k) URL_CACHE.set(k, { url, expire: Date.now() + URL_TTL });
        return url;
      }
      return upgradeFromPreview(s, url); // 主站只给试听 → 换网易云完整源
    }
    return upgradeFromPreview(s, null); // 主站直链失效 → 无损源/备用源兜底
  } catch (e) {
    return upgradeFromPreview(s, null);
  }
}
async function resolveUrl(s, forceBackup = false, route = ROUTE_AUTO) {
  if (!s) return null;
  if (route !== ROUTE_AUTO) invalidateUrl(s);
  if (route === ROUTE_OFFICIAL) {
    const u = await resolveFastNetease(s);
    if (u) return u;
    return upgradeFromPreview(s, null);
  }
  if (route === ROUTE_LOSSLESS) {
    const u = await resolveNeteaseUrl(s);
    if (u && !(await isPreviewClip(u, s))) return u;
    return (await resolveMainRaw(s)) || (await resolveByMainSearch(s)) || (await resolveGequhaiUrl(s)) || fallbackResolve(s, false);
  }
  if (route === ROUTE_MAIN) return resolveMainDirect(s);
  if (route === ROUTE_BACKUP || forceBackup || s.provider === PROVIDER_GEQUHAI) {
    const u = await resolveGequhaiUrl(s);
    if (!u) return upgradeFromPreview(s, null);
    return (await isPreviewClip(u, s)) ? upgradeFromPreview(s, u) : u;
  }
  const k = urlCacheKey(s);
  const hit = k ? URL_CACHE.get(k) : null;
  if (hit && Date.now() < hit.expire) return hit.url;
  if (hit) URL_CACHE.delete(k);
  if (!k) return resolveAutoCore(s, null);
  const inflight = PENDING.get(k);
  if (inflight) return inflight;
  const p = resolveAutoCore(s, k);
  PENDING.set(k, p);
  p.catch(() => {}).finally(() => { if (PENDING.get(k) === p) PENDING.delete(k); });
  return p;
}
/** 后台预热下一首直链（只填直链缓存，不回调 UI），下一首/自动切歌时秒开 */
async function warmUrl(s) {
  if (!s || !s.online) return;
  const k = urlCacheKey(s);
  if (k) {
    const hit = URL_CACHE.get(k);
    if (hit && Date.now() < hit.expire) return;
  }
  try { await resolveUrl(s, false, ROUTE_AUTO); } catch (e) {}
}
async function resolvePic(s) {
  if (!s) return null;
  if (s.provider === PROVIDER_NETEASE) return s.picUrl || null;
  if (s.provider === PROVIDER_GEQUHAI) return resolveGequhaiPic(s);
  return resolveMainPic(s);
}
async function resolveLyric(s) {
  if (!s) return [];
  if (s.provider === PROVIDER_NETEASE) return resolveNeteaseLyric(s);
  if (s.provider === PROVIDER_GEQUHAI) return resolveGequhaiLyric(s);
  return resolveMainLyric(s);
}

// ===== 本地歌曲歌词匹配（从 Android LyricApi 移植） =====
const ARTIST_ALIAS = new Map();
[
  ['周杰伦', 'jay'], ['林俊杰', 'jj'], ['张学友', 'jacky'], ['刘德华', 'andy'],
  ['陈奕迅', 'eason'], ['郭富城', 'aaron'], ['黎明', 'leon'], ['王力宏', 'wang力宏'],
  ['陶喆', 'davidtao'], ['蔡依林', 'jolin'], ['孙燕姿', 'stefanie'], ['梁静茹', 'fish'],
  ['张惠妹', 'amei'], ['那英', 'na ying'], ['韩红', 'han hong'], ['五月天', 'mayday'],
  ['Beyond', 'beyond'], ['张杰', 'zhang jie'], ['李荣浩', 'li ronghao'],
  ['薛之谦', 'joker xue'], ['邓紫棋', 'g.e.m']
].forEach(([zh, en]) => { ARTIST_ALIAS.set(norm(zh), norm(en)); ARTIST_ALIAS.set(norm(en), norm(zh)); });

function norm(s) {
  return str(s).toLowerCase().replace(/[\s\-_()（）\[\]【】.·,，、'"!！?？:：]/g, '').trim();
}
function cleanLocalTitle(t) {
  let s = str(t).trim()
    .replace(/\.(mp3|m4a|flac|wav|ogg|aac|wma)$/i, '')
    .replace(/^\d{1,3}[\.\-、\s]+/, '');
  if (s.includes(' - ')) s = s.split(' - ').pop().trim();
  return s.replace(/[\[【][^\]】]*[\]】]/g, ' ').replace(/\([^)]*\)/g, ' ').replace(/（[^）]*）/g, ' ').replace(/\s+/g, ' ').trim();
}
function cleanLocalArtist(a) {
  let s = str(a).trim().replace(/\s*(feat\.?|ft\.?|&|with)\s+.*$/i, '');
  return s.split(/[/(/&、,，]/)[0].replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, ' ').trim();
}
function similarEnough(a, b) {
  if (!a.includes(b) && !b.includes(a)) return false;
  const min = Math.min(a.length, b.length), max = Math.max(a.length, b.length);
  return min >= 2 && min * 10 >= max * 6;
}
function artistEquivalent(a, b) {
  if (a === b) return true;
  const am = ARTIST_ALIAS.get(a), bm = ARTIST_ALIAS.get(b);
  if (am && am === b) return true;
  if (bm && bm === a) return true;
  if (am && bm && am === bm) return true;
  return false;
}
function lyricScore(t1, a1, t2, a2) {
  const nt1 = norm(cleanLocalTitle(t1)), nt2 = norm(cleanLocalTitle(t2));
  if (!nt1 || !nt2 || nt1 !== nt2 && !similarEnough(nt1, nt2)) return -1;
  let titleScore = nt1 === nt2 ? 100 : 50;
  const na1 = norm(cleanLocalArtist(a1)), na2 = norm(cleanLocalArtist(a2));
  let artistScore = 0;
  if (na1 && na2 && na1 !== '未知歌手' && na2 !== '未知歌手') {
    if (artistEquivalent(na1, na2)) artistScore = 40;
    else if (na1.includes(na2) || na2.includes(na1)) artistScore = 20;
    else artistScore = -10;
  }
  return titleScore + artistScore;
}
async function lyricSearchItems(name) {
  // 网易云官方接口优先；主站 yinyueku 作为补充（其公共 API 经常关闭）
  const neteaseHits = await neteaseSearchItems(name);
  if (neteaseHits.length) return neteaseHits;
  try {
    const resp = await postYinyueku('types=search&search_meta=1&count=10&pages=1&name=' + enc(name));
    if (!resp) return [];
    const trimmed = resp.trim();
    const arr = trimmed.startsWith('[') ? JSON.parse(trimmed) : (JSON.parse(trimmed).items || []);
    return arr.map(o => ({
      id: str(o.id), source: str(o.source || 'netease'), sign: str(o.sign || ''),
      lyricId: str(o.lyric_id), name: str(o.name),
      artist: Array.isArray(o.artist) ? str(o.artist[0]) : str(o.artist)
    })).filter(h => h.lyricId);
  } catch (e) { return []; }
}
async function lyricFetch(hit) {
  if (hit.source === 'netease' && /^\d+$/.test(String(hit.lyricId))) {
    const pair = await neteaseLyricText(hit.lyricId);
    if (pair && pair[0]) return pair;
  }
  let body = 'types=lyric&id=' + enc(hit.lyricId) + '&source=' + enc(hit.source || 'netease') + '&song=' + enc(hit.id);
  if (hit.sign) body += '&sign=' + enc(hit.sign);
  const resp = await postYinyueku(body);
  if (!resp) return null;
  try {
    const o = JSON.parse(resp);
    return [str(o.lyric), str(o.tlyric)];
  } catch (e) { return null; }
}
/** 本地歌名/歌手可能的拆分与顺序（兼容 "歌名-歌手" 和标题歌手颠倒） */
function localMatchVariants(song) {
  const rawTitle = str(song.title).trim();
  const rawArtist = str(song.artist).trim();
  const hasArtist = rawArtist && rawArtist !== '未知歌手' && !/unknown/i.test(rawArtist);
  const cleanedTitle = cleanLocalTitle(rawTitle);
  const cleanedArtist = hasArtist ? cleanLocalArtist(rawArtist) : '';
  const variants = [];
  const add = (t, a) => {
    t = str(t).trim(); a = str(a).trim();
    if (t && !variants.some(v => v[0] === t && v[1] === a)) variants.push([t, a]);
  };
  add(cleanLocalTitle(rawTitle), hasArtist ? cleanLocalArtist(rawArtist) : '');
  const dash = rawTitle.match(/^(.+?)\s*[-—–]\s*(.+)$/);
  if (dash) {
    add(dash[1], dash[2]);
    add(dash[2], dash[1]);
  }
  if (hasArtist) {
    add(cleanedArtist, cleanedTitle); // 兼容文件名「歌手-歌名」颠倒
    add(cleanedArtist + ' ' + cleanedTitle, '');
  }
  return variants;
}
async function matchLyric(song) {
  const variants = localMatchVariants(song);
  if (!variants.length) return null;
  let best = null, bestScore = 39;
  for (const [title, artist] of variants.slice(0, 4)) {
    const q = artist ? title + ' ' + artist : title;
    let hits = [];
    try { hits = await lyricSearchItems(q); } catch (e) { continue; }
    for (const h of hits) {
      let sc = -1;
      for (const [vt, va] of variants) {
        const s = lyricScore(vt, va, h.name, h.artist);
        if (s > sc) sc = s;
      }
      if (sc >= 40 && sc > bestScore) { bestScore = sc; best = h; }
    }
    if (bestScore >= 140) break; // 歌名 + 歌手完全匹配，无需再试
  }
  let pair = best ? await lyricFetch(best) : null;
  // 网易云和主站都没有时，最后试歌曲海
  if (!pair || !pair[0]) {
    for (const [title, artist] of variants.slice(0, 2)) {
      const q = artist ? title + ' ' + artist : title;
      try {
        const list = await searchGequhaiSync(q);
        if (!list || !list.length) continue;
        const hit = pickBest(list, song);
        if (!hit) continue;
        const lines = await resolveGequhaiLyric(hit);
        if (lines && lines.length) return { lines, matchedTitle: hit.title || title, matchedArtist: hit.artist || artist };
      } catch (e) {}
    }
    return null;
  }
  const lines = lrcFromPair(pair);
  if (!lines) return null;
  return { lines, matchedTitle: best.name, matchedArtist: best.artist };
}
async function matchLyricByQuery(query) {
  const hits = await lyricSearchItems(query.trim());
  const q = norm(cleanLocalTitle(query));
  let best = null, bestScore = -1;
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const nt = norm(cleanLocalTitle(h.name));
    let sc = -1;
    if (nt && q) {
      if (nt === q) sc = 100;
      else if (q.includes(nt) || nt.includes(q)) sc = 60;
      else if (similarEnough(nt, q)) sc = 50;
    }
    sc -= i * 0.1; // 同分时保留搜索排序
    if (sc > bestScore && sc >= 40) { bestScore = sc; best = h; }
  }
  if (!best) best = hits[0]; // 用户手动输入，直接取最相关的结果
  if (!best) return null;
  const pair = await lyricFetch(best);
  const lines = lrcFromPair(pair);
  if (!lines) return null;
  return { lines, matchedTitle: best.name, matchedArtist: best.artist };
}

/** 本地歌曲封面匹配：按歌名/歌手在网易云搜索，取匹配度最高条目的专辑封面 */
async function matchCover(song) {
  if (!song) return null;
  const variants = localMatchVariants(song);
  if (!variants.length) return null;
  let best = null, bestScore = 39;
  for (const [title, artist] of variants.slice(0, 3)) {
    const q = artist ? title + ' ' + artist : title;
    let hits = [];
    try { hits = await neteaseSearchItems(q); } catch (e) { continue; }
    for (const h of hits) {
      if (!h.picUrl) continue;
      let sc = -1;
      for (const [vt, va] of variants) {
        const s = lyricScore(vt, va, h.name, h.artist);
        if (s > sc) sc = s;
      }
      if (sc >= 40 && sc > bestScore) { bestScore = sc; best = h; }
    }
    if (bestScore >= 140) break;
  }
  if (!best) return null;
  return { picUrl: best.picUrl, matchedTitle: best.name, matchedArtist: best.artist };
}

module.exports = {
  UA, request, requestText, headOk, contentLength,
  PROVIDER_MAIN, PROVIDER_GEQUHAI, PROVIDER_NETEASE,
  makeSong, makeLocalSong, cacheKey, cleanTitle, cleanLocalTitle, cleanLocalArtist, norm,
  parseLrc, mergeTranslation, isJunk, indexAt,
  sheets, loadSheet, search, searchStreaming, searchNetease,
  ROUTE_AUTO, ROUTE_OFFICIAL, ROUTE_LOSSLESS, ROUTE_MAIN, ROUTE_BACKUP, routeName, invalidateUrl,
  resolveUrl, warmUrl, resolveFullVersion, resolvePic, resolveLyric, lookupQuark,
  setSignSink, loadSigns, cachedSign, metingFullUrl,
  matchLyric, matchLyricByQuery, matchCover
};
