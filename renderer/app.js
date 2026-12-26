'use strict';
const D = window.desktop;
const $ = id => document.getElementById(id);
const audio = $('audio');

const THEME_NAMES = ['经典蓝', '奶油马卡龙', '薄荷奶绿', '香芋布丁', '蜜桃苏打', '汽水黑'];
const ORDER_NAMES = ['顺序播放', '列表循环', '单曲循环', '随机播放'];
const EQ_FREQS = [60, 170, 310, 600, 1000, 3000, 6000, 12000, 14000, 16000];
const EQ_PRESETS = {
  '关闭': [0,0,0,0,0,0,0,0,0,0],
  '流行': [-1,2,4,4,2,-1,-2,-1,1,2],
  '摇滚': [5,3,-2,-4,-2,2,5,6,6,5],
  '古典': [3,2,0,0,0,1,2,3,3,3],
  '电子': [4,3,0,-2,-2,1,3,4,4,3],
  '人声': [-2,-1,1,3,5,5,3,1,-1,-2]
};

const S = {
  cfg: {}, proxyPort: 0,
  playlist: [], index: -1, current: null,
  sourceUrl: '', cachePaths: new Set(),
  searchResults: [], listName: '本地音乐', sheets: [],
  lyricLines: [], lyricIndex: -1, lyricKey: '',
  lyricCache: new Map(), coverCache: new Map(),
  playing: false, resolving: 0,
  sleepEndAt: 0, sleepTimerId: 0,
  audioCtx: null, filters: [], comp: null, gain: null,
  toastTimer: 0, saveTimer: 0,
  view: 'now', navStack: ['now'], navPos: 0,
  ambientUrl: '', lastMuteVolume: 0.8, lyricScrollLockUntil: 0,
  qualityInfo: null, qualityLabel: '音质', pendingRoute: 0, lastRoute: '自动'
};

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
function fmt(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const sec = Math.floor(ms / 1000);
  return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
}
function sizeText(b) { return b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; }
function songKey(s) {
  const clean = v => String(v || '').replace(/[\\/:*?"<>|]/g, '_').trim();
  const base = clean(s.artist) + '|' + clean(s.title);
  return s.online ? 'net|' + base : base + '|' + Math.floor((s.duration || 0) / 1000);
}
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(S.toastTimer);
  S.toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}
function saveCfg(patch) {
  Object.assign(S.cfg, patch);
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(() => D.configSet(S.cfg), 120);
}
/** 持久化播放会话：列表、列表名、当前索引、播放进度 */
let sessionTimer = 0;
function saveSession(delay, posOverride) {
  clearTimeout(sessionTimer);
  const write = () => {
    const pos = posOverride != null ? posOverride : Math.floor(audio.currentTime || 0);
    S.cfg.session = {
      list: S.playlist.slice(0, 500),
      name: S.listName,
      index: S.index,
      pos: pos > 0 ? pos : 0,
      at: Date.now()
    };
    D.configSet(S.cfg);
  };
  if (delay) sessionTimer = setTimeout(write, delay); else write();
}
function setSeekPct(pct) {
  const line = $('seekBar').parentElement;
  if (line) line.style.setProperty('--seek-pct', Math.max(0, Math.min(100, pct)).toFixed(2) + '%');
}
function proxyUrl(kind, params) {
  const q = new URLSearchParams(params).toString();
  return `http://127.0.0.1:${S.proxyPort}/${kind}?${q}`;
}
function coverUrl(song) {
  if (!song) return '';
  if (song.picUrl && song.picUrl.startsWith('data:')) return song.picUrl;
  const raw = song.picUrl || '';
  if (raw.startsWith('embed://')) return proxyUrl('embed', { f: raw.slice(8) });
  if (raw.startsWith('http')) return S.coverCache.get(raw) || proxyUrl('image', { url: raw });
  return '';
}
/** 本地音乐真实封面：自动按歌名/歌手匹配并持久化，4 路并发，不阻塞界面 */
const coverPending = new Set();
const coverQueue = [];
let coverWorkers = 0;
let coverPersistTimer = 0;
const COVER_WORKERS = 4;
function scheduleCoverPersist() {
  clearTimeout(coverPersistTimer);
  coverPersistTimer = setTimeout(() => D.configSet(S.cfg), 600);
}
function attachLocalCover(song) {
  if (!song || song.online || song.picUrl) return;
  const key = songKey(song);
  const cached = S.cfg.localCovers && S.cfg.localCovers[key];
  if (cached) { song.picUrl = cached; return; }
  if (coverPending.has(key) || coverQueue.length > 120) return;
  coverPending.add(key);
  coverQueue.push(song);
  pumpCoverQueue();
}
function updateSongCoverUI(song, key) {
  const url = coverUrl(song);
  if (!url) return;
  document.querySelectorAll('#lvSongs .song-row').forEach(row => {
    if (row.dataset.key === key) {
      const img = row.querySelector('.row-cover');
      if (img && img.tagName === 'IMG') img.src = url;
    }
  });
  if (S.current && songKey(S.current) === key) loadCover(S.current);
}
async function pumpCoverQueue() {
  while (coverWorkers < COVER_WORKERS && coverQueue.length) {
    const song = coverQueue.shift();
    coverWorkers++;
    (async () => {
      const key = songKey(song);
      try {
        const r = await D.matchCover(song);
        if (r && r.value && r.value.picUrl) {
          const url = r.value.picUrl;
          song.picUrl = url;
          if (!S.cfg.localCovers) S.cfg.localCovers = {};
          S.cfg.localCovers[key] = url;
          scheduleCoverPersist();
          updateSongCoverUI(song, key);
        }
      } catch (e) {}
      finally {
        coverPending.delete(key);
        coverWorkers--;
        pumpCoverQueue();
      }
    })();
  }
}
/** 无封面歌曲的专属渐变封面：按歌名+歌手哈希出稳定配色，大封面/小封面/氛围色统一 */
const DEFAULT_COVER_CACHE = new Map();
function defaultCover(song, size) {
  if (!song) return '';
  const sz = size || 128;
  const key = songKey(song) + '@' + sz;
  if (DEFAULT_COVER_CACHE.has(key)) return DEFAULT_COVER_CACHE.get(key);
  if (DEFAULT_COVER_CACHE.size > 1500) DEFAULT_COVER_CACHE.clear();
  const text = (song.title || '♪') + '|' + (song.artist || '');
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  h = Math.abs(h);
  const hue = h % 360, hue2 = (hue + 26 + (h % 28)) % 360;
  const c = document.createElement('canvas');
  c.width = c.height = sz;
  const g = c.getContext('2d');
  const k = sz / 256;
  const grad = g.createLinearGradient(0, 0, sz, sz);
  grad.addColorStop(0, `hsl(${hue}, 54%, 36%)`);
  grad.addColorStop(.55, `hsl(${hue2}, 48%, 22%)`);
  grad.addColorStop(1, `hsl(${hue2}, 42%, 13%)`);
  g.fillStyle = grad; g.fillRect(0, 0, sz, sz);
  const glow = g.createRadialGradient(66 * k, 52 * k, 8 * k, 66 * k, 52 * k, 190 * k);
  glow.addColorStop(0, 'rgba(255,255,255,.20)');
  glow.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = glow; g.fillRect(0, 0, sz, sz);
  g.strokeStyle = 'rgba(255,255,255,.11)'; g.lineWidth = 1.5 * k;
  for (const r of [78, 96, 114]) { g.beginPath(); g.arc(128 * k, 128 * k, r * k, 0, Math.PI * 2); g.stroke(); }
  const chars = [...(song.title || '♪').trim()].slice(0, 2).join('') || '♪';
  g.font = `600 ${([...chars].length > 1 ? 66 : 98) * k}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.shadowColor = 'rgba(0,0,0,.25)'; g.shadowBlur = 16 * k;
  g.fillStyle = 'rgba(255,255,255,.92)';
  g.fillText(chars, 128 * k, 124 * k);
  g.shadowBlur = 0;
  g.fillStyle = 'rgba(255,255,255,.58)';
  g.font = `500 ${17 * k}px "Microsoft YaHei", sans-serif`;
  g.fillText((song.artist || '').slice(0, 10) || 'CLEANMUSIC', 128 * k, 224 * k);
  const url = c.toDataURL('image/jpeg', .82);
  DEFAULT_COVER_CACHE.set(key, url);
  return url;
}
function coverHtml(song, className) {
  const u = coverUrl(song) || defaultCover(song, 128);
  return u ? `<img class="${className}" src="${esc(u)}" alt="">`
           : `<div class="${className} placeholder">♪</div>`;
}
function setStatus(text) { $('lyricStatus').textContent = text || ''; }
function isFavorite(song) {
  const k = songKey(song);
  return (S.cfg.favorites || []).some(f => songKey(f) === k);
}
function cacheStatus(song) {
  if (!song.online) return false;
  return S.cachePaths.has(songKey(song)) || !!song.cachePath;
}

// ===== 视图导航 =====
function switchView(view, noHistory) {
  const valid = ['now', 'immerse', 'list', 'sheets', 'search', 'favorites', 'local', 'recent'];
  if (!valid.includes(view)) view = 'now';
  S.view = view;
  const page = ['favorites', 'local', 'recent'].includes(view) ? 'list' : view;
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + page));
  document.querySelectorAll('.nav-item[data-view]').forEach(n => n.classList.toggle('active', n.dataset.view === view));
  if (!noHistory && view !== 'immerse') {
    if (S.navStack[S.navPos] !== view) {
      S.navStack = S.navStack.slice(0, S.navPos + 1);
      S.navStack.push(view);
      S.navPos = S.navStack.length - 1;
    }
  }
  $('btnBack').style.opacity = S.navPos > 0 ? '1' : '.35';
  $('btnForward').style.opacity = S.navPos < S.navStack.length - 1 ? '1' : '.35';
  $('btnToggleLyric').classList.toggle('on', view === 'now' || view === 'immerse');
  const isLocal = view === 'local';
  $('btnManageDirs').classList.toggle('hidden', !isLocal);
  $('btnRescan').classList.toggle('hidden', !isLocal);
  if (isLocal) {
    const dirs = (S.cfg.musicDirs || []).length;
    $('listSub').textContent = '已扫描 ' + dirs + ' 个文件夹 · 点「扫描文件夹」可添加目录';
  } else {
    $('listSub').textContent = '点击歌曲立即播放';
  }
}
function switchTab(tab) { switchView(tab); }

// ===== 主题与动态封面氛围色 =====
function applyTheme() {
  const root = $('root');
  root.className = 'theme-' + (Number(S.cfg.themeId) || 0) + (S.cfg.night ? ' night' : '');
  $('btnNight').textContent = S.cfg.night ? '日间' : '夜间';
  const soda = Number(S.cfg.themeId) === 5;
  $('btnToggleVinyl').textContent = S.cfg.vinylOn ? '黑胶唱片（开）' : '黑胶唱片（关）';
  $('vinylWrap').classList.toggle('hidden', !S.cfg.vinylOn || soda);
  $('vinyl').classList.toggle('spinning', S.cfg.vinylOn && !soda && S.playing);
  $('coverFrame').classList.toggle('hidden', !!S.cfg.vinylOn && !soda);
}
/** 封面取色 → 9 级色阶（与汽水音乐 --color-base-1..9 同机制），全站随封面变色 */
function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return [r, g, b].map(v => Math.round((v + m) * 255));
}
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0, l = (mx + mn) / 2, s = 0;
  if (d) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (mx === r) h = 60 * (((g - b) / d) % 6);
    else if (mx === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
    if (h < 0) h += 360;
  }
  return [h, s, l];
}
const DEFAULT_BASE_COLORS = [
  '238,235,233','215,211,208','186,181,178','152,146,142','118,112,108',
  '87,81,78','68,61,58','49,44,42','43,38,36'
];
function applyCoverColors(url) {
  if (url === S.ambientUrl) return;
  S.ambientUrl = url || '';
  const bg = $('ambientBg');
  if (bg) {
    bg.style.backgroundImage = url ? `url("${String(url).replace(/"/g, '%22')}")` : '';
    bg.classList.toggle('has-cover', !!url);
  }
  const root = document.documentElement.style;
  if (!url) {
    DEFAULT_BASE_COLORS.forEach((v, i) => root.setProperty('--color-base-' + (i + 1), v));
    root.setProperty('--glow', 'rgba(220,215,210,.16)');
    return;
  }
  const img = new Image();
  S.ambientImg = img; // 持有引用，避免大 data URL 解码时被 GC 导致 onload 丢失
  img.onerror = () => { S.ambientImg = null; if (S.ambientUrl === url) applyCoverColors(''); };
  img.onload = () => {
    S.ambientImg = null;
    if (S.ambientUrl !== url) return;
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 32;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, 32, 32);
      const data = ctx.getImageData(0, 0, 32, 32).data;
      let r = 0, g = 0, b = 0, w = 0;
      for (let i = 0; i < data.length; i += 4) {
        const R = data[i], G = data[i+1], B = data[i+2];
        const mx = Math.max(R,G,B), mn = Math.min(R,G,B);
        if (mx < 22 || mn > 248) continue;
        const sat = mx ? (mx - mn) / mx : 0;
        const k = 0.25 + sat * 2.2;
        r += R * k; g += G * k; b += B * k; w += k;
      }
      let H = 28, S0 = 0.18;
      if (w) {
        const hsl = rgbToHsl(r / w, g / w, b / w);
        H = hsl[0];
        S0 = Math.max(0.18, Math.min(0.62, hsl[1] * 1.15));
      }
      const lights = [.94, .84, .74, .63, .52, .42, .32, .21, .12];
      const satScale = [.28, .42, .55, .68, .78, .88, .95, 1, 1];
      for (let i = 0; i < 9; i++) {
        const rgb = hslToRgb(H, Math.min(.85, S0 * satScale[i]), lights[i]);
        root.setProperty('--color-base-' + (i + 1), rgb.join(','));
      }
      const mid = hslToRgb(H, Math.min(.85, S0 * .85), .55);
      root.setProperty('--glow', `rgba(${mid.join(',')},.28)`);
    } catch (e) {
      DEFAULT_BASE_COLORS.forEach((v, i) => root.setProperty('--color-base-' + (i + 1), v));
    }
  };
  img.src = url;
}

