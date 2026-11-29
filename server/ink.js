'use strict';
// Read-only reader for Goodnotes 6 ink (notes_main.db, a RocksDB store).
// Supports what Goodnotes uses: block-based SST tables (format_version 7, LZ4 blocks)
// and the write-ahead log. Never writes anything.
const fs = require('node:fs');
const path = require('node:path');

// ---------- small binary helpers ----------
function varint(b, i) {
  let r = 0, s = 0, c;
  do { c = b[i++]; r += (c & 0x7f) * 2 ** s; s += 7; } while (c >= 0x80);
  return [r, i];
}
function lz4Block(src, outLen) {
  const dst = Buffer.allocUnsafe(outLen); let i = 0, o = 0; const n = src.length;
  while (i < n) {
    const tok = src[i++]; let l = tok >> 4;
    if (l === 15) { let b; do { b = src[i++]; l += b; } while (b === 255); }
    src.copy(dst, o, i, i + l); i += l; o += l;
    if (i >= n) break;
    const off = src[i] | (src[i + 1] << 8); i += 2;
    let m = tok & 15;
    if (m === 15) { let b; do { b = src[i++]; m += b; } while (b === 255); }
    m += 4; let s = o - off;
    for (let k = 0; k < m; k++) dst[o++] = dst[s++];
  }
  return o === outLen ? dst : dst.subarray(0, o);
}
// Apple "bv41" LZ4 frames (used inside Goodnotes values).
function bv41(b) {
  const parts = []; let i = b.indexOf('bv41');
  if (i < 0) i = b.indexOf('bv4-');
  while (i >= 0 && i + 8 <= b.length) {
    const tag = b.toString('latin1', i, i + 4);
    if (tag === 'bv4$') break;
    if (tag === 'bv4-') { const n = b.readUInt32LE(i + 4); parts.push(b.subarray(i + 8, i + 8 + n)); i += 8 + n; continue; }
    if (tag !== 'bv41') break;
    const dl = b.readUInt32LE(i + 4), cl = b.readUInt32LE(i + 8);
    parts.push(lz4Block(b.subarray(i + 12, i + 12 + cl), dl)); i += 12 + cl;
  }
  return Buffer.concat(parts);
}
function pb(b) {
  const out = []; let i = 0;
  while (i < b.length) {
    let key; [key, i] = varint(b, i); const f = Math.floor(key / 8), w = key & 7; let v;
    if (w === 0) [v, i] = varint(b, i);
    else if (w === 1) { v = b.subarray(i, i + 8); i += 8; }
    else if (w === 5) { v = b.subarray(i, i + 4); i += 4; }
    else if (w === 2) { let l; [l, i] = varint(b, i); v = b.subarray(i, i + l); i += l; }
    else throw new Error(`protobuf wire type ${w}`);
    out.push([f, w, v]);
  }
  return out;
}

