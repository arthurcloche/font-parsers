// Shared SFNT core used by ttf.mjs, otf.mjs, woff.mjs, woff2.mjs, and index.mjs.
// Handles binary IO, SFNT directory/assembly, cmap, hmtx, kern, fvar/avar/HVAR, layout,
// path emission, and platform decompression. Outlines stay in ttf.mjs / otf.mjs.
//
// Path command stream (flat number[], font space: y-up, baseline y = 0):
//   0, x, y                        moveTo
//   1, x, y                        lineTo
//   2, cx, cy, x, y                quadraticCurveTo  (glyf)
//   3                              closePath
//   4, c1x, c1y, c2x, c2y, x, y    bezierCurveTo     (CFF)
//
// Layout / render outputs (toPaths, toSVG, toPoints) flip y to screen space (y-down,
// baseline y = 0) and scale by fontSize / head.unitsPerEm.

// ───────────── binary IO (big-endian) ─────────────
export const toBytes = buf => buf instanceof Uint8Array ? buf : new Uint8Array(buf);
export const i8  = (b, o) => (b[o] << 24) >> 24;
export const u16 = (b, o) => (b[o] << 8) | b[o + 1];
export const i16 = (b, o) => ((b[o] << 24) >> 16) | b[o + 1];
export const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
export const i32 = (b, o) => (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
export const f2dot14 = (b, o) => i16(b, o) / 16384;
export const fixed   = (b, o) => i32(b, o) / 65536; // signed 16.16 Fixed
export const tag4    = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

// Largest index i*stride in sorted array `a` with a[i*stride] <= v.
export const bsearch = (a, stride, v) => {
  let lo = 0, hi = (a.length / stride) | 0;
  while (lo + 1 < hi) {
    const mid = lo + ((hi - lo) >>> 1);
    if (a[mid * stride] <= v) lo = mid; else hi = mid;
  }
  return lo * stride;
};

// ───────────── cmap (formats 0, 4, 6, 12) ─────────────
export function parseCmap(view, off, len) {
  const b = view.subarray(off, off + len);
  const tabs = [], ids = {}, seen = [];
  const numSub = u16(b, 2);
  let p = 4;
  for (let i = 0; i < numSub; i++) {
    const platform = u16(b, p), encoding = u16(b, p + 2), subOff = u32(b, p + 4);
    p += 8;
    const key = "p" + platform + "e" + encoding;
    let idx = seen.indexOf(subOff);
    if (idx < 0) {
      idx = tabs.length;
      seen.push(subOff);
      const fmt = u16(b, subOff);
      const t = { f: fmt };
      if (fmt === 0) {
        t.m = [];
        for (let k = 0; k < 256; k++) t.m.push(b[subOff + 6 + k]);
      } else if (fmt === 4) {
        const length = u16(b, subOff + 2);
        const segCount = u16(b, subOff + 6) >>> 1;
        let q = subOff + 14;
        t.ec = []; t.sc = []; t.id = []; t.ir = []; t.ga = [];
        for (let k = 0; k < segCount; k++) { t.ec.push(u16(b, q)); q += 2; }
        q += 2; // reservedPad
        for (let k = 0; k < segCount; k++) { t.sc.push(u16(b, q)); q += 2; }
        for (let k = 0; k < segCount; k++) { t.id.push(i16(b, q)); q += 2; }
        for (let k = 0; k < segCount; k++) { t.ir.push(u16(b, q)); q += 2; }
        for (let k = q; k < subOff + length; k += 2) t.ga.push(u16(b, k));
      } else if (fmt === 6) {
        t.fc = u16(b, subOff + 6);
        const ec = u16(b, subOff + 8);
        t.ga = [];
        for (let k = 0; k < ec; k++) t.ga.push(u16(b, subOff + 10 + k * 2));
      } else if (fmt === 12) {
        const numGroups = u32(b, subOff + 12) * 3;
        t.g = new Uint32Array(numGroups);
        for (let k = 0; k < numGroups; k += 3) {
          const base = subOff + 16 + (k << 2);
          t.g[k] = u32(b, base);
          t.g[k + 1] = u32(b, base + 4);
          t.g[k + 2] = u32(b, base + 8);
        }
      }
      tabs.push(t);
    }
    ids[key] = idx;
  }
  return { tabs, ids };
}

export function cmapLookup(font, cp) {
  if (!font._ct) {
    const order = ["p3e10", "p0e4", "p3e1", "p1e0", "p0e3", "p0e1", "p3e0", "p3e5"];
    for (const k of order) if (font.cmap.ids[k] != null) {
      font._ct = font.cmap.tabs[font.cmap.ids[k]];
      break;
    }
    if (!font._ct) font._ct = font.cmap.tabs.find(t => t.f === 0 || t.f === 4 || t.f === 6 || t.f === 12);
  }
  const t = font._ct;
  if (!t) return 0;
  const f = t.f;
  if (f === 0) return cp < t.m.length ? t.m[cp] : 0;
  if (f === 4) {
    const ec = t.ec;
    if (!ec.length || cp > ec[ec.length - 1]) return 0;
    let i = bsearch(ec, 1, cp);
    if (ec[i] < cp) i++;
    if (cp < t.sc[i]) return 0;
    if (t.ir[i]) {
      const gid = t.ga[cp - t.sc[i] + (t.ir[i] >> 1) - (t.ir.length - i)];
      return gid ? (gid + t.id[i]) & 0xffff : 0;
    }
    return (cp + t.id[i]) & 0xffff;
  }
  if (f === 6) {
    const k = cp - t.fc;
    return k < 0 || k >= t.ga.length ? 0 : t.ga[k];
  }
  if (f === 12) {
    const g = t.g;
    if (!g.length || cp > g[g.length - 2]) return 0;
    const i = bsearch(g, 3, cp);
    return g[i] <= cp && cp <= g[i + 1] ? g[i + 2] + (cp - g[i]) : 0;
  }
  return 0;
}

// ───────────── fvar / avar / HVAR (OpenType variable fonts) ─────────────
// Returns { axes: [[tag, min, def, max], ...], inst: [userCoords[], ...] }.
export function parseFvar(b, off) {
  const axesOff = u16(b, off + 4);
  const axisCount = u16(b, off + 8);
  const axisSize = u16(b, off + 10);
  const instCount = u16(b, off + 12);
  const instSize = u16(b, off + 14);
  let p = off + axesOff;
  const axes = [];
  for (let i = 0; i < axisCount; i++) {
    axes.push([tag4(b, p), fixed(b, p + 4), fixed(b, p + 8), fixed(b, p + 12)]);
    p += axisSize;
  }
  const inst = [];
  for (let i = 0; i < instCount; i++) {
    const v = [];
    for (let k = 0; k < axisCount; k++) v.push(fixed(b, p + 4 + k * 4));
    inst.push(v);
    p += instSize;
  }
  return { axes, inst };
}

export function parseAvar(b, off) {
  let p = off + 6;
  const axisCount = u16(b, p); p += 2;
  const out = [];
  for (let i = 0; i < axisCount; i++) {
    const n = u16(b, p); p += 2;
    const segs = [];
    for (let k = 0; k < n; k++) {
      segs.push(f2dot14(b, p), f2dot14(b, p + 2));
      p += 4;
    }
    out.push(segs);
  }
  return out;
}

// Horizontal Metrics Variations (ItemVariationStore + optional DeltaSetIndexMap).
// When advMapOff === 0, glyph IDs map 1:1 into subtable 0 (clamp: false).
export function parseHVAR(b, off) {
  const ivsOff = u32(b, off + 4);
  const advMapOff = u32(b, off + 8);
  // ItemVariationStore
  const ivsBase = off + ivsOff;
  const regsOff = u32(b, ivsBase + 2);
  const subCount = u16(b, ivsBase + 6);
  const subOffs = [];
  for (let i = 0; i < subCount; i++) subOffs.push(u32(b, ivsBase + 8 + i * 4));
  // VariationRegionList
  let p = ivsBase + regsOff;
  const axisCount = u16(b, p); p += 2;
  const regCount = u16(b, p); p += 2;
  const regs = [];
  for (let i = 0; i < regCount; i++) {
    const r = [[], [], []];
    regs.push(r);
    for (let k = 0; k < axisCount; k++) {
      r[0].push(f2dot14(b, p));
      r[1].push(f2dot14(b, p + 2));
      r[2].push(f2dot14(b, p + 4));
      p += 6;
    }
  }
  // ItemVariationData subtables (wordDeltaCount bit 15 = LONG_WORDS: i32/i16 vs i16/i8)
  const subs = [];
  for (let i = 0; i < subOffs.length; i++) {
    const rows = [];
    subs.push(rows);
    if (!subOffs[i]) continue;
    p = ivsBase + subOffs[i];
    const itemCount = u16(b, p); p += 2;
    const wordDelta = u16(b, p); p += 2;
    const longWords = !!(wordDelta & 0x8000);
    const wideCount = wordDelta & 0x7fff;
    const regIdxCount = u16(b, p); p += 2;
    const regIdx = [];
    for (let k = 0; k < regIdxCount; k++) regIdx.push(u16(b, p + k * 2));
    p += regIdxCount * 2;
    for (let k = 0; k < itemCount; k++) {
      const row = new Array(regs.length).fill(0);
      for (let j = 0; j < regIdxCount; j++) {
        const wide = j < wideCount;
        let d;
        if (longWords) { d = wide ? i32(b, p) : i16(b, p); p += wide ? 4 : 2; }
        else           { d = wide ? i16(b, p) : i8(b, p);  p += wide ? 2 : 1; }
        row[regIdx[j]] = d;
      }
      rows.push(row);
    }
  }
  if (!advMapOff) return { regs, dfs: subs[0] || [], clamp: false };
  // DeltaSetIndexMap (format 0 → u16 mapCount, format 1 → u32 mapCount)
  p = off + advMapOff;
  const mapFmt = b[p++];
  const entryFmt = b[p++];
  const mapCount = mapFmt === 1 ? (p += 4, u32(b, p - 4)) : (p += 2, u16(b, p - 2));
  const entrySize = ((entryFmt >> 4) & 3) + 1;
  const innerBits = (entryFmt & 0x0f) + 1;
  const innerMask = (1 << innerBits) - 1;
  const dfs = [];
  for (let i = 0; i < mapCount; i++) {
    let v = 0;
    for (let k = 0; k < entrySize; k++) v = (v << 8) | b[p++];
    dfs.push(subs[v >>> innerBits]?.[v & innerMask]);
  }
  return { regs, dfs, clamp: true };
}

// Map user-space axis values → normalized [-1..1] coordinates, applying avar if present.
export function normalizeAxes(axes, avar, user) {
  const out = [];
  for (let i = 0; i < axes.length; i++) {
    const [, min, def, max] = axes[i];
    const v = Math.max(min, Math.min(max, user[i] ?? def));
    let n = v < def ? (def - v) / (min - def) : v > def ? (v - def) / (max - def) : 0;
    const seg = avar?.[i];
    if (seg && seg.length >= 4) {
      if (n <= seg[0]) n = seg[1];
      else if (n >= seg[seg.length - 2]) n = seg[seg.length - 1];
      else {
        let k = 2;
        while (k < seg.length && seg[k] < n) k += 2;
        const dx = seg[k] - seg[k - 2];
        n = dx ? ((n - seg[k - 2]) / dx) * (seg[k + 1] - seg[k - 1]) + seg[k - 1] : seg[k + 1];
      }
    }
    out[i] = n;
  }
  return out;
}

// OpenType variation region scalar for a normalized coordinate vector.
export function regionScalar(region, coords) {
  let s = 1;
  const [start, peak, end] = region;
  for (let i = 0; i < coords.length; i++) {
    let f = 1;
    if (start[i] > peak[i] || peak[i] > end[i]) f = 1;
    else if (start[i] < 0 && end[i] > 0 && peak[i] !== 0) f = 1;
    else if (peak[i] === 0) f = 1;
    else if (coords[i] < start[i] || coords[i] > end[i]) f = 0;
    else if (coords[i] !== peak[i]) {
      f = coords[i] < peak[i]
        ? (coords[i] - start[i]) / (peak[i] - start[i])
        : (end[i] - coords[i]) / (end[i] - peak[i]);
    }
    s *= f;
  }
  return s;
}

// ───────────── kern (legacy pair-kerning subtable format 0; GPOS is not parsed) ─────────────
export function parseKern(b, off) {
  const map = new Map();
  const v1 = u16(b, off) === 1; // Apple AAT v1 vs OpenType v0
  const nTables = v1 ? u32(b, off + 4) : u16(b, off + 2);
  let p = off + (v1 ? 8 : 4);
  for (let i = 0; i < nTables && p + 6 <= b.length; i++) {
    const subLen = v1 ? u32(b, p) : u16(b, p + 2);
    const subEnd = p + subLen;
    const cov = u16(b, p + 4);
    const fmt0 = v1 ? (cov & 0xff) === 0 : ((cov >>> 8) & 0xff) === 0;
    if (fmt0 && subLen >= (v1 ? 16 : 14)) {
      p += v1 ? 8 : 6;
      const nPairs = u16(b, p); p += 8;
      for (let k = 0; k < nPairs && p + 6 <= subEnd; k++) {
        const left = u16(b, p), right = u16(b, p + 2), value = i16(b, p + 4);
        p += 6;
        let inner = map.get(left);
        if (!inner) map.set(left, inner = new Map());
        inner.set(right, value);
      }
    }
    if (!subLen) break;
    p = subEnd;
  }
  return map;
}

// ───────────── shaping (simple codepoint → gid + hmtx/kern/HVAR; no GSUB/GPOS) ─────────────
export function shape(font, text, axisValues) {
  if (font.fvar && !axisValues) axisValues = font.fvar.inst[font._ix || 0];
  const normCoords = axisValues && font.HVAR ? normalizeAxes(font.fvar.axes, font.avar, axisValues) : axisValues;
  const gids = [];
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i);
    if (cp > 0xffff) i++;
    gids.push(cmapLookup(font, cp));
  }
  const out = [];
  const hvar = font.HVAR;
  for (let i = 0; i < gids.length; i++) {
    const g = gids[i];
    let ax = font.hmtx[g];
    if (font.kern) {
      const k = font.kern.get(g)?.get(gids[i + 1]);
      if (k) ax += k;
    }
    if (hvar && normCoords && hvar.dfs.length) {
      const row = hvar.dfs[hvar.clamp ? Math.min(g, hvar.dfs.length - 1) : g];
      if (row) for (let r = 0; r < hvar.regs.length; r++) ax += regionScalar(hvar.regs[r], normCoords) * row[r];
    }
    out.push({ g, ax });
  }
  return out;
}