// ===== Web Audio 音效 =====
function initAudioGraph() {
  if (S.audioCtx) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    S.audioCtx = new AC();
    const source = S.audioCtx.createMediaElementSource(audio);
    S.filters = EQ_FREQS.map((freq, i) => {
      const f = S.audioCtx.createBiquadFilter();
      f.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
      f.frequency.value = freq;
      f.Q.value = 1.0;
      f.gain.value = 0;
      return f;
    });
    S.comp = S.audioCtx.createDynamicsCompressor();
    S.comp.threshold.value = -18;
    S.comp.knee.value = 18;
    S.comp.ratio.value = 3;
    S.gain = S.audioCtx.createGain();
    let node = source;
    for (const f of S.filters) { node.connect(f); node = f; }
    node.connect(S.comp);
    S.comp.connect(S.gain);
    S.gain.connect(S.audioCtx.destination);
    applyEq();
  } catch (e) { console.warn('AudioGraph', e); }
}
function applyEq() {
  if (!S.audioCtx) return;
  const bands = S.cfg.eqBands || EQ_PRESETS['关闭'];
  const on = S.cfg.eqOn !== false;
  S.filters.forEach((f, i) => {
    const target = on ? (bands[i] || 0) : 0;
    f.gain.setTargetAtTime(target, S.audioCtx.currentTime, 0.03);
  });
  S.comp.threshold.value = S.cfg.loudOn ? -24 : -18;
  S.comp.ratio.value = S.cfg.loudOn ? 4 : 1;
  S.gain.gain.value = S.cfg.loudOn ? (1 + (S.cfg.loudGain || 0) / 4000) : 1;
}

