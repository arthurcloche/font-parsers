// TrueType (TTF) parser — glyf/loca outlines (simple + composite) and gvar/fvar/avar/HVAR variations.
//
// Exports:
//   parseTTF(buffer)              ArrayBuffer | Uint8Array → Font (sync)
//   loadTTF(url)                  url → Promise<Font>
//   default class TTFFontParser   { load(url), loadFromBuffer(buffer) }
//
// Font surface: { head, hhea, fvar?, toPaths, toSVG, toPoints, toGlyphPath }
//   fvar (when variable): [axes, [instances]], where axes[i] = [tag, min, def, max].
//   toGlyphPath(gid, axisValues?) returns flat opcodes in font space (y-up); see _common.mjs.
// Scope: single SFNT only (no TTC collections, no GSUB/GPOS, no composite point-matching).

import {
  toBytes, i8, u16, i16, u32, f2dot14,
  parseCmap, parseFvar, parseAvar, parseHVAR,
  parseHead, parseHhea, parseMaxp, parseHmtx, parseKern,
  regionScalar, makeFont, readSfntDirectory,
} from "./_common.mjs";

// ───────────── glyf — single glyph parse ─────────────
// Returns { noc > 0, ep, fl, xs, ys } for simple glyphs,
// { noc: -1, parts: [[gid, m11, m12, m21, m22, dx, dy], ...] } for composites, or null if empty.
function parseGlyfEntry(b, loca, glyfOff, idx) {
  if (loca[idx] === loca[idx + 1]) return null;
  let p = glyfOff + loca[idx];
  const noc = i16(b, p); p += 10; // numberOfContours + xMin/yMin/xMax/yMax (8B)
  if (noc === 0) return null;

  if (noc > 0) {
    const ep = [];
    for (let i = 0; i < noc; i++) { ep.push(u16(b, p)); p += 2; }
    const instLen = u16(b, p); p += 2;
    if (p + instLen > b.length) return null;
    p += instLen;
    const numPoints = ep[noc - 1] + 1;

    // Point flags (bit 3 = repeat next byte times)
    const fl = [];
    for (let i = 0; i < numPoints; i++) {
      const f = b[p++];
      fl.push(f);
      if (f & 8) {
        const r = b[p++];
        for (let k = 0; k < r; k++) { fl.push(f); i++; }
      }
    }

    const readCoords = (shortBit, sameBit) => {
      const out = [];
      for (let i = 0; i < numPoints; i++) {
        if (fl[i] & shortBit)      { out.push(fl[i] & sameBit ? b[p] : -b[p]); p++; }
        else if (fl[i] & sameBit)  { out.push(0); }
        else                       { out.push(i16(b, p)); p += 2; }
      }
      let acc = 0;
      for (let i = 0; i < numPoints; i++) { acc += out[i]; out[i] = acc; }
      return out;
    };
    return { noc, ep, fl, xs: readCoords(2, 16), ys: readCoords(4, 32) };
  }

  // Composite glyph (noc < 0); only XY offset mode (flags & 2) is applied
  const parts = [];
  let flags;
  do {
    flags = u16(b, p); p += 2;
    const part = [u16(b, p), 1, 0, 0, 1, 0, 0]; // [gid, m11, m12, m21, m22, dx, dy]
    p += 2;
    parts.push(part);
    let arg1, arg2;
    if (flags & 1) { arg1 = i16(b, p); arg2 = i16(b, p + 2); p += 4; }
    else           { arg1 = i8(b, p);  arg2 = i8(b, p + 1);  p += 2; }
    if (flags & 2) { part[5] = arg1; part[6] = arg2; }
    if (flags & 8) {
      part[1] = part[4] = f2dot14(b, p); p += 2;
    } else if (flags & 64) {
      part[1] = f2dot14(b, p); part[4] = f2dot14(b, p + 2); p += 4;
    } else if (flags & 128) {
      part[1] = f2dot14(b, p); part[2] = f2dot14(b, p + 2);
      part[3] = f2dot14(b, p + 4); part[4] = f2dot14(b, p + 6); p += 8;
    }
  } while (flags & 32); // MORE_COMPONENTS
  return { noc: -1, parts };
}

