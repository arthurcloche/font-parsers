// WOFF2 parser — brotli decode + glyf/loca/hmtx transform reconstruction → SFNT → ttf.mjs or otf.mjs.
//
// Exports:
//   decompressWOFF2(buffer, opts?)   ArrayBuffer | Uint8Array → Promise<{ flavor: 'ttf'|'otf', sfnt: ArrayBuffer }>
//   parseWOFF2(buffer, opts?)        ArrayBuffer | Uint8Array → Promise<Font>
//   loadWOFF2(url, opts?)            url → Promise<Font>
//   default class WOFF2FontParser    { load(url, opts?), loadFromBuffer(buffer, opts?) }
//
// Brotli decoder resolution order (`opts.brotli`):
//   1. opts.brotli(Uint8Array) → Uint8Array | Promise<Uint8Array>  (required in browsers)
//   2. DecompressionStream('brotli')                               (Node 24+; not in browsers yet)
//   3. node:zlib.brotliDecompressSync                              (older Node)
//   4. rejects with an actionable Error (underlying cause on `.cause`)

import { toBytes, u16, i16, u32, inflate, buildSfnt } from "./_common.mjs";

const WOFF2_SIG  = 0x774f4632; // "wOF2"
const OTF_FLAVOR = 0x4f54544f; // "OTTO"

// WOFF2 known table tags (index 0..62; 63 = literal 4-byte tag follows).
const KNOWN_TAGS = [
  "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post",
  "cvt ", "fpgm", "glyf", "loca", "prep", "CFF ", "VORG", "EBDT",
  "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT", "VDMX", "vhea",
  "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC", "JSTF", "MATH",
  "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar",
  "bdat", "bloc", "bsln", "cvar", "fdsc", "feat", "fmtx", "fvar",
  "gvar", "hsty", "just", "lcar", "mort", "morx", "opbd", "prop",
  "trak", "Zapf", "Silf", "Glat", "Gloc", "Feat", "Sill",
];

// ───────────── platform brotli ─────────────
// Dynamic Function avoids static bundler resolution of node:zlib in browser builds.
const loadNodeZlib = () =>
  process.getBuiltinModule?.("node:zlib") ?? new Function("return import('node:zlib')")();

async function brotliDecompress(bytes, custom) {
  if (custom) return custom(bytes);
  let cause;
  try { return await inflate(bytes, "brotli"); } catch (e) { cause = e; }
  if (typeof process !== "undefined" && process.versions?.node) {
    const { brotliDecompressSync } = await loadNodeZlib();
    return brotliDecompressSync(bytes);
  }
  throw new Error(
    "WOFF2: no brotli decoder available here. Pass `{ brotli: bytes => Uint8Array }` to parseWOFF2()",
    { cause }
  );
}

// ───────────── varint stream reader ─────────────
class Reader {
  constructor(b, off = 0) { this.b = b; this.p = off; }
  u8()  { return this.b[this.p++]; }
  u16() { const v = u16(this.b, this.p); this.p += 2; return v; }
  u32() { const v = u32(this.b, this.p); this.p += 4; return v; }
  base128() { // 1–5 bytes, MSB = continuation, 7 bits/byte (big-endian)
    let v = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.b[this.p++];
      v = (v << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) return v >>> 0;
    }
    throw new Error("WOFF2: UIntBase128 too long");
  }
  u255_16() { // 255UInt16 (1–3 bytes)
    const c = this.b[this.p++];
    if (c === 253)      { const v = u16(this.b, this.p); this.p += 2; return v; }
    else if (c === 254) return this.b[this.p++] + 506;
    else if (c === 255) return this.b[this.p++] + 253;
    return c;
  }
}

// ───────────── WOFF2 §5.2 coordinate triplet decoding ─────────────
// Flag `f` (0..127, bit 7 onCurve stripped): bit 0 = dx sign (or dy for 0..9), bit 1 = dy sign.
const sgn = (f, k, v) => (f >> k & 1 ? v : -v);
function readTriplet(gS, f) {
  const { b, p } = gS;
  let n = 1, dx = 0, dy = 0;
  if (f < 10) dy = sgn(f, 0, ((f & 14) << 7) + b[p]);
  else if (f < 20) dx = sgn(f, 0, (((f - 10) & 14) << 7) + b[p]);
  else if (f < 84) {
    const k = f - 20;
    dx = sgn(f, 0, 1 + (k & 48) + (b[p] >> 4));
    dy = sgn(f, 1, 1 + ((k & 12) << 2) + (b[p] & 15));
  } else if (f < 120) {
    const k = f - 84;
    n = 2;
    dx = sgn(f, 0, 1 + ((k / 12 | 0) << 8) + b[p]);
    dy = sgn(f, 1, 1 + ((k % 12 >> 2) << 8) + b[p + 1]);
  } else if (f < 124) {
    n = 3;
    dx = sgn(f, 0, (b[p] << 4) + (b[p + 1] >> 4));
    dy = sgn(f, 1, ((b[p + 1] & 15) << 8) + b[p + 2]);
  } else {
    n = 4;
    dx = sgn(f, 0, (b[p] << 8) + b[p + 1]);
    dy = sgn(f, 1, (b[p + 2] << 8) + b[p + 3]);
  }
  gS.p += n;
  return [dx, dy];
}