// ===== 列表渲染（窗口化：只渲染可视区 ± 缓冲行，900+ 首也不卡） =====
const ROW_H = 56;
let songsScrollRaf = 0;
function songRowHtml(s, i) {
  const cur = S.index === i;
  const dur = s.duration ? fmt(s.duration) : (s.online ? '在线' : '');
  attachLocalCover(s);
  const tags = [];
  if (isFavorite(s)) tags.push('<span class="tag fav">♥</span>');
  if (cacheStatus(s)) tags.push('<span class="tag dl">✓</span>');
  if (s.qualityTag && cur) tags.push('<span class="tag">' + esc(s.qualityTag) + '</span>');
  return `<div class="song-row ${cur ? 'playing' : ''}" data-i="${i}" data-key="${esc(songKey(s))}">
    <span class="row-idx">${cur ? '▶' : i + 1}</span>
    ${coverHtml(s, 'row-cover')}
    <div class="row-main">
      <div class="row-title">${esc(s.title)}</div>
      <div class="row-sub">${esc(s.artist)}${s.album && s.album !== '未知专辑' ? ' · ' + esc(s.album) : ''}</div>
    </div>
    <div class="row-tags">${tags.join('')}</div>
    <span class="row-dur">${esc(dur)}</span>
    <button class="row-menu" data-menu="${i}" title="更多操作">⋮</button>
  </div>`;
}
function renderSongs() {
  const box = $('lvSongs');
  const list = S.playlist;
  $('queueSub').textContent = list.length + ' 首歌曲';
  if ($('queuePanel').classList.contains('open')) renderQueue();
  if (!list.length) {
    box.innerHTML = '<div class="loading">还没有歌曲，点左侧「本地音乐」扫描，或点「在线歌单广场」加载歌单</div>';
    return;
  }
  const vh = box.clientHeight || 520;
  const start = Math.max(0, Math.floor(box.scrollTop / ROW_H) - 6);
  const count = Math.ceil(vh / ROW_H) + 14;
  const end = Math.min(list.length, start + count);
  let html = '';
  if (start > 0) html += `<div class="list-spacer" style="height:${start * ROW_H}px"></div>`;
  for (let i = start; i < end; i++) html += songRowHtml(list[i], i);
  if (end < list.length) html += `<div class="list-spacer" style="height:${(list.length - end) * ROW_H}px"></div>`;
  box.innerHTML = html;
}
function renderQueue() {
  const box = $('queueList');
  if (!box) return;
  $('queueSub').textContent = S.playlist.length + ' 首歌曲';
  if (!box.closest('.queue-panel').classList.contains('open')) return;
  if (!S.playlist.length) { box.innerHTML = '<div class="loading">播放队列为空</div>'; return; }
  const list = S.playlist.slice(0, 200);
  box.innerHTML = list.map((s, i) => {
    const cur = S.index === i;
    return `<div class="song-row ${cur ? 'playing' : ''}" data-i="${i}">
      <span class="row-idx">${cur ? '▶' : i + 1}</span>
      ${coverHtml(s, 'row-cover')}
      <div class="row-main"><div class="row-title">${esc(s.title)}</div><div class="row-sub">${esc(s.artist)}</div></div>
      <span class="row-dur">${s.duration ? fmt(s.duration) : ''}</span>
    </div>`;
  }).join('') + (S.playlist.length > list.length
    ? '<div class="loading">仅显示前 200 首，完整列表见「本地音乐」</div>' : '');
  box.querySelectorAll('.song-row').forEach(row =>
    row.addEventListener('click', () => playAt(Number(row.dataset.i))));
}
function sourceTagOf(s) {
  if (!s) return '';
  if (!s.online) return '[本地]';
  if (s.provider === 2) return '[网易云]';
  if (s.provider === 1) return '[歌曲海]';
  return '[主站]';
}
function renderSearchResults() {
  const box = $('lvSearch');
  if (!S.searchResults.length) { box.innerHTML = '<div class="loading">输入歌名或歌手后点搜索，结果会分批显示</div>'; return; }
  box.innerHTML = S.searchResults.map((s, i) => `
    <div class="song-row" data-i="${i}">
      <span class="row-idx">${i + 1}</span>
      ${coverHtml(s, 'row-cover')}
      <div class="row-main">
        <div class="row-title">${esc(s.title)} <span style="font-size:11px;color:var(--accent);font-weight:400">${sourceTagOf(s)}</span></div>
        <div class="row-sub">${esc(s.artist)} · ${esc(s.album || '')}</div>
      </div>
      <span class="row-dur">${s.duration ? fmt(s.duration) : ''}</span>
    </div>`).join('');
  box.querySelectorAll('.song-row').forEach(row => {
    row.addEventListener('click', () => {
      const i = Number(row.dataset.i);
      S.playlist = S.searchResults.slice();
      S.index = -1;
      S.listName = '搜索结果';
      $('tvListName').textContent = '当前歌单 ▸ 搜索结果 (' + S.playlist.length + ')';
      renderSongs();
      switchView('now');
      playAt(i);
    });
  });
}
function renderSideSheets() {
  const box = $('sideSheets');
  const top = (S.sheets || []).filter(p => p.category === '推荐歌单' || p.category === '排行榜' || p.category === '精选' || p.category === '华语').slice(0, 6);
  const list = top.length ? top : (S.sheets || []).slice(0, 6);
  box.innerHTML = list.map(p =>
    `<button class="nav-item" data-sheet="${esc(p.id)}"><svg viewBox="0 0 24 24"><path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4z"/></svg><span>${esc(p.name)}</span></button>`
  ).join('');
  box.querySelectorAll('[data-sheet]').forEach(b =>
    b.addEventListener('click', () => loadSheetById(list.find(x => x.id === b.dataset.sheet))));
}
function renderSheets(sheets) {
  S.sheets = sheets || [];
  const box = $('lvSheets');
  let html = '', lastCat = '';
  for (const p of S.sheets) {
    if (p.category !== lastCat) { lastCat = p.category; html += `<div class="sheet-group">${esc(lastCat)}</div>`; }
    html += `<div class="sheet-row" data-id="${esc(p.id)}"><span class="sheet-name">${esc(p.name)}</span><span class="sheet-count">${p.count ? p.count + ' 首' : ''}</span></div>`;
  }
  box.innerHTML = html;
  box.querySelectorAll('.sheet-row').forEach(row => {
    row.addEventListener('click', () => loadSheetById(S.sheets.find(x => x.id === row.dataset.id)));
  });
  renderSideSheets();
}
async function loadSheetById(p) {
  if (!p) return;
  setStatus('正在加载「' + p.name + '」…');
  const res = await D.loadSheet(p);
  if (!res || res.error || !res.length) { setStatus((res && res.error) || '歌单为空'); toast((res && res.error) || '歌单为空'); return; }
  p.count = res.length;
  renderSheets(S.sheets);
  S.playlist = res;
  S.index = -1;
  S.listName = p.name;
  $('tvListName').textContent = '当前歌单 ▸ ' + p.name + ' (' + res.length + ')';
  renderSongs();
  switchView('list');
  setStatus('已加载 ' + res.length + ' 首，点「播放全部」开始');
  toast('已加载 ' + res.length + ' 首');
}
function renderHistory() {
  const list = S.cfg.searchHistory || [];
  $('historyRow').innerHTML = list.map(q => `<button class="history-chip" data-q="${esc(q)}">${esc(q)}</button>`).join('');
  $('historyRow').querySelectorAll('.history-chip').forEach(b =>
    b.addEventListener('click', () => { $('etSearch').value = b.dataset.q; doSearch(); }));
}
function addHistory(q) {
  q = String(q || '').trim();
  if (!q) return;
  const list = (S.cfg.searchHistory || []).filter(x => x !== q);
  list.unshift(q);
  saveCfg({ searchHistory: list.slice(0, 12) });
  renderHistory();
}
function addRecent(song) {
  if (!song) return;
  const list = (S.cfg.recent || []).filter(s => songKey(s) !== songKey(song));
  list.unshift(song);
  saveCfg({ recent: list.slice(0, 60) });
}

// ===== 播放核心 =====
/** 启动时恢复上次播放的列表、列表名、当前歌曲与进度 */
function restoreSession(ses) {
  if (!ses || !Array.isArray(ses.list) || !ses.list.length) return false;
  let list = ses.list.filter(s => s && (s.title || s.path));
  if (!list.length) return false;
  let name = ses.name || '播放列表';
  let idx = Math.max(0, Number(ses.index) || 0);
  const wanted = list[idx] || null;
  // 本地音乐按最新扫描结果同步（文件增删/路径变化时按歌名歌手重新定位）
  if (name === '本地音乐' && S.localSongs && S.localSongs.length) {
    list = S.localSongs;
    if (wanted) {
      const key = songKey(wanted);
      const found = list.findIndex(s => (wanted.path && s.path === wanted.path) || songKey(s) === key);
      if (found >= 0) idx = found;
    }
  }
  if (idx >= list.length) idx = 0;
  S.playlist = list;
  S.index = idx;
  S.listName = name;
  $('tvListName').textContent = '当前歌单 ▸ ' + S.listName + ' (' + S.playlist.length + ')';
  renderSongs();
  playAt(idx, Number(ses.pos) || 0);
  return true;
}
function setPlaylist(list, name, startIndex) {
  S.playlist = list || [];
  S.index = -1;
  S.listName = name || '播放列表';
  $('tvListName').textContent = '当前歌单 ▸ ' + S.listName + ' (' + S.playlist.length + ')';
  renderSongs();
  if (startIndex != null && startIndex >= 0) playAt(startIndex);
  else saveSession(0, 0);
}
function playAt(i, resumePos) {
  if (i < 0 || i >= S.playlist.length) return;
  initAudioGraph();
  if (S.audioCtx && S.audioCtx.state === 'suspended') S.audioCtx.resume();
  S.index = i;
  const song = S.playlist[i];
  S.current = song;
  saveSession(0, 0);
  S.resolving++;
  const token = S.resolving;
  S.sourceUrl = '';
  setSeekPct(0);
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  S.playing = false;
  updatePlayButton();
  renderSongs();
  updateNowUI(song);
  updateQualityUI(localQualityInfo(song), song);
  loadCover(song);
  loadLyrics(song, token);
  addRecent(song);
  if (song.online) setStatus('正在解析播放地址…');

  (async () => {
    try {
      if (!song.online) {
        S.sourceUrl = proxyUrl('file', { path: song.path });
        audio.src = S.sourceUrl;
      } else {
        const route = S.pendingRoute || D.ROUTE_AUTO;
        S.pendingRoute = D.ROUTE_AUTO;
        const cached = route === D.ROUTE_AUTO ? await D.cachePath(song) : null;
        if (cached) { S.cachePaths.add(songKey(song)); song.cachePath = cached; S.lastRoute = '本机缓存'; setStatus('本机缓存播放'); }
        let url, rawUrl = '';
        if (cached) url = proxyUrl('file', { path: cached });
        else {
          const r = await D.resolveUrl(song, false, route);
          if (token !== S.resolving) return;
          if (!r || r.error || !r.value) {
            const b = await D.resolveUrl(song, true);
            if (token !== S.resolving) return;
            if (!b || b.error || !b.value) throw new Error((b && b.error) || (r && r.error) || '播放地址失效');
            rawUrl = b.value;
            url = proxyUrl('stream', { url: rawUrl });
            setStatus('已切换备用音源');
          } else {
            rawUrl = r.value;
            url = proxyUrl('stream', { url: rawUrl });
          }
        }
        if (token !== S.resolving) return;
        S.lastRoute = D.routeName(route);
        S.sourceUrl = url;
        audio.src = url;
        D.probeAudio(rawUrl || url).then(info => {
          if (token === S.resolving && info) updateQualityUI(info, song);
        }).catch(() => {});
      }
      if (resumePos > 0) {
        const seekBack = () => {
          if (Number.isFinite(audio.duration) && resumePos < audio.duration - 1) {
            try { audio.currentTime = resumePos; } catch (e) {}
          }
          audio.removeEventListener('loadedmetadata', seekBack);
        };
        audio.addEventListener('loadedmetadata', seekBack);
        setTimeout(() => { if (audio.readyState >= 1) seekBack(); }, 800);
      }
      audio.load();
      await audio.play();
      S.playing = true;
      updatePlayButton();
      $('vinyl').classList.toggle('spinning', S.cfg.vinylOn);
      // 起播 3 秒后预热下一首直链（写入主进程直链缓存），下一首/自动切歌秒开
      scheduleWarmNext(song);
      // 已收藏但尚未缓存的在线歌：播放后自动后台缓存，下次点开直接本机秒开
      if (song.online && isFavorite(song) && !cacheStatus(song) && !S.cachePaths.has(songKey(song))) {
        setTimeout(() => downloadSong(song, true), 1500);
      }
    } catch (err) {
      if (token !== S.resolving) return;
      S.playing = false;
      updatePlayButton();
      setStatus('播放失败：' + (err.message || err));
      toast('播放失败：' + (err.message || err));
    }
  })();
}
/** 起播后预热下一首直链（不抢起播带宽：3 秒后触发，只填主进程 URL_CACHE） */
let warmTimer = 0;
function scheduleWarmNext(song) {
  clearTimeout(warmTimer);
  warmTimer = setTimeout(() => {
    if (S.current !== song || !S.playlist.length) return;
    const order = Number(S.cfg.order) || 0;
    if (order === 2) return; // 单曲循环不需要下一首
    const n = S.playlist.length;
    if (n < 2) return;
    const i = order === 3 ? Math.floor(Math.random() * n) : (S.index + 1) % n;
    const next = S.playlist[i === S.index ? (i + 1) % n : i];
    if (next && next.online && D.warmUrl) D.warmUrl(next).catch(() => {});
  }, 3000);
}
/** 标称时长（毫秒）：兼容历史按秒存储的在线歌（如 240 → 240000） */
function nominalDurationMs(song) {
  if (!song) return 0;
  let d = Number(song.duration) || 0;
  if (song.online && d > 0 && d < 3600) d *= 1000;
  return d;
}
/** 试听片段兜底：列表标称几分钟、实际只给 30 秒片段的，用播放器实测时长拦下并自动换完整源（每首一次） */
const previewGuard = new Set();
function checkPreviewDuration() {
  const song = S.current;
  if (!song || !song.online || !S.sourceUrl) return;
  if (S.lastRoute === '本机缓存' || S.sourceUrl.includes('/file?')) return;
  if (previewGuard.has(songKey(song))) return;
  const nominal = nominalDurationMs(song);
  const actual = Number.isFinite(audio.duration) ? audio.duration * 1000 : 0;
  if (nominal < 60000 || !actual || actual >= nominal * 0.6) return;
  previewGuard.add(songKey(song));
  const token = S.resolving;
  setStatus('检测到试听片段，正在切换完整音源…');
  D.resolveFullVersion(song).then(r => {
    if (token !== S.resolving || S.current !== song) return;
    if (!r || r.error || !r.value) { setStatus('该歌曲目前只有试听，暂无完整版音源'); return; }
    S.sourceUrl = proxyUrl('stream', { url: r.value });
    S.lastRoute = '完整音源';
    audio.src = S.sourceUrl;
    audio.load();
    audio.play().catch(() => {});
  }).catch(() => {});
}
function updateNowUI(song) {
  const title = song ? song.title : '未选择歌曲';
  const artist = song ? song.artist : '选一首歌开始播放';
  $('tvTitle').textContent = title;
  $('tvArtist').textContent = artist;
  $('miniTitle').textContent = title;
  $('miniArtist').textContent = song ? artist : '点此看歌词';
  $('immerseTitle').textContent = title;
  $('immerseArtist').textContent = artist;
  const fav = song && isFavorite(song);
  $('btnFavorite').classList.toggle('active', !!fav);
  $('btnFavBar').classList.toggle('active', !!fav);
  $('btnDownload').textContent = song && song.online ? (cacheStatus(song) ? '✓ 已缓存' : '缓存全片') : '本地歌曲';
  $('btnCacheBar').classList.toggle('active', !!(song && song.online && cacheStatus(song)));
  $('btnQuark').style.opacity = song && song.online ? '1' : '.4';
}
const PLAY_SVG = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
const PAUSE_SVG = '<svg viewBox="0 0 24 24"><path d="M6 19h4V5H6zm8-14v14h4V5z"/></svg>';
function updatePlayButton() {
  $('btnPlay').innerHTML = S.playing ? PAUSE_SVG : PLAY_SVG;
  $('vinyl').classList.toggle('spinning', S.cfg.vinylOn && S.playing);
}
function togglePlay() {
  if (!S.current) {
    if (S.playlist.length) playAt(0);
    return;
  }
  initAudioGraph();
  if (S.audioCtx && S.audioCtx.state === 'suspended') S.audioCtx.resume();
  if (audio.paused) audio.play().then(() => { S.playing = true; updatePlayButton(); })
    .catch(e => toast('播放失败：' + e.message));
  else { audio.pause(); S.playing = false; updatePlayButton(); }
}
function nextSong(auto) {
  const n = S.playlist.length;
  if (!n) return;
  const order = Number(S.cfg.order) || 0;
  if (auto && order === 2) { audio.currentTime = 0; audio.play(); return; }
  let i;
  if (order === 3 && n > 1) {
    do { i = Math.floor(Math.random() * n); } while (i === S.index);
  } else {
    i = S.index + 1;
    if (i >= n) {
      if (auto && order === 0) { S.playing = false; updatePlayButton(); return; }
      i = 0;
    }
  }
  playAt(i);
}
function prevSong() {
  if (!S.playlist.length) return;
  const i = S.index <= 0 ? S.playlist.length - 1 : S.index - 1;
  playAt(i);
}