// ───────────── core required tables ─────────────
export function parseHead(b, off) { return { unitsPerEm: u16(b, off + 18), locFmt: i16(b, off + 50) }; }
export function parseHhea(b, off) { return { asc: i16(b, off + 4), desc: i16(b, off + 6), nHM: u16(b, off + 34) }; }
export function parseMaxp(b, off) { return u16(b, off + 4); }
export function parseHmtx(b, off, numHM, numGlyphs) {
  const out = [];
  let aw = 0, i = 0;
  for (; i < numHM; i++) { aw = u16(b, off + (i << 2)); out.push(aw); }
  for (; i < numGlyphs; i++) out.push(aw);
  return out;
}

// ───────────── layout (multi-line string → positioned glyphs) ─────────────
export function layout(font, text, fontSize, opts = {}) {
  const scale = fontSize / font.head.unitsPerEm;
  const letterSpacing = opts.letterSpacing || 0;
  const wordSpacing = opts.wordSpacing || 0;
  const axisValues = opts.axisValues || (font.fvar ? font.fvar.inst[font._ix || 0] : null);
  const lineHeight = fontSize * 1.2 + (opts.lineSpacing || 0);
  const center = opts.align === "center";
  const right = opts.align === "right";
  const anchorCenter = opts.anchor === "center";
  const baselineCenter = opts.baseline === "center";

  const lines = text.split(/\r?\n/);
  const chars = lines.map(l => [...l]);
  const shaped = lines.map(l => shape(font, l, axisValues));
  const widths = shaped.map((row, li) => {
    let w = 0;
    const cs = chars[li];
    for (let i = 0; i < row.length; i++) {
      w += (row[i].ax || 0) * scale;
      if (cs[i] === " ") w += wordSpacing;
      else if (i < row.length - 1) w += letterSpacing;
    }
    return w;
  });
  const blockW = Math.max(...widths, 0);
  const blockH = lineHeight * lines.length;
  const letters = [];
  let li = 0, wi = 0;
  const baselineOffset = (font.hhea.asc + font.hhea.desc) * scale / 2;

  for (let l = 0; l < lines.length; l++) {
    const cs = chars[l];
    const row = shaped[l];
    let x = center
      ? (anchorCenter ? -widths[l] / 2 : (blockW - widths[l]) / 2)
      : right ? blockW - widths[l] : 0;
    const y = (baselineCenter
      ? (lines.length < 2 ? 0 : -blockH / 2 + lineHeight / 2 + l * lineHeight)
      : -lineHeight / 2 + l * lineHeight) + baselineOffset;
    for (let i = 0; i < row.length; i++) {
      const w = (row[i].ax || 0) * scale;
      letters.push({ gl: row[i], x, y, li: li++, wi, ln: l, w, h: fontSize });
      x += w;
      if (cs[i] === " ") { x += wordSpacing; wi++; }
      else if (i < row.length - 1) x += letterSpacing;
    }
    if (lines[l].includes(" ")) wi++;
  }
  if (anchorCenter) {
    const dx = center ? 0 : -blockW / 2;
    const dy = baselineCenter ? 0 : -blockH / 2;
    if (dx || dy) for (const L of letters) { L.x += dx; L.y += dy; }
  }
  return { letters, block: { width: blockW, height: blockH } };
}