// ───────────── WOFF2 §5.1 glyf/loca transform reconstruction ─────────────
function reconstructGlyf(transformed) {
  const r = new Reader(transformed);
  r.u16(); r.u16(); // reserved, optionFlags (OVERLAP_SIMPLE_BITMAP lives after instructionStream)
  const numGlyphs     = r.u16();
  const indexFormat   = r.u16();
  const nContourSize  = r.u32();
  const nPointsSize   = r.u32();
  const flagSize      = r.u32();
  const glyphSize     = r.u32();
  const compositeSize = r.u32();
  const bboxSize      = r.u32();
  const instrSize     = r.u32();

  let p = r.p;
  const nContourStream    = transformed.subarray(p, p + nContourSize);  p += nContourSize;
  const nPointsStream     = transformed.subarray(p, p + nPointsSize);   p += nPointsSize;
  const flagStream        = transformed.subarray(p, p + flagSize);      p += flagSize;
  const glyphStream       = transformed.subarray(p, p + glyphSize);     p += glyphSize;
  const compositeStream   = transformed.subarray(p, p + compositeSize); p += compositeSize;
  const bboxBitmapSize    = ((numGlyphs + 31) >>> 5) * 4;
  const bboxBitmap        = transformed.subarray(p, p + bboxBitmapSize); p += bboxBitmapSize;
  const bboxStream        = transformed.subarray(p, p + bboxSize - bboxBitmapSize); p += bboxSize - bboxBitmapSize;
  const instructionStream = transformed.subarray(p, p + instrSize);

  const nP = new Reader(nPointsStream);
  const gS = new Reader(glyphStream);
  const cS = new Reader(compositeStream);
  let flagP = 0, instrP = 0, bboxP = 0;

  const glyphBytes = [];
  const xMins = new Int16Array(numGlyphs);

  for (let gid = 0; gid < numGlyphs; gid++) {
    const nContours = i16(nContourStream, gid * 2);
    const hasBbox = (bboxBitmap[gid >>> 3] >> (7 - (gid & 7))) & 1;

    if (nContours === 0) {
      if (hasBbox) bboxP += 8;
      glyphBytes.push(new Uint8Array(0));
      continue;
    }

    if (nContours > 0) {
      const endPts = new Uint16Array(nContours);
      let totalPts = 0;
      for (let c = 0; c < nContours; c++) {
        totalPts += nP.u255_16();
        endPts[c] = totalPts - 1;
      }
      const flagsRaw = flagStream.subarray(flagP, flagP + totalPts);
      flagP += totalPts;

      const xs = new Int16Array(totalPts);
      const ys = new Int16Array(totalPts);
      const ttfFlags = new Uint8Array(totalPts);
      for (let i = 0; i < totalPts; i++) {
        const f = flagsRaw[i];
        const [dx, dy] = readTriplet(gS, f & 0x7f);
        xs[i] = dx; ys[i] = dy;
        ttfFlags[i] = (f & 0x80) === 0 ? 1 : 0;
      }
      const instLen = gS.u255_16();
      const instr = instructionStream.subarray(instrP, instrP + instLen);
      instrP += instLen;

      const entry = buildSimpleGlyph(
        nContours, endPts, ttfFlags, xs, ys, instLen, instr,
        hasBbox ? bboxStream.subarray(bboxP, bboxP + 8) : null,
      );
      xMins[gid] = i16(entry, 2);
      glyphBytes.push(entry);
      if (hasBbox) bboxP += 8;
    } else {
      const startP = cS.p;
      let haveInstructions = false;
      while (true) {
        const flags = u16(cS.b, cS.p); cS.p += 4; // flags + glyphIndex
        cS.p += (flags & 0x0001) ? 4 : 2;
        if      (flags & 0x0008) cS.p += 2;
        else if (flags & 0x0040) cS.p += 4;
        else if (flags & 0x0080) cS.p += 8;
        if (flags & 0x0100) haveInstructions = true;
        if (!(flags & 0x0020)) break;
      }
      const compEnd = cS.p;
      let compInstrLen = 0, compInstrBytes = null;
      if (haveInstructions) {
        compInstrLen = gS.u255_16();
        compInstrBytes = instructionStream.subarray(instrP, instrP + compInstrLen);
        instrP += compInstrLen;
      }
      const entry = buildCompositeGlyph(
        compositeStream.subarray(startP, compEnd),
        compInstrLen, compInstrBytes,
        hasBbox ? bboxStream.subarray(bboxP, bboxP + 8) : null,
      );
      xMins[gid] = i16(entry, 2);
      glyphBytes.push(entry);
      if (hasBbox) bboxP += 8;
    }
  }

  // Pack glyphs with 4-byte alignment; promote 16-bit loca → 32-bit if 16-bit deltas pushed glyf > 131,070 B.
  let totalLen = 0;
  const offsets = new Array(numGlyphs + 1);
  for (let i = 0; i < numGlyphs; i++) {
    offsets[i] = totalLen;
    totalLen += (glyphBytes[i].length + 3) & ~3;
  }
  offsets[numGlyphs] = totalLen;
  const glyf = new Uint8Array(totalLen);
  for (let i = 0; i < numGlyphs; i++) glyf.set(glyphBytes[i], offsets[i]);

  const actualFmt = indexFormat === 0 && totalLen > 0x1fffe ? 1 : indexFormat;
  let loca;
  if (actualFmt === 0) {
    loca = new Uint8Array((numGlyphs + 1) * 2);
    for (let i = 0; i <= numGlyphs; i++) {
      const v = offsets[i] >>> 1;
      loca[i * 2] = (v >>> 8) & 0xff;
      loca[i * 2 + 1] = v & 0xff;
    }
  } else {
    loca = new Uint8Array((numGlyphs + 1) * 4);
    for (let i = 0; i <= numGlyphs; i++) {
      const v = offsets[i];
      loca[i * 4]     = (v >>> 24) & 0xff;
      loca[i * 4 + 1] = (v >>> 16) & 0xff;
      loca[i * 4 + 2] = (v >>> 8)  & 0xff;
      loca[i * 4 + 3] =  v         & 0xff;
    }
  }
  return { glyf, loca, indexFormat: actualFmt, xMins };
}