// ---------- SST ----------
class Sst {
  constructor(file) {
    this.file = file;
    this.fd = fs.openSync(file, 'r');
    this.size = fs.fstatSync(this.fd).size;
    const ft = this.read(this.size - 53, 53);
    const fv = ft.readUInt32LE(41);
    let metaOff, metaSize;
    if (fv >= 6) { metaSize = ft.readUInt32LE(13); metaOff = this.size - 53 - 5 - metaSize; }
    else { let i = 1; [metaOff, i] = varint(ft, i); [metaSize, i] = varint(ft, i); }
    const meta = new Map([...this.entries(this.block(metaOff, metaSize))].map(([k, v]) => [k.toString('latin1'), v]));
    const ih = meta.get('rocksdb.index');
    if (!ih) throw new Error(`${path.basename(file)}: unsupported index`);
    let [io, j] = varint(ih, 0); let isz; [isz] = varint(ih, j);
    this.index = this.indexEntries(this.block(io, isz)); // [{key, off, size}]
  }
  read(off, len) { const b = Buffer.allocUnsafe(len); fs.readSync(this.fd, b, 0, len, off); return b; }
  close() { try { fs.closeSync(this.fd); } catch (e) { /* ignore */ } }
  block(off, size) {
    const both = this.read(off, size + 1), raw = both.subarray(0, size), t = both[size];
    if (t === 0) return raw;
    if (t === 4) { const [dl, i] = varint(raw, 0); return lz4Block(raw.subarray(i), dl); }
    throw new Error(`unsupported block compression ${t}`);
  }
  * entries(blk) { // data/meta block: yields [keyString(latin1), valueBuffer]
    const nr = blk.readUInt32LE(blk.length - 4), end = blk.length - 4 - 4 * nr;
    let i = 0, key = Buffer.alloc(0);
    while (i < end) {
      let sh, ns, vl; [sh, i] = varint(blk, i); [ns, i] = varint(blk, i); [vl, i] = varint(blk, i);
      key = Buffer.concat([key.subarray(0, sh), blk.subarray(i, i + ns)]); i += ns;
      const v = blk.subarray(i, i + vl); i += vl;
      yield [key, v];
    }
  }
  indexEntries(blk) {
    const nr = blk.readUInt32LE(blk.length - 4), end = blk.length - 4 - 4 * nr;
    const restarts = new Set(); for (let k = 0; k < nr; k++) restarts.add(blk.readUInt32LE(end + 4 * k));
    const out = []; let i = 0, key = Buffer.alloc(0), prev = null;
    while (i < end) {
      const start = i; let sh, ns; [sh, i] = varint(blk, i); [ns, i] = varint(blk, i);
      key = Buffer.concat([key.subarray(0, sh), blk.subarray(i, i + ns)]); i += ns;
      let off, size;
      if (restarts.has(start) || !prev) { [off, i] = varint(blk, i); [size, i] = varint(blk, i); }
      else { let d; [d, i] = varint(blk, i); d = (d % 2) ? -((d + 1) / 2) : d / 2; off = prev.off + prev.size + 5; size = prev.size + d; }
      prev = { key: key.toString('latin1'), off, size }; out.push(prev);
    }
    return out;
  }
  // Yield [userKey, seq, type, value] for keys starting with prefix.
  * prefix(prefix) {
    const idx = this.index; let lo = 0, hi = idx.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (idx[m].key < prefix) lo = m + 1; else hi = m; }
    for (let k = lo; k < idx.length; k++) {
      let any = false, past = false;
      for (const [ik, v] of this.entries(this.block(idx[k].off, idx[k].size))) {
        const uk = ik.toString('latin1', 0, ik.length - 8);
        if (uk.startsWith(prefix)) {
          any = true;
          const tag = ik.readBigUInt64LE(ik.length - 8);
          yield [uk, Number(tag >> 8n), Number(tag & 0xffn), v];
        } else if (uk > prefix) { past = true; break; }
      }
      if (past) break;
    }
  }
}

// ---------- WAL ----------
function* walRecords(buf) {
  const B = 32768; let pos = 0, frag = null;
  while (pos + 7 <= buf.length) {
    const boff = pos % B;
    if (B - boff < 7) { pos += B - boff; continue; }
    const len = buf.readUInt16LE(pos + 4), t = buf[pos + 6];
    if (t === 0 && len === 0) { pos += B - boff; continue; }
    const payload = buf.subarray(pos + 7, pos + 7 + len); pos += 7 + len;
    if (t === 1) yield payload;
    else if (t === 2) frag = [payload];
    else if (t === 3 && frag) frag.push(payload);
    else if (t === 4 && frag) { frag.push(payload); yield Buffer.concat(frag); frag = null; }
  }
}
function* walOps(buf) {
  for (const p of walRecords(buf)) {
    if (p.length < 12) continue;
    let seq = Number(p.readBigUInt64LE(0)); let i = 12;
    try {
      while (i < p.length) {
        const t = p[i++];
        if ([4, 5, 6, 7, 8, 14, 15, 16].includes(t)) { [, i] = varint(p, i); }
        let kl, k, vl, v = null;
        if (t === 1 || t === 5 || t === 2 || t === 6) {
          [kl, i] = varint(p, i); k = p.toString('latin1', i, i + kl); i += kl;
          [vl, i] = varint(p, i); v = p.subarray(i, i + vl); i += vl;
          yield [k, seq++, (t === 1 || t === 5) ? 1 : 2, v];
        } else if (t === 0 || t === 4 || t === 7 || t === 14) {
          [kl, i] = varint(p, i); k = p.toString('latin1', i, i + kl); i += kl;
          yield [k, seq++, 0, null];
        } else break;
      }
    } catch (e) { /* truncated tail record */ }
  }
}