// ───────────── path stream → Path2D / SVG / sampled points ─────────────
export function pathToPath2D(cmds, scale) {
  const p = new Path2D();
  for (let i = 0; i < cmds.length;) {
    const op = cmds[i];
    if (op === 0)      { p.moveTo(cmds[i + 1] * scale, -cmds[i + 2] * scale); i += 3; }
    else if (op === 1) { p.lineTo(cmds[i + 1] * scale, -cmds[i + 2] * scale); i += 3; }
    else if (op === 2) { p.quadraticCurveTo(cmds[i + 1] * scale, -cmds[i + 2] * scale, cmds[i + 3] * scale, -cmds[i + 4] * scale); i += 5; }
    else if (op === 4) { p.bezierCurveTo(cmds[i + 1] * scale, -cmds[i + 2] * scale, cmds[i + 3] * scale, -cmds[i + 4] * scale, cmds[i + 5] * scale, -cmds[i + 6] * scale); i += 7; }
    else               { p.closePath(); i++; }
  }
  return p;
}

export function pathToSVG(cmds, scale) {
  const r = v => Math.round(v * 100) / 100;
  let d = "";
  for (let i = 0; i < cmds.length;) {
    const op = cmds[i];
    if (op === 0)      { d += `M${r(cmds[i + 1] * scale)} ${r(-cmds[i + 2] * scale)}`; i += 3; }
    else if (op === 1) { d += `L${r(cmds[i + 1] * scale)} ${r(-cmds[i + 2] * scale)}`; i += 3; }
    else if (op === 2) { d += `Q${r(cmds[i + 1] * scale)} ${r(-cmds[i + 2] * scale)} ${r(cmds[i + 3] * scale)} ${r(-cmds[i + 4] * scale)}`; i += 5; }
    else if (op === 4) { d += `C${r(cmds[i + 1] * scale)} ${r(-cmds[i + 2] * scale)} ${r(cmds[i + 3] * scale)} ${r(-cmds[i + 4] * scale)} ${r(cmds[i + 5] * scale)} ${r(-cmds[i + 6] * scale)}`; i += 7; }
    else               { d += "Z"; i++; }
  }
  return d;
}