// ───────────── SFNT glyf entry writers ─────────────
// Writes uncompressed flags + 16-bit signed deltas (simple, valid TTF; loca promotion handles size growth).
function buildSimpleGlyph(nContours, endPts, flags, xs, ys, instLen, instr, bboxBytes) {
  let xMin, yMin, xMax, yMax;
  if (bboxBytes) {
    xMin = i16(bboxBytes, 0); yMin = i16(bboxBytes, 2);
    xMax = i16(bboxBytes, 4); yMax = i16(bboxBytes, 6);
  } else if (xs.length === 0) {
    xMin = yMin = xMax = yMax = 0;
  } else {
    let acc = 0; xMin = +Infinity; xMax = -Infinity;
    for (let i = 0; i < xs.length; i++) { acc += xs[i]; if (acc < xMin) xMin = acc; if (acc > xMax) xMax = acc; }
    acc = 0; yMin = +Infinity; yMax = -Infinity;
    for (let i = 0; i < ys.length; i++) { acc += ys[i]; if (acc < yMin) yMin = acc; if (acc > yMax) yMax = acc; }
  }

  const total = xs.length;
  const out = new Uint8Array(12 + nContours * 2 + instLen + total * 5);
  let p = 0;
  const wI16 = v => { out[p++] = (v >>> 8) & 0xff; out[p++] = v & 0xff; };
  wI16(nContours); wI16(xMin); wI16(yMin); wI16(xMax); wI16(yMax);
  for (let i = 0; i < nContours; i++) wI16(endPts[i]);
  wI16(instLen);
  if (instLen) { out.set(instr, p); p += instLen; }
  for (let i = 0; i < total; i++) out[p++] = flags[i] & 1;
  for (let i = 0; i < total; i++) wI16(xs[i] & 0xffff);
  for (let i = 0; i < total; i++) wI16(ys[i] & 0xffff);
  return out;
}

function buildCompositeGlyph(componentBytes, instLen, instrBytes, bboxBytes) {
  const xMin = bboxBytes ? i16(bboxBytes, 0) : 0;
  const yMin = bboxBytes ? i16(bboxBytes, 2) : 0;
  const xMax = bboxBytes ? i16(bboxBytes, 4) : 0;
  const yMax = bboxBytes ? i16(bboxBytes, 6) : 0;
  const out = new Uint8Array(10 + componentBytes.length + (instLen ? 2 + instLen : 0));
  let p = 0;
  const wI16 = v => { out[p++] = (v >>> 8) & 0xff; out[p++] = v & 0xff; };
  wI16(-1); wI16(xMin); wI16(yMin); wI16(xMax); wI16(yMax);
  out.set(componentBytes, p); p += componentBytes.length;
  if (instLen) { wI16(instLen); out.set(instrBytes, p); }
  return out;
}