// ---------- store ----------
class InkStore {
  constructor(dir) { this.dir = dir; this.loadedAt = 0; }
  refresh() {
    if (Date.now() - this.loadedAt < 15000) return;
    const files = fs.readdirSync(this.dir);
    const ssts = files.filter((f) => f.endsWith('.sst')).sort();
    const old = this.ssts || new Map(); this.ssts = new Map();
    for (const f of ssts) {
      const full = path.join(this.dir, f);
      try {
        const st = fs.statSync(full), prev = old.get(f);
        this.ssts.set(f, prev && prev.mtime === st.mtimeMs ? prev : { mtime: st.mtimeMs, sst: new Sst(full) });
      } catch (e) { /* removed by compaction while listing */ }
    }
    for (const [f, e] of old) if (this.ssts.get(f) !== e) e.sst.close();
    this.wal = [];
    for (const f of files.filter((x) => x.endsWith('.log')).sort()) {
      try { this.wal.push(...walOps(fs.readFileSync(path.join(this.dir, f)))); } catch (e) { /* file rotated */ }
    }
    this.loadedAt = Date.now();
  }
  // Latest live values for keys with this prefix.
  scan(prefix) {
    this.refresh();
    const best = new Map();
    const take = (k, seq, type, v) => { const cur = best.get(k); if (!cur || seq > cur.seq) best.set(k, { seq, type, v }); };
    for (const { sst } of this.ssts.values()) for (const [k, seq, type, v] of sst.prefix(prefix)) take(k, seq, type, v);
    for (const [k, seq, type, v] of this.wal) if (k.startsWith(prefix)) take(k, seq, type, v);
    const out = new Map();
    for (const [k, e] of best) if (e.type === 1) out.set(k, e.v);
    return out;
  }
}