// Uniform arc-length-approximated sampling per contour → [{ x, y, c }].
// Curve lengths use (chord + control-polygon) / 2.
export function samplePath(cmds, density) {
  const contours = [], lengths = [];
  let cur = null, len = 0, x = 0, y = 0, i = 0;
  while (i < cmds.length) {
    const op = cmds[i];
    if (op === 0) {
      if (cur) { contours.push(cur); lengths.push(len); }
      cur = []; len = 0; x = cmds[i + 1]; y = cmds[i + 2]; i += 3;
    } else if (op === 1) {
      const nx = cmds[i + 1], ny = cmds[i + 2];
      const d = Math.hypot(nx - x, ny - y);
      cur.push(0, x, y, nx, ny, d, len);
      len += d; x = nx; y = ny; i += 3;
    } else if (op === 2) {
      const cx = cmds[i + 1], cy = cmds[i + 2], nx = cmds[i + 3], ny = cmds[i + 4];
      const d = (Math.hypot(nx - x, ny - y) + Math.hypot(cx - x, cy - y) + Math.hypot(nx - cx, ny - cy)) / 2;
      cur.push(1, x, y, cx, cy, nx, ny, d, len);
      len += d; x = nx; y = ny; i += 5;
    } else if (op === 4) {
      const c1x = cmds[i + 1], c1y = cmds[i + 2], c2x = cmds[i + 3], c2y = cmds[i + 4];
      const nx = cmds[i + 5], ny = cmds[i + 6];
      const chord = Math.hypot(nx - x, ny - y);
      const poly = Math.hypot(c1x - x, c1y - y) + Math.hypot(c2x - c1x, c2y - c1y) + Math.hypot(nx - c2x, ny - c2y);
      const d = (chord + poly) / 2;
      cur.push(2, x, y, c1x, c1y, c2x, c2y, nx, ny, d, len);
      len += d; x = nx; y = ny; i += 7;
    } else {
      if (cur) { contours.push(cur); lengths.push(len); }
      cur = null; len = 0; i++;
    }
  }
  if (cur) { contours.push(cur); lengths.push(len); }
  const pts = [];
  for (let c = 0; c < contours.length; c++) {
    const seg = contours[c], total = lengths[c];
    const samples = Math.max(5, (total * density * 0.1) | 0);
    for (let s = 0; s <= samples; s++) {
      const target = s / samples * total;
      let k = 0;
      while (k < seg.length) {
        const type = seg[k];
        const stride = type === 0 ? 7 : type === 1 ? 9 : 11;
        const segLen = seg[k + stride - 2], start = seg[k + stride - 1];
        if (target >= start && (target <= start + segLen || k + stride >= seg.length)) {
          const t = segLen ? Math.min(1, (target - start) / segLen) : 0;
          const u = 1 - t;
          if (type === 0) {
            pts.push({ x: seg[k + 1] + (seg[k + 3] - seg[k + 1]) * t, y: seg[k + 2] + (seg[k + 4] - seg[k + 2]) * t, c });
          } else if (type === 1) {
            pts.push({
              x: u * u * seg[k + 1] + 2 * u * t * seg[k + 3] + t * t * seg[k + 5],
              y: u * u * seg[k + 2] + 2 * u * t * seg[k + 4] + t * t * seg[k + 6],
              c,
            });
          } else {
            const u2 = u * u, t2 = t * t;
            pts.push({
              x: u2 * u * seg[k + 1] + 3 * u2 * t * seg[k + 3] + 3 * u * t2 * seg[k + 5] + t2 * t * seg[k + 7],
              y: u2 * u * seg[k + 2] + 3 * u2 * t * seg[k + 4] + 3 * u * t2 * seg[k + 6] + t2 * t * seg[k + 8],
              c,
            });
          }
          break;
        }
        k += stride;
      }
    }
  }
  return pts;
}

