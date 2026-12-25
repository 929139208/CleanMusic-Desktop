'use strict';
/** 本地音乐扫描：递归目录 + 轻量 ID3 标签/内嵌封面解析 + Android 版同款文件名优先与音质去重 */
const fs = require('fs');
const path = require('path');
const { makeLocalSong } = require('./apis');

const AUDIO_EXT = new Set(['.mp3', '.flac', '.wav', '.m4a', '.ogg', '.oga', '.aac', '.wma', '.opus', '.ape', '.alac']);
const BLOCKED = ['/recordings/', 'call recordings', '/calls/', '/voicemail', '/voice/', '/录音/', 'whatsapp', 'wechat', 'weixin', '\\$recycle', '\\音乐播放器电脑版\\'];

function decodeText(buf, encoding) {
  if (!buf || !buf.length) return '';
  try {
    if (encoding === 1) {
      // UTF-16 with BOM
      let b = buf;
      if (b[0] === 0xff && b[1] === 0xfe) return b.slice(2).toString('utf16le');
      if (b[0] === 0xfe && b[1] === 0xff) {
        const swapped = Buffer.from(b.slice(2));
        for (let i = 0; i < swapped.length - 1; i += 2) { const t = swapped[i]; swapped[i] = swapped[i + 1]; swapped[i + 1] = t; }
        return swapped.toString('utf16le');
      }
      return b.toString('utf16le');
    }
    if (encoding === 2) return buf.slice(buf[0] === 0xef ? 3 : 0).toString('utf16be');
    return buf.toString('utf8').replace(/\0+$/g, '');
  } catch (e) { return ''; }
}
function synchsafe(b) { return ((b[0] & 0x7f) << 21) | ((b[1] & 0x7f) << 14) | ((b[2] & 0x7f) << 7) | (b[3] & 0x7f); }

/** 读取 ID3v2 头部的 TIT2 / TPE1 / TALB / APIC（只读前 512KB，足够） */
function readId3(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd);
    const len = Math.min(st.size, 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    if (buf.toString('ascii', 0, 3) !== 'ID3') return {};
    const major = buf[3];
    if (major !== 3 && major !== 4) return {};
    const tagSize = synchsafe(buf.slice(6, 10));
    const end = Math.min(10 + tagSize, len);
    const out = {};
    let p = 10;
    while (p + 10 <= end) {
      const id = buf.toString('ascii', p, p + 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const size = major === 4 ? synchsafe(buf.slice(p + 4, p + 8)) : buf.readUInt32BE(p + 4);
      const dataStart = p + 10;
      const dataEnd = dataStart + size;
      if (dataEnd > end) break;
      const frame = buf.slice(dataStart, dataEnd);
      if (id === 'TIT2' || id === 'TPE1' || id === 'TALB') {
        const val = decodeText(frame.slice(1), frame[0]);
        if (val) out[id] = val;
      } else if (id === 'APIC' && !out.cover && frame.length > 10) {
        let q = 1;
        const mimeEnd = frame.indexOf(0, q);
        if (mimeEnd > q) {
          const mime = frame.toString('ascii', q, mimeEnd);
          q = mimeEnd + 1 + 1; // skip 0 + picture type
          const enc = frame[0];
          const step = (enc === 1 || enc === 2) ? 2 : 1; // UTF-16 描述以两个 0 字节结尾
          let descEnd = q;
          while (descEnd + step <= frame.length) {
            let zero = true;
            for (let k = 0; k < step; k++) if (frame[descEnd + k] !== 0) { zero = false; break; }
            if (zero) break;
            descEnd += step;
          }
          let img = frame.slice(descEnd + step);
          // 魔数对齐，避免个别文件描述长度偏差导致封面前多出 0 字节
          const magic = /png/i.test(mime) ? [0x89,0x50,0x4e,0x47] : [0xff,0xd8,0xff];
          const at = img.indexOf(Buffer.from(magic));
          if (at > 0) img = img.slice(at);
          if (img.length > 64 && /^image\//.test(mime)) {
            out.cover = 'data:' + mime + ';base64,' + img.toString('base64');
          }
        }
      }
      p = dataEnd;
    }
    return out;
  } catch (e) { return {}; }
  finally { fs.closeSync(fd); }
}