// ---------- strokes ----------
// Goodnotes keys ink by "notes group" = page id + 1 (as a 128-bit number).
function groupIdForPage(pageId) {
  const hex = pageId.replace(/-/g, '');
  const n = (BigInt('0x' + hex) + 1n) & ((1n << 128n) - 1n);
  const h = n.toString(16).toUpperCase().padStart(32, '0');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function parseGeometry(raw) {
  // "tpl\0" u32 len, type string "vuA(v)A(S(uu))A(S(uuuu))vA(f)\0", then data:
  // u16 version, f32 width, u32 n, n*u16 flags, u16, f32 x0,y0, u32 n-1, (n-1)*(f32 x,y)
  if (raw.toString('latin1', 0, 3) !== 'tpl') return null;
  const z = raw.indexOf(0, 8); if (z < 0) return null;
  const sig = raw.toString('latin1', 8, z);
  const b = raw.subarray(z + 1);
  if (b.length < 10) return null;
  const width = b.readFloatLE(2), n = b.readUInt32LE(6);
  if (!(n > 0 && n < 1e6)) return null;
  const afterFlags = 10 + 2 * n;
  for (let q = afterFlags; q <= afterFlags + 8; q++) {
    if (q + 12 > b.length) continue;
    const m = b.readUInt32LE(q + 8);
    if (m === n - 1 && q + 12 + 8 * m <= b.length) {
      const pts = [[b.readFloatLE(q), b.readFloatLE(q + 4)]];
      for (let k = 0; k < m; k++) pts.push([b.readFloatLE(q + 12 + 8 * k), b.readFloatLE(q + 16 + 8 * k)]);
      return { sig, width, points: pts };
    }
  }
  return { sig, width, points: [] };
}

function parseStroke(id, value) {
  const outer = pb(value);
  if (!outer.length || outer[0][0] !== 7 || outer[0][1] !== 2) return null;
  const f = new Map(); for (const [fn, , v] of pb(outer[0][2])) if (!f.has(fn)) f.set(fn, v);
  if (!f.has(2)) return null;
  const col = { 1: 0, 2: 0, 3: 0, 4: 0 };
  if (f.has(4)) for (const [fn, , v] of pb(f.get(4))) col[fn] = v.readFloatLE(0);
  const tool = f.get(5) || 0; // 0 pen, 1 highlighter (observed)
  let geo = null; try { geo = parseGeometry(bv41(f.get(2))); } catch (e) { geo = null; }
  return { id, tool, color: [col[1], col[2], col[3], col[4]], width: geo ? geo.width : null, points: geo ? geo.points : [] };
}

function strokesForPage(store, pageId) {
  const g = groupIdForPage(pageId);
  const out = [];
  for (const [k, v] of store.scan(`${g}.normal.`)) {
    if (!k.endsWith('.item')) continue;
    try { const s = parseStroke(k.split('.')[2], v); if (s) out.push(s); } catch (e) { /* unknown item kind */ }
  }
  return out;
}

// ---------- colours ----------
const NAMED = [
  ['yellow', [1, 1, 0]], ['light yellow', [1, 1, 0.55]], ['orange', [1, 0.6, 0]], ['red', [1, 0.2, 0.2]],
  ['pink', [1, 0.55, 0.6]], ['peach', [1, 0.83, 0.72]], ['purple', [0.6, 0.3, 0.9]], ['lavender', [0.73, 0.75, 1]],
  ['blue', [0.14, 0.5, 1]], ['light blue', [0.7, 0.9, 1]], ['cyan', [0, 1, 1]], ['green', [0, 0.85, 0.2]],
  ['light green', [0.75, 1, 0.6]], ['grey', [0.6, 0.6, 0.6]], ['black', [0, 0, 0]],
];
function colorName([r, g, b]) {
  let best = null, bd = Infinity;
  for (const [n, [R, G, B]] of NAMED) { const d = (r - R) ** 2 + (g - G) ** 2 + (b - B) ** 2; if (d < bd) { bd = d; best = n; } }
  return best;
}
function hex([r, g, b]) { return '#' + [r, g, b].map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0')).join(''); }

// ---------- text under highlights ----------
// glyph_rects in fts.sqlite: bv41(protobuf){ repeated 2: { 1: start, 2: length, 3: { 1:{x,y}, 2:{w,h} } } }
function parseWordRects(blob) {
  if (!blob) return [];
  const raw = bv41(Buffer.from(blob)); const words = [];
  for (const [fn, w, v] of pb(raw)) {
    if (fn !== 2 || w !== 2) continue;
    let start = 0, len = 0, x = 0, y = 0, wd = 0, ht = 0;
    for (const [f2, w2, v2] of pb(v)) {
      if (f2 === 1 && w2 === 0) start = v2;
      else if (f2 === 2 && w2 === 0) len = v2;
      else if (f2 === 3 && w2 === 2) {
        for (const [f3, , v3] of pb(v2)) {
          const xy = { 1: 0, 2: 0 }; for (const [f4, , v4] of pb(v3)) xy[f4] = v4.readFloatLE(0);
          if (f3 === 1) { x = xy[1]; y = xy[2]; } else if (f3 === 2) { wd = xy[1]; ht = xy[2]; }
        }
      }
    }
    words.push({ start, len, x, y, w: wd, h: ht });
  }
  return words;
}
// Handwriting recognition rects: bv41(protobuf){ repeated 1: { 2: { 1:{x,y}, 2:{w,h} } } }, one per
// "✢"-separated token of annotation_text_content.text (alternatives split by "┋", first = best guess).
function parseInkWordRects(blob, text) {
  if (!blob || !text) return [];
  const raw = bv41(Buffer.from(blob)); const toks = text.split('✢'); const words = []; let n = 0;
  for (const [fn, w, v] of pb(raw)) {
    if (fn !== 1 || w !== 2) continue;
    const tok = toks[n++]; if (tok === undefined) break;
    const best = tok.split('┋')[0]; if (!best.trim()) continue;
    let x = 0, y = 0, wd = 0, ht = 0;
    for (const [f2, w2, v2] of pb(v)) {
      if (f2 !== 2 || w2 !== 2) continue;
      for (const [f3, , v3] of pb(v2)) {
        const xy = { 1: 0, 2: 0 }; for (const [f4, , v4] of pb(v3)) xy[f4] = v4.readFloatLE(0);
        if (f3 === 1) { x = xy[1]; y = xy[2]; } else if (f3 === 2) { wd = xy[1]; ht = xy[2]; }
      }
    }
    words.push({ start: n, word: best.trim(), x, y, w: wd, h: ht });
  }
  return words;
}
function distToSeg(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function wordsUnder(stroke, words, text) {
  const pts = stroke.points; if (!pts.length || !words.length) return '';
  const half = (stroke.width || 20) / 2;
  const hit = [];
  for (const wd of words) {
    const cx = wd.x + wd.w / 2, cy = wd.y + wd.h / 2;
    const tol = Math.max(half, wd.h / 2);
    let ok = false;
    for (let k = 0; k < pts.length && !ok; k++) {
      const a = pts[k], b = pts[k + 1] || pts[k];
      if (distToSeg(cx, cy, a, b) <= tol) ok = true;
    }
    if (ok) hit.push(wd);
  }
  hit.sort((a, b) => a.start - b.start);
  return hit.map((wd) => (wd.word !== undefined ? wd.word : text.slice(wd.start, wd.start + wd.len))).join(' ').replace(/\s+/g, ' ').trim();
}

function bbox(stroke) {
  const pts = stroke.points; if (!pts.length) return null;
  const h = (stroke.width || 0) / 2;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
  return [x0 - h, y0 - h, x1 + h, y1 + h].map((v) => Math.round(v));
}

module.exports = { InkStore, strokesForPage, groupIdForPage, parseWordRects, parseInkWordRects, wordsUnder, bbox, colorName, hex };