// ───────────── public font handle shared across all 4 formats ─────────────
// `getGlyph(parsed, glyphId, normCoords)` returns a flat path command stream.
export function makeFont(parsed, getGlyph) {
  const f = parsed;
  const upemInv = 1 / f.head.unitsPerEm;
  const resolveAxis = opts => opts.axisValues || (f.fvar ? f.fvar.inst[f._ix || 0] : null);
  const norm = a => a && f.fvar ? normalizeAxes(f.fvar.axes, f.avar, a) : null;

  const letterInfo = (L, extra) => ({
    ...extra,
    letterIndex: L.li,
    wordIndex: L.wi,
    lineIndex: L.ln,
    width: L.w,
    height: L.h,
    center: { x: L.x, y: L.y },
    gid: L.gl.g,
  });

  return {
    head: f.head,
    hhea: f.hhea,
    fvar: f.fvar
      ? [f.fvar.axes, [f.fvar.inst.map(t => [null, 0, t, null])]]
      : undefined,
    _index: f._ix,
    toPaths(text, fontSize = 100, opts = {}) {
      const { letters, block } = layout(f, text, fontSize, opts);
      const scale = fontSize * upemInv;
      const nc = norm(resolveAxis(opts));
      return {
        letters: letters.map(L => letterInfo(L, {
          path: pathToPath2D(getGlyph(f, L.gl.g, nc), scale),
        })),
        block,
      };
    },
    toSVG(text, fontSize = 100, opts = {}) {
      const { letters, block } = layout(f, text, fontSize, opts);
      const scale = fontSize * upemInv;
      const nc = norm(resolveAxis(opts));
      return {
        letters: letters.map(L => letterInfo(L, {
          d: pathToSVG(getGlyph(f, L.gl.g, nc), scale),
        })),
        block,
      };
    },
    toPoints(text, fontSize = 100, opts = {}) {
      const { letters, block } = layout(f, text, fontSize, opts);
      const scale = fontSize * upemInv;
      const nc = norm(resolveAxis(opts));
      const density = opts.sampling || 0.25;
      return {
        letters: letters.map(L => {
          const pts = samplePath(getGlyph(f, L.gl.g, nc), density);
          return letterInfo(L, {
            shape: pts.map(p => ({ x: p.x * scale, y: -p.y * scale, contour: p.c })),
          });
        }),
        block,
      };
    },
    toGlyphPath(glyphId, axisValues) {
      return getGlyph(f, glyphId, norm(axisValues ?? resolveAxis({})));
    },
  };
}