function fileNameBase(file) {
  let name = path.basename(file, path.extname(file));
  return name.trim();
}
function indexOfSeparator(s) {
  const seps = [' - ', ' – ', ' — ', ' -', '- ', ' _ ', '_', ' － ', '－'];
  let best = -1;
  for (const sep of seps) {
    const i = s.indexOf(sep);
    if (i > 0 && (best < 0 || i < best)) best = i;
  }
  if (best >= 0 && s[best] === ' ' && best + 1 < s.length) return best + 1;
  return best;
}
function normName(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_()（）\[\]【】.·,，、'"!！?？:：]/g, '').trim();
}
function collectKnownArtists(list) {
  const set = new Set();
  for (const s of list) {
    const raw = String(s.artist || '').trim();
    if (!raw || raw === '未知歌手' || /unknown/i.test(raw)) continue;
    const a = normName(raw);
    if (!a || a.length > 20 || a.includes('-') || a.includes('_') || a.includes('com')) continue;
    set.add(a);
  }
  return set;
}
function isJunkAlbum(album) {
  const a = String(album || '').toLowerCase();
  return ['音乐论坛', 'moofeel', '论坛', 'www.', '.com', '.cn', '高品质音乐', '无损音乐', '试听', '下载', 'http'].some(j => a.includes(j));
}
function artistLikelihood(part, tagArtist, known) {
  const p = normName(part);
  if (!p) return 0;
  let score = 0;
  const ta = normName(tagArtist);
  if (ta) {
    if (p === ta) score += 3;
    else if (p.includes(ta) || ta.includes(p)) score += 2;
  }
  for (const k of known) {
    if (k === p) { score += 3; break; }
    if (k.length >= 2 && p.includes(k)) { score += 2; break; }
  }
  return score;
}
function titleLikelihood(part, tagTitle) {
  const p = normName(part), t = normName(tagTitle);
  if (!p || !t) return 0;
  if (p === t) return 3;
  if (p.includes(t) || t.includes(p)) {
    const min = Math.min(p.length, t.length), max = Math.max(p.length, t.length);
    if (min >= 2 && min * 10 >= max * 5) return 2;
  }
  return 0;
}
function applyFileNameFirst(s, knownArtists) {
  let base = fileNameBase(s.path);
  if (!base) return;
  base = base.replace(/^\d{1,3}[\s._-]+/, '').trim();
  base = base.replace(/[-_\s]*(磨坊高品质音乐论坛|MOOFEEL\.?COM)[-_\s]*$/i, '').trim();
  const dash = indexOfSeparator(base);
  if (dash <= 0 || dash >= base.length - 1) return;
  const left = base.slice(0, dash).trim(), right = base.slice(dash + 1).trim();
  if (!left || !right) return;
  const tagTitle = String(s.title || '').trim();
  const tagArtist = (!s.artist || s.artist === '未知歌手' || /unknown/i.test(s.artist)) ? '' : s.artist.trim();
  if (s.album && isJunkAlbum(s.album)) s.album = '';
  const scoreLeft = artistLikelihood(left, tagArtist, knownArtists) + titleLikelihood(right, tagTitle);
  const scoreRight = artistLikelihood(right, tagArtist, knownArtists) + titleLikelihood(left, tagTitle);
  if (scoreLeft >= scoreRight) { s.artist = left; s.title = right; }
  else { s.artist = right; s.title = left; }
}
function qualityRank(file) {
  switch (path.extname(file).toLowerCase()) {
    case '.flac': return 100; case '.wav': return 95; case '.ape': return 92;
    case '.alac': return 90; case '.m4a': return 85; case '.ogg': case '.oga': return 80;
    case '.mp3': return 70; case '.aac': return 60; case '.wma': return 50;
    case '.opus': return 45; default: return 30;
  }
}
function normalizeKey(text) {
  return String(text || '').toLowerCase()
    .replace(/，/g, ',').replace(/、/g, ',').replace(/（/g, '(').replace(/）/g, ')')
    .replace(/【/g, '[').replace(/】/g, ']').replace(/＿/g, ' ').replace(/_/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function dedupeByQuality(input) {
  const best = new Map();
  for (const s of input) {
    let key = normalizeKey(s.title) + '|' + normalizeKey(s.artist);
    if (key === '|') key = 'file:' + normalizeKey(fileNameBase(s.path));
    const old = best.get(key);
    if (!old || qualityRank(s.path) > qualityRank(old.path)
      || (qualityRank(s.path) === qualityRank(old.path) && s.size > old.size)) best.set(key, s);
  }
  return Array.from(best.values());
}
function walkDir(dir, out, depth) {
  if (depth > 8 || out.length > 5000) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '$RECYCLE.BIN') continue;
      walkDir(full, out, depth + 1);
    } else if (e.isFile() && AUDIO_EXT.has(path.extname(e.name).toLowerCase())) {
      try {
        const st = fs.statSync(full);
        if (st.size < 100 * 1024) continue; // 过滤铃声/短片段
        out.push({ path: full, size: st.size });
      } catch (er) {}
    }
  }
}
function defaultDirs() {
  const home = process.env.USERPROFILE || 'C:/Users/' + process.env.USERNAME;
  const dirs = [path.join(home, 'Music'), path.join(home, 'Downloads'), path.join(home, 'Desktop')];
  return dirs.filter(d => { try { return fs.statSync(d).isDirectory(); } catch (e) { return false; } });
}
function scan(customDirs) {
  const dirs = (customDirs && customDirs.length ? customDirs : defaultDirs());
  const files = [];
  for (const d of dirs) walkDir(d, files, 0);
  const list = [];
  for (const f of files) {
    const low = f.path.toLowerCase().replace(/\\/g, '/');
    if (BLOCKED.some(b => low.includes(b))) continue;
    const tag = ['.flac', '.wav', '.m4a', '.ogg', '.aac', '.wma', '.opus', '.ape', '.alac'].includes(path.extname(f.path).toLowerCase())
      ? {} : readId3(f.path);
    const s = makeLocalSong({
      title: tag.TIT2 || fileNameBase(f.path),
      artist: tag.TPE1 || '未知歌手',
      album: tag.TALB || '未知专辑',
      duration: 0,
      path: f.path
    });
    s.size = f.size;
    if (tag.cover) s.picUrl = tag.cover;
    list.push(s);
  }
  const known = collectKnownArtists(list);
  for (const s of list) applyFileNameFirst(s, known);
  list.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
  return dedupeByQuality(list);
}

module.exports = { scan, readId3, defaultDirs };