// ───────────── gvar — per-glyph variation tuples ─────────────
// Per-glyph entry is `[[region, deltas, touchedPoints|null], ...]` or null when empty.
// Deltas layout when unpacked (all points): [dx_0..dx_{N+3}, dy_0..dy_{N+3}] (includes 4 phantom points).
function parseGvar(b, off) {
  const readF2dot14Vec = (p, n) => {
    const v = [];
    for (let i = 0; i < n; i++) v.push(f2dot14(b, p + i * 2));
    return v;
  };
  // Packed point numbers (count = 0 means all points)
  const readPackedPoints = (p) => {
    let n = b[p++];
    if (!n) return [[], p];
    if (n & 0x80) n = ((n & 0x7f) << 8) | b[p++];
    const points = [];
    let acc = 0;
    while (points.length < n) {
      const ctrl = b[p++];
      const wordsAreLong = !!(ctrl & 0x80);
      const runLen = (ctrl & 0x7f) + 1;
      for (let k = 0; k < runLen; k++) {
        const inc = wordsAreLong ? (p += 2, u16(b, p - 2)) : b[p++];
        acc += inc; points.push(acc);
      }
    }
    return [points, p];
  };

  let p = off + 4;
  const axisCount = u16(b, p); p += 2;
  const sharedCount = u16(b, p); p += 2;
  const sharedOff = u32(b, p); p += 4;
  const glyphCount = u16(b, p); p += 2;
  const longOffsets = u16(b, p) & 1; p += 2; // bit 0: 0 = u16 halved (like loca), 1 = u32
  const dataOff = u32(b, p); p += 4;
  const offsets = [];
  for (let i = 0; i <= glyphCount; i++) offsets.push(longOffsets ? u32(b, p + i * 4) : u16(b, p + i * 2) << 1);

  const sharedTuples = [], sharedMin = [], sharedMax = [];
  p = off + sharedOff;
  for (let i = 0; i < sharedCount; i++) {
    const peak = readF2dot14Vec(p + i * axisCount * 2, axisCount);
    const start = [], end = [];
    for (let k = 0; k < axisCount; k++) {
      start.push(Math.min(peak[k], 0));
      end.push(Math.max(peak[k], 0));
    }
    sharedTuples.push(peak);
    sharedMin.push(start);
    sharedMax.push(end);
  }

  const out = [];
  for (let g = 0; g < glyphCount; g++) {
    if (offsets[g] === offsets[g + 1]) { out.push(null); continue; }
    const glyphBase = off + dataOff + offsets[g];
    p = glyphBase;
    const header = u16(b, p); p += 2;
    const hasSharedPoints = header & 0x8000;
    const tupleCount = header & 0x0fff;
    const dataStart = u16(b, p); p += 2;

    const headers = [];
    for (let t = 0; t < tupleCount; t++) {
      const variationDataSize = u16(b, p); p += 2;
      const tupleIndex = u16(b, p); p += 2;
      const flags = tupleIndex & 0xf000;
      const idx = tupleIndex & 0x0fff;
      const h = [variationDataSize, idx, flags];
      if (flags & 0x8000) { h[4] = readF2dot14Vec(p, axisCount); p += axisCount * 2; } // EMBEDDED_PEAK_TUPLE
      if (flags & 0x4000) {                                                            // INTERMEDIATE_REGION
        h[3] = readF2dot14Vec(p, axisCount); p += axisCount * 2;
        h[5] = readF2dot14Vec(p, axisCount); p += axisCount * 2;
      }
      headers.push(h);
    }

    const tuples = [];
    out.push(tuples);
    p = glyphBase + dataStart;
    let sharedPoints = [];
    if (hasSharedPoints) {
      const r = readPackedPoints(p);
      sharedPoints = r[0]; p = r[1];
    }
    for (let t = 0; t < tupleCount; t++) {
      const h = headers[t];
      const dataEnd = p + h[0];
      let points = sharedPoints;
      if (h[2] & 0x2000) { // PRIVATE_POINT_NUMBERS
        const r = readPackedPoints(p);
        points = r[0]; p = r[1];
      }
      const deltas = [];
      while (p < dataEnd) {
        const ctrl = b[p++];
        const runLen = (ctrl & 0x3f) + 1;
        if (ctrl & 0x80) {
          for (let k = 0; k < runLen; k++) deltas.push(0);
        } else if (ctrl & 0x40) {
          for (let k = 0; k < runLen; k++) deltas.push(i16(b, p + k * 2));
          p += runLen * 2;
        } else {
          for (let k = 0; k < runLen; k++) deltas.push(i8(b, p + k));
          p += runLen;
        }
      }
      const idx = h[1];
      const region = [
        h[3] || sharedMin[idx],
        h[4] || sharedTuples[idx],
        h[5] || sharedMax[idx],
      ];
      tuples.push([region, deltas, points.length ? points : null]);
    }
  }
  return out;
}