// ───────────── SFNT directory & assembly (shared by WOFF / WOFF2) ─────────────
export function readSfntDirectory(bytes) {
  const numTables = u16(bytes, 4);
  const tables = {};
  let p = 12;
  for (let i = 0; i < numTables; i++) {
    tables[tag4(bytes, p)] = [u32(bytes, p + 8), u32(bytes, p + 12)];
    p += 16;
  }
  return { tables, numTables };
}

// Assemble an SFNT ArrayBuffer from `[{ tag, data }]` (tag-sorted, 4-byte padded).
// Checksums and binary-search header fields are left 0; readSfntDirectory ignores them.
export function buildSfnt(flavor, tables) {
  tables = [...tables].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  const dirSize = 12 + tables.length * 16;
  let size = dirSize;
  for (const t of tables) size += (t.data.length + 3) & ~3;
  const out = new Uint8Array(size), v = new DataView(out.buffer);
  v.setUint32(0, flavor);
  v.setUint16(4, tables.length);
  let dp = 12, cursor = dirSize;
  for (const { tag, data } of tables) {
    for (let i = 0; i < 4; i++) out[dp + i] = tag.charCodeAt(i);
    v.setUint32(dp + 8, cursor);
    v.setUint32(dp + 12, data.length);
    out.set(data, cursor);
    dp += 16;
    cursor += (data.length + 3) & ~3;
  }
  return out.buffer;
}

// Platform DecompressionStream wrapper ('deflate', 'deflate-raw', 'gzip', 'brotli').
// Uses ReadableStream directly instead of Blob.stream() for non-browser DOM compatibility.
export async function inflate(bytes, format) {
  const stream = new ReadableStream({
    start(c) { c.enqueue(bytes); c.close(); },
  }).pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