// ===== 封面与歌词 =====
async function loadCover(song) {
  if (!song) return;
  let u = coverUrl(song);
  if (!u) {
    if (song.online) {
      const r = await D.resolvePic(song);
      if (r && r.value) { song.picUrl = r.value; u = coverUrl(song); }
    } else {
      const cached = S.cfg.localCovers && S.cfg.localCovers[songKey(song)];
      if (cached) { song.picUrl = cached; u = coverUrl(song); }
      else attachLocalCover(song);
    }
  }
  u = u || defaultCover(song, 256);
  if (u) {
    $('bigCover').src = u; $('coverFrame').classList.add('has-img');
    $('immerseCover').src = u; $('vinylCover').src = u; $('miniCover').src = u;
    applyCoverColors(u);
  } else {
    $('bigCover').removeAttribute('src'); $('coverFrame').classList.remove('has-img');
    $('immerseCover').removeAttribute('src'); $('vinylCover').removeAttribute('src'); $('miniCover').removeAttribute('src');
    applyCoverColors('');
  }
}
async function loadLyrics(song, token) {
  S.lyricLines = [];
  S.lyricIndex = -1;
  S.lyricCache.clear();
  const key = songKey(song);
  S.lyricKey = key;
  $('lyricView').innerHTML = '<div class="lyric-empty">正在匹配歌词…</div>';
  $('immerseLyricView').innerHTML = '<div class="lyric-empty">正在匹配歌词…</div>';
  setStatus('');
  try {
    let lines = [];
    let status = '';
    if (song.online) {
      const r = await D.resolveLyric(song);
      if (token !== S.resolving) return;
      lines = (r && r.lines) || [];
      if (r && r.error) status = r.error;
    } else {
      const local = D.matchLyric ? await D.matchLyric(song) : null;
      if (token !== S.resolving) return;
      if (local && local.value) {
        lines = local.value.lines || [];
        status = '歌词匹配：' + local.value.matchedTitle + ' - ' + local.value.matchedArtist;
      }
    }
    if (token !== S.resolving || S.lyricKey !== key) return;
    S.lyricLines = lines;
    S.lyricCache.clear();
    if (!lines.length) {
      $('lyricView').innerHTML = '<div class="lyric-empty">暂无歌词<br>可点「手动匹配」指定</div>';
      $('immerseLyricView').innerHTML = '<div class="lyric-empty">暂无歌词</div>';
      setStatus(status || '暂无歌词');
    } else {
      renderLyricFrame(0, true);
      setStatus(status || (lines.length + ' 行歌词'));
    }
  } catch (e) {
    if (token !== S.resolving) return;
    $('lyricView').innerHTML = '<div class="lyric-empty">暂无歌词</div>';
    $('immerseLyricView').innerHTML = '<div class="lyric-empty">暂无歌词</div>';
  }
}
function renderLyricFrame(curMs, force) {
  const lines = S.lyricLines;
  if (!lines.length) return;
  const offset = Number(S.cfg.lyricOffsetMs) || 0;
  const idx = window.__lrcIndexAt ? window.__lrcIndexAt(lines, curMs - offset) : lrcIndexAt(lines, curMs - offset);
  if (idx < 0) {
    if (force) {
      const html = `<div class="lyric-line current" data-time="${lines[0].timeMs}"><span class="text">${esc(lines[0].text)}</span></div>` +
        lines.slice(1, 12).map(l => `<div class="lyric-line" data-time="${l.timeMs}"><span class="text">${esc(l.text)}</span></div>`).join('');
      $('lyricView').innerHTML = html;
      $('immerseLyricView').innerHTML = html;
    }
    return;
  }
  if (!force && idx === S.lyricIndex) {
    const line = lines[idx];
    const next = lines[idx + 1];
    const span = Math.max(400, (next ? next.timeMs : line.timeMs + 4000) - line.timeMs);
    const ratio = Math.max(0, Math.min(1, (curMs - offset - line.timeMs) / span));
    const chars = Array.from(line.text);
    const lit = Math.ceil(chars.length * ratio);
    const inner = esc(chars.slice(0, lit).join('')) + '<span>' + esc(chars.slice(lit).join('')) + '</span>';
    ['lyricView', 'immerseLyricView'].forEach(id => {
      const el = $(id).querySelector('.lyric-line.current .text');
      if (el) el.innerHTML = inner;
    });
    return;
  }
  S.lyricIndex = idx;
  const start = Math.max(0, idx - 3), end = Math.min(lines.length, idx + 12);
  let html = '';
  for (let i = start; i < end; i++) {
    const l = lines[i];
    const cls = i === idx ? 'current' : (i === idx - 1 || i === idx + 1 ? 'near' : '');
    html += `<div class="lyric-line ${cls}" data-i="${i}" data-time="${l.timeMs}"><span class="text">${esc(l.text)}</span>${l.translation ? `<span class="trans">${esc(l.translation)}</span>` : ''}</div>`;
  }
  $('lyricView').innerHTML = html;
  $('immerseLyricView').innerHTML = html;
  if (Date.now() >= S.lyricScrollLockUntil) {
    const curEl = $('lyricView').querySelector('.lyric-line.current');
    if (curEl) curEl.scrollIntoView({ block: 'center', behavior: force ? 'instant' : 'smooth' });
    const curEl2 = $('immerseLyricView').querySelector('.lyric-line.current');
    if (curEl2) curEl2.scrollIntoView({ block: 'center', behavior: 'instant' });
  }
}
function lrcIndexAt(lines, curMs) {
  let lo = 0, hi = lines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].timeMs <= curMs) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}
window.__lrcIndexAt = lrcIndexAt;