// IUP (Interpolate Untouched Points): expands sparse `deltas` over sorted `touched` indices
// to full per-point deltas using un-varied base coordinates (`baseX`, `baseY`) per contour.
function inferDeltas(deltas, touched, baseX, baseY, endPts) {
  const numPoints = baseX.length;
  const merged = new Array(numPoints * 2 + 8).fill(0);
  const T = touched.length;
  for (let i = 0; i < numPoints; i++) {
    const ti = touched.indexOf(i);
    if (ti !== -1) {
      merged[i] = deltas[ti];
      merged[numPoints + 4 + i] = deltas[T + ti];
      continue;
    }
    let c = 0;
    while (endPts[c] < i) c++;
    const lo = c ? endPts[c - 1] + 1 : 0;
    const hi = endPts[c];
    // Find nearest touched points before/after i within contour [lo..hi], wrapping around ends.
    let first = -1, last = -1, prev = -1, next = -1;
    for (let k = 0; k < T; k++) {
      const tp = touched[k];
      if (tp < lo || tp > hi || tp >= numPoints) continue;
      if (first < 0) first = k;
      last = k;
      if (tp < i) prev = k;
      else if (next < 0) next = k;
    }
    if (first < 0) continue; // untouched contour → deltas stay 0
    if (prev < 0) prev = last;
    if (next < 0) next = first;
    for (let axis = 0; axis < 2; axis++) {
      const coords = axis ? baseY : baseX;
      const off = axis * T;
      const a = coords[touched[prev]];
      const b = coords[touched[next]];
      const v = coords[i];
      const da = deltas[off + prev];
      const db = deltas[off + next];
      let d;
      if (a === b)                  d = da === db ? da : 0;
      else if (v <= Math.min(a, b)) d = a < b ? da : db;
      else if (v >= Math.max(a, b)) d = a < b ? db : da;
      else { const t = (v - a) / (b - a); d = t * db + (1 - t) * da; }
      merged[axis ? numPoints + 4 + i : i] = d;
    }
  }
  return merged;
}