// ───────────── WOFF2 → SFNT ─────────────
export async function decompressWOFF2(buffer, opts = {}) {
  const b = toBytes(buffer);
  if (u32(b, 0) !== WOFF2_SIG) throw new Error("WOFF2: bad signature");
  const flavorRaw = u32(b, 4);
  const numTables = u16(b, 12);
  const totalCompressedSize = u32(b, 20);

  const r = new Reader(b, 48);
  const dir = [];
  for (let i = 0; i < numTables; i++) {
    const flags = r.u8();
    const tagIdx = flags & 0x3f;
    const tag = tagIdx === 0x3f
      ? String.fromCharCode(r.u8(), r.u8(), r.u8(), r.u8())
      : KNOWN_TAGS[tagIdx];
    const transformVersion = (flags >> 6) & 0x3;
    const origLen = r.base128();
    // Spec quirk: for glyf/loca, transformVersion 0 = transformed and 3 = identity;
    // for all other tables (e.g. hmtx), 0 = identity and non-zero = transformed.
    const transformed = (tag === "glyf" || tag === "loca")
      ? transformVersion === 0
      : transformVersion !== 0;
    const transLen = transformed ? r.base128() : origLen;
    dir.push({ tag, origLen, transLen, transformed });
  }

  const decompressed = await brotliDecompress(b.subarray(r.p, r.p + totalCompressedSize), opts.brotli);

  const rawTables = {};
  let cursor = 0;
  for (const e of dir) {
    rawTables[e.tag] = { data: decompressed.subarray(cursor, cursor + e.transLen), transformed: e.transformed };
    cursor += e.transLen;
  }

  // Reconstruct glyf + loca (and keep head.indexToLocFormat in sync if loca was promoted to 32-bit)
  let xMins = null;
  if (rawTables.glyf?.transformed) {
    const rec = reconstructGlyf(rawTables.glyf.data);
    xMins = rec.xMins;
    rawTables.glyf = { data: rec.glyf, transformed: false };
    rawTables.loca = { data: rec.loca, transformed: false };
    if (rec.indexFormat === 1 && rawTables.head && i16(rawTables.head.data, 50) === 0) {
      const head = new Uint8Array(rawTables.head.data);
      head[50] = 0; head[51] = 1;
      rawTables.head = { data: head, transformed: false };
    }
  } else if (rawTables.loca?.transformed) {
    rawTables.loca = { ...rawTables.loca, transformed: false };
  }

  // Reconstruct transformed hmtx (WOFF2 §5.4): bit 0 = proportional lsb omitted, bit 1 = monospace lsb omitted
  if (rawTables.hmtx?.transformed && rawTables.hhea && rawTables.maxp) {
    const src = rawTables.hmtx.data;
    const nHM = u16(rawTables.hhea.data, 34);
    const nG = u16(rawTables.maxp.data, 4);
    const hmtx = new Uint8Array(nHM * 4 + Math.max(0, nG - nHM) * 2);
    const flags = src[0];
    let sp = 1;
    for (let i = 0; i < nHM; i++) { hmtx[i * 4] = src[sp++]; hmtx[i * 4 + 1] = src[sp++]; }
    for (let i = 0; i < nHM; i++) {
      const v = (flags & 1) ? (xMins?.[i] ?? 0) : ((src[sp++] << 8) | src[sp++]);
      hmtx[i * 4 + 2] = (v >>> 8) & 0xff;
      hmtx[i * 4 + 3] = v & 0xff;
    }
    for (let i = nHM; i < nG; i++) {
      const v = (flags & 2) ? (xMins?.[i] ?? 0) : ((src[sp++] << 8) | src[sp++]);
      const o = nHM * 4 + (i - nHM) * 2;
      hmtx[o] = (v >>> 8) & 0xff;
      hmtx[o + 1] = v & 0xff;
    }
    rawTables.hmtx = { data: hmtx, transformed: false };
  }

  const tables = Object.entries(rawTables).map(([tag, t]) => ({ tag, data: t.data }));
  return {
    flavor: flavorRaw === OTF_FLAVOR ? "otf" : "ttf",
    sfnt: buildSfnt(flavorRaw, tables),
  };
}

export async function parseWOFF2(buffer, opts = {}) {
  const { flavor, sfnt } = await decompressWOFF2(buffer, opts);
  return flavor === "otf"
    ? (await import("./otf.mjs")).parseOTF(sfnt)
    : (await import("./ttf.mjs")).parseTTF(sfnt);
}

export const loadWOFF2 = (url, opts) =>
  fetch(url).then(r => r.arrayBuffer()).then(b => parseWOFF2(b, opts));

export default class WOFF2FontParser {
  load = loadWOFF2;
  loadFromBuffer = parseWOFF2;
}