// ===== 弹窗通用 =====
function openModal(title, html) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = html;
  $('modal').classList.remove('hidden');
}
function closeModal() { $('modal').classList.add('hidden'); }
function showMenu(title, items) {
  openModal(title, items.map((it, i) =>
    `<button class="menu-item ${it.selected ? 'sel' : ''}" data-i="${i}">${esc(it.label)}</button>`).join(''));
  $('modalBody').querySelectorAll('.menu-item').forEach(b =>
    b.addEventListener('click', () => { closeModal(); items[Number(b.dataset.i)].run(); }));
}

// ===== 收藏 / 下载 / 夸克 =====
function toggleFavorite(song) {
  song = song || S.current;
  if (!song) { toast('还没有正在播放的歌曲'); return; }
  const key = songKey(song);
  const list = (S.cfg.favorites || []).slice();
  const at = list.findIndex(f => songKey(f) === key);
  if (at >= 0) { list.splice(at, 1); toast('已从我喜欢的音乐移除'); }
  else {
    list.unshift(song);
    toast('已加入我喜欢的音乐 ♥');
    if (song.online && !cacheStatus(song)) downloadSong(song, true);
  }
  saveCfg({ favorites: list });
  updateNowUI(S.current);
  renderSongs();
}
async function downloadSong(song, silent) {
  song = song || S.current;
  if (!song || !song.online) { if (!silent) toast('本地歌曲无需缓存'); return; }
  const key = songKey(song);
  if (S.cachePaths.has(key) && silent) return;
  if (!silent) toast('正在缓存全片…');
  setStatus('正在缓存「' + song.title + '」…');
  const r = await D.cacheDownload(song);
  if (!r || r.error) { setStatus('缓存失败：' + ((r && r.error) || '未知错误')); toast('缓存失败：' + ((r && r.error) || '未知错误')); return; }
  S.cachePaths.add(key);
  song.cachePath = r.path;
  updateNowUI(S.current);
  renderSongs();
  setStatus('已缓存到本机');
  if (!silent) toast('缓存完成 ✓');
}
function openFavorites() {
  const favs = S.cfg.favorites || [];
  if (!favs.length) { toast('还没有喜爱的歌，听歌时点爱心 ♡ 添加'); return; }
  setPlaylist(favs.slice(), '我喜欢的音乐');
  switchView('favorites');
}
function openRecent() {
  const list = S.cfg.recent || [];
  if (!list.length) { toast('还没有播放记录'); return; }
  setPlaylist(list.slice(), '历史播放');
  switchView('recent');
}
function openLocalMusic(forceScan) {
  switchView('local');
  if (forceScan || !S.localSongs || !S.localSongs.length) scanLocal(forceScan);
  else setPlaylist(S.localSongs.slice(), '本地音乐');
}
async function scanLocal(notify) {
  const box = $('lvSongs');
  box.innerHTML = '<div class="loading">正在扫描本地音乐…</div>';
  setStatus('正在扫描本地音乐…');
  await new Promise(r => setTimeout(r, 40));
  try {
    const dirs = S.cfg.musicDirs || undefined;
    const list = await D.scanLocal(dirs);
    const dirCount = (S.cfg.musicDirs || []).length;
    if (S.view === 'local') $('listSub').textContent = '已扫描 ' + dirCount + ' 个文件夹 · 点「扫描文件夹」可添加目录';
    if (!list || !list.length) {
      S.playlist = [];
      renderSongs();
      setStatus('没找到本地音乐，可点「📂 扫描文件夹」添加目录');
      toast('没找到本地音乐，可点「📂 扫描文件夹」添加目录');
      return;
    }
    S.localSongs = list;
    setPlaylist(list, '本地音乐');
    setStatus('已载入 ' + list.length + ' 首本地音乐');
    if (notify) toast('已载入 ' + list.length + ' 首本地音乐');
  } catch (e) {
    renderSongs();
    setStatus('扫描失败：' + e.message);
  }
}
function dirKey(d) { return String(d || '').toLowerCase().replace(/\\/g, '/').replace(/\/+$/, ''); }
async function chooseDirs() {
  const picked = await D.pickDirs();
  if (!picked || !picked.length) return;
  // 追加模式：保留已有目录（含默认 C 盘目录），避免选了 D 盘后把原来的歌丢掉
  const base = Array.isArray(S.cfg.musicDirs) && S.cfg.musicDirs.length
    ? S.cfg.musicDirs.slice() : (await D.defaultDirs());
  const seen = new Set(base.map(dirKey));
  let added = 0;
  for (const p of picked) {
    const k = dirKey(p);
    if (!seen.has(k)) { seen.add(k); base.push(p); added++; }
  }
  saveCfg({ musicDirs: base });
  toast(added ? ('已添加 ' + added + ' 个文件夹，正在扫描…') : '这些文件夹已在扫描列表中');
  await scanLocal(true);
}
async function manageDirs() {
  const dirs = Array.isArray(S.cfg.musicDirs) && S.cfg.musicDirs.length
    ? S.cfg.musicDirs.slice() : (await D.defaultDirs());
  const render = () => {
    const html = '<p style="color:var(--sub);font-size:12px;margin:0 0 10px">已添加 ' + dirs.length +
      ' 个扫描文件夹，点 ✕ 移除（不会删除磁盘上的文件）</p>' +
      dirs.map((d, i) => '<div class="dir-row"><span>' + esc(d) + '</span><button class="dir-remove" data-i="' + i + '">✕</button></div>').join('') +
      '<div class="modal-row" style="margin-top:16px"><button class="menu-item dir-add" style="flex:1;text-align:center">＋ 添加文件夹</button>' +
      '<button class="menu-item dir-reset" style="flex:1;text-align:center">恢复默认目录</button></div>' +
      '<button class="menu-item dir-save" style="text-align:center;margin-top:8px;color:var(--accent);font-weight:700">保存并重新扫描</button>';
    openModal('管理本地音乐扫描文件夹', html);
    const body = $('modalBody');
    body.querySelectorAll('.dir-remove').forEach(b => b.addEventListener('click', () => {
      dirs.splice(Number(b.dataset.i), 1); render();
    }));
    body.querySelector('.dir-add').addEventListener('click', async () => { closeModal(); await chooseDirs(); });
    body.querySelector('.dir-reset').addEventListener('click', async () => {
      closeModal();
      saveCfg({ musicDirs: await D.defaultDirs() });
      toast('已恢复默认目录，正在扫描…');
      await scanLocal(true);
    });
    body.querySelector('.dir-save').addEventListener('click', async () => {
      closeModal();
      saveCfg({ musicDirs: dirs });
      toast('已更新扫描文件夹，正在扫描…');
      await scanLocal(true);
    });
  };
  render();
}
async function openFiles() {
  const files = await D.pickFiles();
  if (!files || !files.length) return;
  const list = files.map((p, i) => {
    const name = p.split(/[\\/]/).pop();
    const base = name.replace(/\.[^.]+$/, '');
    const parts = base.split(/\s+-\s+/);
    return {
      online: false, id: 0, songId: '', title: parts.length > 1 ? parts.slice(1).join(' - ') : base,
      artist: parts.length > 1 ? parts[0] : '未知歌手', album: '未知专辑', duration: 0,
      path: p, albumId: 0, source: '', sign: '', urlId: '', picId: '', lyricId: '', quarkRef: '',
      provider: 0, streamUrl: '', picUrl: '', cachePath: '', qualityTag: ''
    };
  });
  S.playlist = list.concat(S.playlist);
  S.index = -1;
  S.listName = '打开的文件';
  $('tvListName').textContent = '当前歌单 ▸ 打开的文件 (' + S.playlist.length + ')';
  renderSongs();
  switchView('list');
  playAt(0);
}

// ===== 统一搜索：本地即时 + 网易云与在线流式追加，全程有提示 =====
function searchDedupKey(s) {
  return str(s.title).toLowerCase().replace(/\s/g, '') + '|' + str(s.artist).toLowerCase().replace(/\s/g, '');
}
function mergeUniqueSongs(dst, src) {
  if (!Array.isArray(src) || !src.length) return 0;
  const seen = new Set(dst.map(searchDedupKey));
  let added = 0;
  for (const s of src) {
    const k = searchDedupKey(s);
    if (seen.add(k)) { dst.push(s); added++; }
  }
  return added;
}
function searchHint(text) {
  const el = $('searchHint');
  if (el) el.textContent = text;
  setStatus(text);
}
async function doSearch() {
  const q = $('etSearch').value.trim();
  if (!q) { toast('请输入关键词'); return; }
  addHistory(q);
  S.searchResults = [];
  const box = $('lvSearch');
  box.innerHTML = '<div class="loading">正在搜索「' + esc(q) + '」…</div>';
  switchView('search');
  const hint = '正在搜索「' + q + '」…';
  searchHint(hint);

  // 1) 本地：毫秒级先出结果
  const kw = q.toLowerCase();
  const local = S.playlist.filter(s => !s.online
    && (str(s.title).toLowerCase().includes(kw) || str(s.artist).toLowerCase().includes(kw)));
  mergeUniqueSongs(S.searchResults, local);
  const counts = { local: local.length, netease: 0, online: 0 };
  renderSearchResults();
  searchHint('本地 ' + counts.local + ' 首 · 正在搜索网易云与在线，结果陆续显示…');

  let pending = 2;
  const finish = () => {
    if (--pending > 0) return;
    const total = S.searchResults.length;
    const msg = total > 0
      ? '共找到 ' + total + ' 首（去重后；本地 ' + counts.local + ' · 网易云 ' + counts.netease + ' · 在线源 ' + counts.online + ' 首）'
      : '没有找到相关歌曲，换个关键词试试';
    searchHint(msg);
  };

  // 2) 网易云官方搜索（无损优先，通常 0.2~1s）
  D.searchNetease(q).then(list => {
    counts.netease = mergeUniqueSongs(S.searchResults, list);
    if (counts.netease > 0) {
      renderSearchResults();
      searchHint('已找到 ' + S.searchResults.length + ' 首（本地 ' + counts.local
        + ' · 网易云 ' + counts.netease + '）· 仍在搜索在线…');
    }
  }).catch(() => {}).finally(finish);

  // 3) 在线聚合主站 + 歌曲海：谁先回先显示
  D.searchStreaming(q, chunk => {
    if (!chunk || !chunk.length) return;
    counts.online += chunk.length; // 按在线源返回条数计（去重后新增可能为 0，不能当没搜到）
    const added = mergeUniqueSongs(S.searchResults, chunk);
    if (added > 0) {
      renderSearchResults();
      searchHint('已找到 ' + S.searchResults.length + ' 首 · 正在补全其它音源…');
    }
  }, error => {
    const total = S.searchResults.length;
    searchHint(total > 0
      ? '共找到 ' + total + ' 首（去重后；本地 ' + counts.local + ' · 网易云 ' + counts.netease + ' · 在线源 ' + counts.online + ' 首）'
      : (error || '没有找到相关歌曲'));
    finish();
  });
}