// ───────────── recursive glyph builder (simple + composites) ─────────────
function buildGlyph(gid, font, out, normCoords) {
  let g = font._gl[gid];
  if (g === undefined) g = font._gl[gid] = parseGlyfEntry(font._data, font.loca, font._goff, gid);
  if (!g) return;

  if (g.noc > 0) {
    let xs = g.xs, ys = g.ys;
    if (font.fvar && normCoords) {
      xs = xs.slice(); ys = ys.slice();
      const tuples = font.gvar?.[gid];
      if (tuples) for (let i = 0; i < tuples.length; i++) {
        const s = regionScalar(tuples[i][0], normCoords);
        if (s < 1e-9) continue;
        let deltas = tuples[i][1];
        const points = tuples[i][2];
        if (points) {
          // Always interpolate against un-varied base coords (g.xs, g.ys) before caching.
          deltas = tuples[i][1] = inferDeltas(deltas, points, g.xs, g.ys, g.ep);
          tuples[i][2] = null;
        }
        if (deltas.length === xs.length * 2 + 8) {
          for (let k = 0; k < xs.length; k++) {
            xs[k] += s * deltas[k];
            ys[k] += s * deltas[k + xs.length + 4];
          }
        }
      }
    }
    // Emit opcodes per contour (implied on-curve midpoints between adjacent off-curve points)
    for (let c = 0; c < g.noc; c++) {
      const start = c ? g.ep[c - 1] + 1 : 0;
      const end = g.ep[c];
      for (let i = start; i <= end; i++) {
        const prev = i === start ? end : i - 1;
        const next = i === end ? start : i + 1;
        const onCurve = g.fl[i] & 1;
        const prevOn = g.fl[prev] & 1;
        const x = xs[i], y = ys[i];
        if (i === start) {
          if (onCurve && !prevOn) { out.push(0, x, y); continue; }
          out.push(0,
            prevOn ? xs[prev] : ((xs[prev] + x) * 0.5) | 0,
            prevOn ? ys[prev] : ((ys[prev] + y) * 0.5) | 0);
        }
        if (onCurve) {
          if (prevOn) out.push(1, x, y);
        } else {
          const nextOn = g.fl[next] & 1;
          out.push(2, x, y,
            nextOn ? xs[next] : ((x + xs[next]) * 0.5) | 0,
            nextOn ? ys[next] : ((y + ys[next]) * 0.5) | 0);
        }
      }
      out.push(3);
    }
  } else {
    const parts = g.parts;
    const dx = new Array(parts.length).fill(0);
    const dy = new Array(parts.length).fill(0);
    if (font.fvar && normCoords) {
      const tuples = font.gvar?.[gid];
      if (tuples) for (let i = 0; i < tuples.length; i++) {
        const s = regionScalar(tuples[i][0], normCoords);
        if (s < 1e-6) continue;
        const deltas = tuples[i][1];
        const points = tuples[i][2];
        if (points) {
          for (let k = 0; k < points.length; k++) {
            const idx = points[k];
            if (idx < parts.length) {
              dx[idx] += s * deltas[k];
              dy[idx] += s * deltas[points.length + k];
            }
          }
        } else if (deltas.length >= parts.length * 2 + 8) {
          for (let k = 0; k < parts.length; k++) {
            dx[k] += s * deltas[k];
            dy[k] += s * deltas[k + parts.length + 4];
          }
        }
      }
    }
    for (let i = 0; i < parts.length; i++) {
      const sub = [];
      const part = parts[i];
      buildGlyph(part[0], font, sub, normCoords);
      const m11 = part[1], m12 = part[2], m21 = part[3], m22 = part[4];
      const tx = part[5] + dx[i], ty = part[6] + dy[i];
      for (let k = 0; k < sub.length;) {
        const op = sub[k];
        if (op === 3)    { out.push(3); k++; }
        else if (op < 2) { out.push(op, sub[k + 1] * m11 + sub[k + 2] * m21 + tx, sub[k + 1] * m12 + sub[k + 2] * m22 + ty); k += 3; }
        else             { out.push(2,
          sub[k + 1] * m11 + sub[k + 2] * m21 + tx, sub[k + 1] * m12 + sub[k + 2] * m22 + ty,
          sub[k + 3] * m11 + sub[k + 4] * m21 + tx, sub[k + 3] * m12 + sub[k + 4] * m22 + ty); k += 5; }
      }
    }
  }
}

function getGlyph(font, gid, normCoords) {
  const out = [];
  buildGlyph(gid, font, out, normCoords);
  return out;
}

// ───────────── entry points ─────────────
export function parseTTF(buffer) {
  const data = toBytes(buffer);
  const { tables } = readSfntDirectory(data);
  if (!tables.head || !tables.glyf) throw new Error("TTF: missing required head/glyf tables");
  const font = { _data: data, _ix: 0, _gl: {} };

  let t;
  font.head = parseHead(data, tables.head[0]);
  if ((t = tables.maxp)) font._nG = parseMaxp(data, t[0]);
  if ((t = tables.hhea)) font.hhea = parseHhea(data, t[0]);
  if ((t = tables.hmtx)) font.hmtx = parseHmtx(data, t[0], font.hhea.nHM, font._nG);
  if ((t = tables.loca)) {
    const out = [], n = font._nG + 1;
    if (font.head.locFmt) for (let i = 0; i < n; i++) out.push(u32(data, t[0] + (i << 2)));
    else                  for (let i = 0; i < n; i++) out.push(u16(data, t[0] + (i << 1)) << 1);
    font.loca = out;
  }
  if ((t = tables.cmap)) font.cmap = parseCmap(data, t[0], t[1]);
  if ((t = tables.kern)) font.kern = parseKern(data, t[0]);
  font._goff = tables.glyf[0];
  if ((t = tables.fvar)) font.fvar = parseFvar(data, t[0]);
  if ((t = tables.avar)) font.avar = parseAvar(data, t[0]);
  if ((t = tables.gvar)) font.gvar = parseGvar(data, t[0]);
  if ((t = tables.HVAR)) font.HVAR = parseHVAR(data, t[0]);

  return makeFont(font, getGlyph);
}

export const loadTTF = url => fetch(url).then(r => r.arrayBuffer()).then(parseTTF);

export default class TTFFontParser {
  load = loadTTF;
  loadFromBuffer = parseTTF;
}