// ===== 更多功能 =====
function showMoreMenu() {
  const song = S.current;
  showMenu('更多功能', [
    { label: '🎚 音效设置：EQ / 响度均衡', run: showEqDialog },
    { label: '🔊 音质详情：' + (song && (song.qualityTag || (song.online ? '在线' : '本地文件')) || '未播放'), run: showQualityDialog },
    { label: '🔌 手动选音源解析', run: showSourceRouteDialog },
    { label: '◉ 黑胶唱片：' + (S.cfg.vinylOn ? '开' : '关'), run: () => { saveCfg({ vinylOn: !S.cfg.vinylOn }); applyTheme(); } },
    { label: '🔁 播放模式：' + (ORDER_NAMES[Number(S.cfg.order) || 0]), run: cycleOrder },
    { label: '⏰ 睡眠定时', run: showSleepDialog },
    { label: '🎵 歌词慢 0.5 秒', run: () => shiftLyric(-500) },
    { label: '🎵 歌词快 0.5 秒', run: () => shiftLyric(500) },
    { label: '🎵 歌词时间归零', run: () => shiftLyric(0) },
    { label: '✨ 歌词净化：' + (S.cfg.purify !== false ? '开' : '关'), run: () => { saveCfg({ purify: S.cfg.purify === false }); toast('下次加载歌词生效'); } },
    { label: '🎨 切换主题：' + THEME_NAMES[Number(S.cfg.themeId) || 0], run: showThemeDialog },
    { label: '🌙 夜间模式：' + (S.cfg.night ? '开' : '关'), run: () => { saveCfg({ night: !S.cfg.night }); applyTheme(); } },
    { label: '🖼 查看大封面', run: showBigCover },
    { label: '☁ 夸克网盘高音质链接', run: lookupQuark },
    { label: '📂 添加扫描文件夹', run: chooseDirs },
    { label: '⚙ 管理扫描文件夹', run: manageDirs },
    { label: '⟳ 重新扫描本地歌曲', run: () => scanLocal(true) },
    { label: '🧹 清除已下载缓存', run: showClearCacheDialog },
    { label: 'ℹ 关于 CleanMusic 桌面版', run: () => openModal('关于', `<p>CleanMusic 桌面音乐播放器 v1.2.0</p><p style="margin-top:10px;color:var(--sub)">汽水风格界面（封面氛围色随歌曲变化）。支持本地音乐、在线双音源搜索、网易云无损优先、歌单、逐字歌词、EQ 音效、缓存下载。</p>`) }
  ]);
}
/** 单曲手动选音源解析（只对当前歌生效，下一首恢复自动） */
function showSourceRouteDialog() {
  const song = S.current;
  if (!song || !song.online) { toast('本地歌曲无需在线解析'); return; }
  const routes = [D.ROUTE_AUTO, D.ROUTE_OFFICIAL, D.ROUTE_LOSSLESS, D.ROUTE_MAIN, D.ROUTE_BACKUP];
  const labels = [
    '自动选择（推荐）· 最快且自动避开试听',
    '网易云官方 320K · 最快约 0.1 秒',
    '网易云无损 FLAC 优先 · 慢但音质最好',
    '聚合主站 yinyueku · 备用线路',
    '歌曲海备用 · 最后一重兜底'
  ];
  showMenu('当前歌曲解析线路：' + song.title, labels.map((label, i) => ({
    label, run: () => {
      S.pendingRoute = routes[i];
      toast('已切换：' + D.routeName(routes[i]) + '，正在重新加载…');
      playAt(S.index >= 0 ? S.index : 0, 0);
    }
  })));
}
function showThemeDialog() {
  const cur = Number(S.cfg.themeId) || 0;
  showMenu('选择主题配色', THEME_NAMES.map((name, i) => ({
    label: (i === cur ? '✓ ' : '') + name, selected: i === cur,
    run: () => {
      saveCfg({ themeId: i, night: false });
      applyTheme();
      toast('已切换：' + name);
    }
  })));
}
function showSleepDialog() {
  showMenu('睡眠定时', [
    { label: '关闭定时', run: () => setSleep(0) },
    { label: '15 分钟后暂停', run: () => setSleep(15) },
    { label: '30 分钟后暂停', run: () => setSleep(30) },
    { label: '60 分钟后暂停', run: () => setSleep(60) }
  ]);
}
function setSleep(minutes) {
  S.sleepEndAt = minutes ? Date.now() + minutes * 60000 : 0;
  clearInterval(S.sleepTimerId);
  $('btnSleep').classList.toggle('on', !!minutes);
  if (minutes) {
    const tick = () => {
      const left = Math.max(0, S.sleepEndAt - Date.now());
      if (left <= 0) {
        clearInterval(S.sleepTimerId);
        S.sleepEndAt = 0;
        if (!audio.paused) audio.pause();
        S.playing = false;
        updatePlayButton();
        $('btnSleep').classList.remove('on');
        $('btnSleep').title = '睡眠定时';
        toast('定时结束，已暂停播放');
        return;
      }
      $('btnSleep').title = '睡眠定时：约 ' + Math.ceil(left / 60000) + ' 分钟';
    };
    tick();
    S.sleepTimerId = setInterval(tick, 1000);
  } else {
    $('btnSleep').title = '睡眠定时';
  }
}
function shiftLyric(delta) {
  const v = delta === 0 ? 0 : (Number(S.cfg.lyricOffsetMs) || 0) + delta;
  saveCfg({ lyricOffsetMs: v });
  S.lyricIndex = -1;
  renderLyricFrame(audio.currentTime * 1000, true);
  setStatus('歌词时间偏移：' + (v >= 0 ? '+' : '') + v + 'ms');
}
function cycleOrder() {
  const o = ((Number(S.cfg.order) || 0) + 1) % 4;
  saveCfg({ order: o });
  $('btnOrder').title = '播放模式：' + ORDER_NAMES[o];
  $('btnOrder').classList.toggle('on', o !== 0);
  toast('播放模式：' + ORDER_NAMES[o]);
}
function showEqDialog() {
  initAudioGraph();
  const bands = (S.cfg.eqBands || EQ_PRESETS['关闭']).slice();
  const presetName = S.cfg.eqPreset || '关闭';
  const rows = EQ_FREQS.map((f, i) => {
    const hz = f >= 1000 ? (f / 1000) + ' kHz' : f + ' Hz';
    return `<span>${hz}</span><input type="range" class="eq-band" data-i="${i}" min="-12" max="12" step="1" value="${bands[i] || 0}"><span class="eq-val" data-i="${i}">${bands[i] || 0}</span>`;
  }).join('');
  openModal('音效设置', `
    <div class="modal-row"><span>音效预设</span>
      <select id="eqPreset" class="modal-input" style="width:auto;flex:1;margin:0">
        ${Object.keys(EQ_PRESETS).map(k => `<option ${k === presetName ? 'selected' : ''}>${k}</option>`).join('')}
      </select>
    </div>
    <div class="modal-row"><label><input type="checkbox" id="eqOn" ${S.cfg.eqOn !== false ? 'checked' : ''}> 启用 10 段均衡器</label></div>
    <div class="eq-grid">${rows}</div>
    <div style="height:1px;background:var(--line);margin:14px 0"></div>
    <div class="modal-row"><label><input type="checkbox" id="loudOn" ${S.cfg.loudOn ? 'checked' : ''}> 响度均衡（各首歌音量一致）</label></div>
    <div class="modal-row"><span>响度增益</span><input type="range" id="loudGain" min="0" max="2000" value="${S.cfg.loudGain || 0}"><span id="loudVal">${S.cfg.loudGain || 0}</span></div>
  `);
  $('eqPreset').addEventListener('change', e => {
    const name = e.target.value;
    const vals = EQ_PRESETS[name];
    saveCfg({ eqPreset: name, eqBands: vals.slice() });
    $('modalBody').querySelectorAll('.eq-band').forEach((el, i) => { el.value = vals[i]; $('modalBody').querySelector('.eq-val[data-i="' + i + '"]').textContent = vals[i]; });
    applyEq();
  });
  $('eqOn').addEventListener('change', e => { saveCfg({ eqOn: e.target.checked }); applyEq(); });
  $('loudOn').addEventListener('change', e => { saveCfg({ loudOn: e.target.checked }); applyEq(); });
  $('loudGain').addEventListener('input', e => { saveCfg({ loudGain: Number(e.target.value) }); $('loudVal').textContent = e.target.value; applyEq(); });
  $('modalBody').querySelectorAll('.eq-band').forEach(el => el.addEventListener('input', e => {
    const i = Number(e.target.dataset.i), v = Number(e.target.value);
    bands[i] = v;
    $('modalBody').querySelector('.eq-val[data-i="' + i + '"]').textContent = v;
    saveCfg({ eqBands: bands.slice(), eqPreset: '自定义' });
    applyEq();
  }));
}
function localQualityInfo(song) {
  if (!song || song.online) return null;
  const ext = (song.path.split('.').pop() || '').toLowerCase();
  const map = {
    flac: { format: 'FLAC', level: '无损FLAC', lossless: true },
    wav: { format: 'WAV', level: '无损WAV', lossless: true },
    ape: { format: 'APE', level: '无损APE', lossless: true },
    alac: { format: 'ALAC', level: '无损ALAC', lossless: true },
    mp3: { format: 'MP3', level: 'MP3' },
    m4a: { format: 'M4A / AAC', level: 'AAC' },
    aac: { format: 'AAC', level: 'AAC' },
    ogg: { format: 'OGG', level: 'OGG' }
  };
  return Object.assign({ sizeBytes: song.size || 0, local: true },
    map[ext] || { format: ext.toUpperCase() || '音频', level: '本地' });
}
function qualityLevelText(info, song) {
  if (info && info.level && info.level !== '未知') return info.level;
  if (song && song.qualityTag) return song.qualityTag;
  return '在线';
}
function updateQualityUI(info, song) {
  S.qualityInfo = info || null;
  const label = qualityLevelText(info, song);
  S.qualityLabel = label;
  const short = label === '在线' ? '音质' : label;
  $('btnQuality').textContent = short;
  $('btnQualityTop').textContent = short;
  const tag = $('tvQuality');
  if (tag) {
    tag.textContent = label === '在线' ? '' : label;
    tag.style.display = label === '在线' ? 'none' : '';
  }
  if (!$('modal').classList.contains('hidden') && $('modalTitle').textContent === '音质详情') showQualityDialog();
}
function showQualityDialog() {
  const s = S.current;
  if (!s) { openModal('音质详情', '<div class="q-empty">当前没有播放歌曲，先选一首歌吧</div>'); return; }
  const info = S.qualityInfo || localQualityInfo(s);
  const label = qualityLevelText(info, s);
  const dur = Number.isFinite(audio.duration) ? audio.duration : (s.duration || 0) / 1000;
  const size = info && info.sizeBytes ? info.sizeBytes : 0;
  const avg = size > 0 && dur > 0 ? Math.round(size * 8 / dur / 1000) : 0;
  const rows = [];
  if (info && info.format) rows.push(['音频格式', info.format]);
  if (info && info.bitrateKbps) rows.push(['标称码率', info.bitrateKbps + ' kbps']);
  if (avg) rows.push(['平均码率', '约 ' + avg + ' kbps']);
  if (info && info.sampleRate) rows.push(['采样率', (info.sampleRate / 1000).toFixed(1) + ' kHz']);
  if (info && info.channels) rows.push(['声道', info.channels === 1 ? '单声道' : info.channels === 2 ? '立体声' : info.channels + ' 声道']);
  if (info && info.bits) rows.push(['位深', info.bits + ' bit']);
  if (size) rows.push(['文件大小', sizeText(size)]);
  rows.push(['播放源', s.cachePath ? '本机缓存' : s.online ? '在线直链' : '本地文件']);
  if (s.online) rows.push(['解析线路', S.lastRoute || '自动']);
  rows.push(['音源', s.online ? (s.provider === 2 ? '网易云' : s.provider === 1 ? '歌曲海' : '音乐库') : '本机音频']);
  if (s.qualityTag) rows.push(['音源标注', s.qualityTag]);
  const html = `<div class="q-card">
    <div class="q-head"><span class="q-level">${esc(label)}</span>
      <div class="q-song">${esc(s.title)}<small>${esc(s.artist)}</small></div></div>
    <div class="q-rows">${rows.map(r => `<div class="q-row"><span>${esc(r[0])}</span><b>${esc(r[1])}</b></div>`).join('')}</div>
    <div class="q-note">音质由音频流头部真实解析，不虚标；想要更高音质可搜网易云无损版。</div>
    ${s.online && !(info && info.lossless) ? '<button id="btnSearchLosslessForSong" class="pill-btn solid">搜网易云无损版</button>' : ''}
  </div>`;
  openModal('音质详情', html);
  const btn = $('btnSearchLosslessForSong');
  if (btn) btn.addEventListener('click', () => {
    closeModal();
    $('etSearch').value = s.title + ' ' + s.artist;
    doSearch();
  });
}
function showBigCover() {
  const u = coverUrl(S.current) || (S.current && S.current.picUrl ? proxyUrl('image', { url: S.current.picUrl }) : '');
  openModal(S.current ? S.current.title : '大封面',
    u ? `<img class="big-cover-img" src="${esc(u)}" alt="封面">` : '<div class="loading">暂无封面</div>');
}
async function lookupQuark() {
  const s = S.current;
  if (!s || !s.online) { toast('本地歌曲无需网盘下载'); return; }
  setStatus('正在查询夸克网盘…');
  const r = await D.lookupQuark(s);
  if (!r || r.error || !r.value) { setStatus((r && r.error) || '没找到网盘资源'); toast((r && r.error) || '没找到网盘资源'); return; }
  setStatus('已找到夸克网盘分享链接');
  D.openExternal(r.value);
  toast('已打开夸克网盘链接');
}
async function showClearCacheDialog() {
  const st = await D.cacheStatus();
  openModal('清除已下载缓存', `
    <p>当前缓存占用 ${sizeText(st.size || 0)}。清除后在线歌将重新联网播放。</p>
    <div style="margin-top:16px;text-align:right"><button class="pill-btn solid" id="btnConfirmClear">清除</button> <button class="pill-btn" id="btnCancelClear">取消</button></div>
  `);
  $('btnConfirmClear').addEventListener('click', async () => {
    await D.cacheClear();
    S.cachePaths.clear();
    if (S.current) S.current.cachePath = '';
    closeModal();
    toast('缓存已清除');
    updateNowUI(S.current);
    renderSongs();
  });
  $('btnCancelClear').addEventListener('click', closeModal);
}
function showManualMatch() {
  const s = S.current;
  openModal('手动匹配歌词', `
    <p style="color:var(--sub);font-size:12px;margin-bottom:10px">${s ? esc(s.title + ' - ' + s.artist) : '先选一首歌'}</p>
    <input id="matchQuery" class="modal-input" placeholder="输入歌名或「歌名 歌手」" value="${s ? esc(s.title + ' ' + s.artist) : ''}">
    <button class="pill-btn solid" id="btnDoMatch">搜索并匹配</button>
  `);
  $('btnDoMatch').addEventListener('click', async () => {
    const q = $('matchQuery').value.trim();
    if (!q) return;
    $('modalBody').insertAdjacentHTML('beforeend', '<div class="loading" id="matchLoading">匹配中…</div>');
    const r = await D.matchLyricByQuery(q);
    const lb = $('matchLoading');
    if (lb) lb.remove();
    if (!r || r.error || !r.value) { toast('没找到歌词'); return; }
    closeModal();
    S.lyricLines = r.value.lines || [];
    S.lyricIndex = -1;
    renderLyricFrame(audio.currentTime * 1000, true);
    setStatus('手动匹配：' + r.value.matchedTitle + ' - ' + r.value.matchedArtist);
    toast('歌词已匹配');
  });
}
function songMenu(i) {
  const s = S.playlist[i];
  if (!s) return;
  const fav = isFavorite(s);
  showMenu(s.title, [
    { label: '▶ 播放这首歌', run: () => playAt(i) },
    { label: fav ? '♥ 从我喜欢的音乐移除' : '♡ 加入我喜欢的音乐', run: () => toggleFavorite(s) },
    { label: s.online ? (cacheStatus(s) ? '✓ 已缓存全片' : '⬇ 缓存全片') : '📁 本地文件', run: () => { if (s.online) downloadSong(s); else toast(s.path); } },
    { label: '✕ 从列表移除', run: () => {
      S.playlist.splice(i, 1);
      if (i < S.index) S.index--;
      else if (i === S.index) { S.index = -1; S.current = null; audio.pause(); S.playing = false; updatePlayButton(); updateNowUI(null); }
      $('tvListName').textContent = '当前歌单 ▸ ' + S.listName + ' (' + S.playlist.length + ')';
      renderSongs();
      toast('已从列表移除');
    } }
  ]);
}

// ===== 事件绑定 =====
function bindEvents() {
  document.querySelectorAll('.nav-item[data-view]').forEach(n =>
    n.addEventListener('click', () => {
      const v = n.dataset.view;
      if (v === 'favorites') openFavorites();
      else if (v === 'local') openLocalMusic(false);
      else if (v === 'recent') openRecent();
      else switchView(v);
    }));
  $('navOpenFile').addEventListener('click', openFiles);
  $('btnBack').addEventListener('click', () => {
    if (S.navPos > 0) { S.navPos--; switchView(S.navStack[S.navPos], true); }
  });
  $('btnForward').addEventListener('click', () => {
    if (S.navPos < S.navStack.length - 1) { S.navPos++; switchView(S.navStack[S.navPos], true); }
  });
  $('btnExitImmerse').addEventListener('click', () => switchView('now'));
  $('btnOpenFile').addEventListener('click', openFiles);
  $('btnTheme').addEventListener('click', showThemeDialog);
  $('btnNight').addEventListener('click', () => { saveCfg({ night: !S.cfg.night }); applyTheme(); });
  $('btnMore').addEventListener('click', showMoreMenu);
  $('btnSideMore').addEventListener('click', showMoreMenu);
  $('btnQualityTop').addEventListener('click', showQualityDialog);
  $('btnQuality').addEventListener('click', showQualityDialog);
  $('btnFollow').addEventListener('click', showQualityDialog);
  $('btnFavBar').addEventListener('click', () => toggleFavorite());
  $('btnCacheBar').addEventListener('click', () => downloadSong(S.current, false));
  $('modalClose').addEventListener('click', closeModal);
  $('modal').addEventListener('click', e => { if (e.target === $('modal')) closeModal(); });

  // 列表事件委托 + 滚动窗口化（避免 900 行逐个绑定监听器）
  $('lvSongs').addEventListener('click', e => {
    const btn = e.target.closest('.row-menu');
    if (btn) { e.stopPropagation(); songMenu(Number(btn.dataset.menu)); return; }
    const row = e.target.closest('.song-row');
    if (row) playAt(Number(row.dataset.i));
  });
  $('lvSongs').addEventListener('contextmenu', e => {
    const row = e.target.closest('.song-row');
    if (!row) return;
    e.preventDefault(); songMenu(Number(row.dataset.i));
  });
  $('lvSongs').addEventListener('scroll', () => {
    if (songsScrollRaf) return;
    songsScrollRaf = requestAnimationFrame(() => { songsScrollRaf = 0; renderSongs(); });
  }, { passive: true });

  $('btnManageDirs').addEventListener('click', manageDirs);
  $('btnRescan').addEventListener('click', () => scanLocal(true));
  $('btnPlayAll').addEventListener('click', () => { if (S.playlist.length) { switchView('now'); playAt(0); } else toast('还没有歌曲'); });
  $('tvListName').addEventListener('click', () => openLocalMusic(false));

  $('etSearch').addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
  $('btnSearchAll').addEventListener('click', () => doSearch());
  $('btnClearHistory').addEventListener('click', () => { saveCfg({ searchHistory: [] }); renderHistory(); toast('搜索历史已清除'); });

  $('btnToggleVinyl').addEventListener('click', () => { saveCfg({ vinylOn: !S.cfg.vinylOn }); applyTheme(); });
  $('btnBigCover').addEventListener('click', showBigCover);
  $('coverFrame').addEventListener('click', showBigCover);
  $('btnFavorite').addEventListener('click', () => toggleFavorite());
  $('btnDownload').addEventListener('click', () => downloadSong(S.current, false));
  $('btnQuark').addEventListener('click', lookupQuark);
  $('btnMatch').addEventListener('click', showManualMatch);

  $('btnPlay').addEventListener('click', togglePlay);
  $('btnPrev').addEventListener('click', prevSong);
  $('btnNext').addEventListener('click', () => nextSong(false));
  $('btnOrder').addEventListener('click', cycleOrder);
  $('btnSleep').addEventListener('click', showSleepDialog);
  $('btnEq').addEventListener('click', showEqDialog);
  $('btnQueue').addEventListener('click', () => {
    $('queuePanel').classList.toggle('open');
    if ($('queuePanel').classList.contains('open')) renderQueue();
  });
  $('btnQueueClose').addEventListener('click', () => $('queuePanel').classList.remove('open'));
  $('btnQueueClear').addEventListener('click', () => {
    S.playlist = []; S.index = -1; S.current = null;
    audio.pause(); audio.removeAttribute('src'); audio.load();
    S.playing = false; updatePlayButton(); updateNowUI(null); renderSongs();
    saveSession(0, 0);
    toast('队列已清空');
  });
  $('btnDislike').addEventListener('click', () => {
    if (S.index < 0) { toast('还没有正在播放的歌曲'); return; }
    S.playlist.splice(S.index, 1);
    toast('已少推荐并移出队列');
    if (!S.playlist.length) {
      audio.pause(); S.playing = false; S.index = -1; S.current = null;
      updatePlayButton(); updateNowUI(null); renderSongs(); return;
    }
    S.index = Math.min(S.index, S.playlist.length - 1);
    playAt(S.index);
    saveSession(0, 0);
  });
  ['lyricView', 'immerseLyricView'].forEach(id => {
    const el = $(id);
    el.addEventListener('click', e => {
      const line = e.target.closest('.lyric-line[data-time]');
      if (!line || !audio.duration) return;
      audio.currentTime = Number(line.dataset.time) / 1000;
      S.lyricScrollLockUntil = 0;
      if (audio.paused) audio.play().catch(() => {});
    });
    el.addEventListener('wheel', () => { S.lyricScrollLockUntil = Date.now() + 5000; }, { passive: true });
  });
  $('btnNowPlaying').addEventListener('click', () => {
    switchView(S.view === 'now' ? 'immerse' : 'now');
  });
  $('btnToggleLyric').addEventListener('click', () => {
    switchView(S.view === 'immerse' ? 'now' : 'immerse');
  });
  $('btnMute').addEventListener('click', () => {
    if (audio.volume > 0) { S.lastMuteVolume = audio.volume; audio.volume = 0; }
    else audio.volume = S.lastMuteVolume || 0.8;
    $('volume').value = Math.round(audio.volume * 100);
    saveCfg({ volume: audio.volume });
  });
  $('seekBar').addEventListener('input', e => {
    const dur = audio.duration || 0;
    if (dur) { audio.currentTime = (Number(e.target.value) / 1000) * dur; $('tvCur').textContent = fmt(audio.currentTime * 1000); setSeekPct(Number(e.target.value) / 10); }
    saveSession(300);
  });
  $('volume').addEventListener('input', e => { audio.volume = Number(e.target.value) / 100; saveCfg({ volume: audio.volume }); });

  audio.addEventListener('loadedmetadata', () => { checkPreviewDuration(); });
  audio.addEventListener('timeupdate', () => {
    const dur = audio.duration || 0, cur = audio.currentTime || 0;
    if (dur && Number.isFinite(dur)) {
      $('seekBar').value = Math.round(cur / dur * 1000);
      setSeekPct(cur / dur * 100);
      $('tvDur').textContent = fmt(dur * 1000);
    }
    $('tvCur').textContent = fmt(cur * 1000);
    if (S.current && !S.current.duration && dur) {
      S.current.duration = dur * 1000;
      const row = document.querySelector('#lvSongs .song-row.playing .row-dur');
      if (row) row.textContent = fmt(S.current.duration);
    }
    renderLyricFrame(cur * 1000, false);
    if (S.current && Date.now() - (S.lastSessionAt || 0) > 3000) {
      S.lastSessionAt = Date.now();
      saveSession(120);
    }
  });
  audio.addEventListener('play', () => { S.playing = true; updatePlayButton(); });
  audio.addEventListener('pause', () => { S.playing = false; updatePlayButton(); saveSession(0); });
  audio.addEventListener('ended', () => { saveSession(0, 0); nextSong(true); });
  audio.addEventListener('error', () => {
    if (!S.current || !S.current.online || !S.sourceUrl) return;
    if (S.sourceUrl.startsWith('http://127.0.0.1') && S.sourceUrl.includes('/stream')) {
      toast('在线直链失效，尝试备用音源…');
      const song = S.current, token = S.resolving;
      D.resolveUrl(song, true).then(r => {
        if (token !== S.resolving || !r || r.error || !r.value) { toast('备用音源也不可用'); return; }
        S.sourceUrl = proxyUrl('stream', { url: r.value });
        audio.src = S.sourceUrl;
        audio.play().catch(() => toast('播放失败，请检查网络'));
      });
    }
  });
  document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (e.code === 'ArrowRight') audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10);
    else if (e.code === 'ArrowLeft') audio.currentTime = Math.max(0, audio.currentTime - 10);
    else if (e.code === 'ArrowUp') { audio.volume = Math.min(1, audio.volume + 0.05); $('volume').value = Math.round(audio.volume * 100); saveCfg({ volume: audio.volume }); }
    else if (e.code === 'ArrowDown') { audio.volume = Math.max(0, audio.volume - 0.05); $('volume').value = Math.round(audio.volume * 100); saveCfg({ volume: audio.volume }); }
    else if (e.code === 'Escape') closeModal();
  });

  // 后台缓存完成：同步缓存状态到当前列表与收藏，下次点开直接本机播放
  if (D.onDownloadDone) D.onDownloadDone(({ key, path }) => {
    if (!key || !path) return;
    S.cachePaths.add(key);
    const fill = list => (list || []).forEach(s => { if (s && songKey(s) === key) s.cachePath = path; });
    fill(S.cfg.favorites); fill(S.cfg.recent);
    if (S.cfg.session && S.cfg.session.list) fill(S.cfg.session.list);
    fill(S.playlist);
    if (S.current && songKey(S.current) === key) {
      S.current.cachePath = path;
      updateNowUI(S.current);
    }
    D.configSet(S.cfg);
    renderSongs();
    toast('已缓存无损全片，下次秒开 ✓');
  });

  // 自绘窗口按钮
  const winBtn = (id, ch) => { const el = $(id); if (el) el.addEventListener('click', () => D.winCtrl(ch)); };
  winBtn('winMin', 'min'); winBtn('winMax', 'max'); winBtn('winClose', 'close');
}

async function init() {
  S.cfg = await D.configGet();
  // 清理历史遗留：ID3 内嵌封面曾以 base64 存进会话，导致 config.json 膨胀到 25MB
  let hadDataCover = false;
  const stripDataCover = list => (list || []).forEach(s => {
    if (s && typeof s.picUrl === 'string' && s.picUrl.startsWith('data:image/')) {
      s.picUrl = ''; hadDataCover = true;
    }
  });
  stripDataCover(S.cfg.favorites); stripDataCover(S.cfg.recent);
  stripDataCover(S.cfg.session && S.cfg.session.list);
  if (hadDataCover) D.configSet(S.cfg);
  // 首次升级到汽水风格：默认使用汽水黑主题 + 方形封面
  if (S.cfg.uiVersion !== 3) {
    S.cfg.themeId = 5;
    S.cfg.night = false;
    S.cfg.vinylOn = false;
    S.cfg.uiVersion = 3;
    D.configSet(S.cfg);
  }
  S.proxyPort = await D.proxyPort();
  audio.volume = S.cfg.volume == null ? 0.8 : S.cfg.volume;
  $('volume').value = Math.round(audio.volume * 100);
  $('btnOrder').title = '播放模式：' + ORDER_NAMES[Number(S.cfg.order) || 0];
  $('btnOrder').classList.toggle('on', (Number(S.cfg.order) || 0) !== 0);
  applyTheme();
  renderHistory();
  bindEvents();
  switchView('now', true);
  const sheets = await D.sheets();
  renderSheets(sheets || []);
  const savedSession = S.cfg.session;
  await scanLocal(false);
  if (!restoreSession(savedSession)) saveSession(0, 0);
}
init();
