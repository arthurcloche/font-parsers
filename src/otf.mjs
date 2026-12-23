// OpenType / CFF v1 (OTF) parser — Type 2 charstrings (including CID-keyed fonts).
//
// Exports:
//   parseOTF(buffer)              ArrayBuffer | Uint8Array → Font (sync)
//   loadOTF(url)                  url → Promise<Font>
//   default class OTFFontParser   { load(url), loadFromBuffer(buffer) }
//
// Emits true cubic curves (opcode 4) into the shared path stream (see _common.mjs).
// Scope: static CFF v1 only; CFF2 (variable OpenType-CFF) throws. No GSUB/GPOS, no custom FontMatrix.

import {
  toBytes, u16, i16, i32,
  parseCmap, parseHead, parseHhea, parseMaxp, parseHmtx, parseKern,
  makeFont, readSfntDirectory,
} from "./_common.mjs";

// ───────────── CFF INDEX & DICT readers ─────────────
// Returns [items: Uint8Array[], endOffset]. Offsets in an INDEX are 1-based relative to p - 1.
function readIndex(b, off) {
  const count = u16(b, off);
  if (count === 0) return [[], off + 2];
  const offSize = b[off + 2];
  let p = off + 3;
  const offs = new Array(count + 1);
  for (let i = 0; i <= count; i++) {
    let v = 0;
    for (let k = 0; k < offSize; k++) v = (v << 8) | b[p++];
    offs[i] = v;
  }
  const dataStart = p - 1;
  const items = [];
  for (let i = 0; i < count; i++) items.push(b.subarray(dataStart + offs[i], dataStart + offs[i + 1]));
  return [items, dataStart + offs[count]];
}

// Walks CFF DICT operand/operator pairs → { opcode: number[] }. Two-byte ops (12 N) map to 1200 + N.
function readDict(b) {
  const out = {}, stack = [];
  let p = 0;
  while (p < b.length) {
    const v = b[p++];
    if (v <= 21) {
      const op = v === 12 ? 1200 + b[p++] : v;
      out[op] = stack.slice();
      stack.length = 0;
    } else if (v === 28) {
      stack.push(i16(b, p)); p += 2;
    } else if (v === 29) {
      stack.push(i32(b, p)); p += 4;
    } else if (v === 30) {
      let s = "";
      outer: while (p < b.length) {
        const byte = b[p++];
        for (const nib of [byte >> 4, byte & 0xf]) {
          if (nib < 10) s += nib;
          else if (nib === 10) s += ".";
          else if (nib === 11) s += "E";
          else if (nib === 12) s += "E-";
          else if (nib === 14) s += "-";
          else if (nib === 15) break outer;
        }
      }
      stack.push(parseFloat(s));
    } else if (v >= 32 && v <= 246)  stack.push(v - 139);
    else if (v >= 247 && v <= 250)   stack.push((v - 247) * 256 + b[p++] + 108);
    else if (v >= 251 && v <= 254)   stack.push(-(v - 251) * 256 - b[p++] - 108);
    else throw new Error("CFF DICT: invalid byte " + v);
  }
  return out;
}

// ───────────── CFF table parse ─────────────
function parseCFF(b, off) {
  const readLocalSubrs = (dict) => {
    if (!dict[18]) return [];
    const [privSize, privOff] = dict[18];
    const privDict = readDict(b.subarray(off + privOff, off + privOff + privSize));
    return privDict[19] != null ? readIndex(b, off + privOff + privDict[19][0])[0] : [];
  };

  let p = off + b[off + 2];                      // skip header
  p = readIndex(b, p)[1];                        // Name INDEX
  const [topDictData, afterTop] = readIndex(b, p); p = afterTop;
  if (!topDictData.length) throw new Error("CFF: empty Top DICT");
  const topDict = readDict(topDictData[0]);
  p = readIndex(b, p)[1];                        // String INDEX
  const [gsubrs] = readIndex(b, p);              // Global Subrs INDEX

  const csOff = topDict[17]?.[0];
  if (csOff == null) throw new Error("CFF: no CharStrings");
  const [charStrings] = readIndex(b, off + csOff);
  const lsubrs = readLocalSubrs(topDict);

  // CID-keyed fonts route per-glyph local subrs via FDSelect → FDArray
  let fdSelect = null, fdArray = null;
  if (topDict[1236] && topDict[1237]) {
    const [fdArrIdx] = readIndex(b, off + topDict[1236][0]);
    fdArray = fdArrIdx.map(bytes => ({ lsub: readLocalSubrs(readDict(bytes)) }));
    fdSelect = parseFDSelect(b, off + topDict[1237][0], charStrings.length);
  }
  return { charStrings, gsubrs, lsubrs, fdSelect, fdArray };
}

function parseFDSelect(b, off, nGlyphs) {
  const fmt = b[off];
  if (fmt === 0) return b.subarray(off + 1, off + 1 + nGlyphs);
  const out = new Uint8Array(nGlyphs);
  if (fmt === 3) {
    let p = off + 1;
    const nRanges = u16(b, p); p += 2;
    let prevFirst = u16(b, p), prevFD = b[p + 2]; p += 3;
    for (let r = 1; r <= nRanges; r++) {
      const nextFirst = u16(b, p), nextFD = r < nRanges ? b[p + 2] : 0;
      for (let g = prevFirst; g < nextFirst; g++) out[g] = prevFD;
      prevFirst = nextFirst; prevFD = nextFD; p += r < nRanges ? 3 : 2;
    }
  }
  return out;
}

// ───────────── Type 2 charstring interpreter ─────────────
// Emits 0=moveTo, 1=lineTo, 3=closePath, 4=bezierCurveTo (true CFF cubics).
const subrBias = n => n < 1240 ? 107 : n < 33900 ? 1131 : 32768;

function execCharString(cs, gsubrs, lsubrs, out) {
  const stack = [];
  let x = 0, y = 0, stems = 0, widthRead = false, pathOpen = false, depth = 0;
  const MAX_DEPTH = 12; // Type 2 allows up to 10 nested subr calls (+1 for root charstring)
  const gBias = subrBias(gsubrs.length);
  const lBias = subrBias(lsubrs.length);

  const cubic = (x1, y1, x2, y2, x3, y3) => out.push(4, x1, y1, x2, y2, x3, y3);
  const moveStart = () => { if (pathOpen) out.push(3); out.push(0, x, y); pathOpen = true; };

  // First stack-clearing op may carry an extra leading width delta:
  //   parity = 0 for even-arg ops (stems, masks, rmoveto, endchar) → width present if odd
  //   parity = 1 for 1-arg ops (hmoveto, vmoveto)                  → width present if even (> 1)
  function dropWidth(parity = 0) {
    if (!widthRead) {
      widthRead = true;
      if (stack.length > parity && (stack.length & 1) !== parity) stack.shift();
    }
  }

  function exec(bytes) {
    if (++depth > MAX_DEPTH) throw new Error("CFF: subr recursion too deep");
    let p = 0;
    while (p < bytes.length) {
      const v = bytes[p++];
      if (v >= 32) {
        if (v <= 246)      stack.push(v - 139);
        else if (v <= 250) stack.push((v - 247) * 256 + bytes[p++] + 108);
        else if (v <= 254) stack.push(-(v - 251) * 256 - bytes[p++] - 108);
        else               { stack.push(i32(bytes, p) / 65536); p += 4; } // 255 = 16.16 Fixed
        continue;
      }
      if (v === 28) { stack.push(i16(bytes, p)); p += 2; continue; }
      const op = v === 12 ? 1200 + bytes[p++] : v;
      switch (op) {
        case 1: case 3: case 18: case 23: // hstem, vstem, hstemhm, vstemhm
          dropWidth();
          stems += stack.length >> 1;
          stack.length = 0; break;
        case 19: case 20: // hintmask, cntrmask
          dropWidth();
          stems += stack.length >> 1;
          stack.length = 0;
          p += (stems + 7) >> 3;
          break;
        case 21: // rmoveto
          dropWidth();
          x += stack[0]; y += stack[1];
          moveStart(); stack.length = 0; break;
        case 22: // hmoveto
          dropWidth(1);
          x += stack[0];
          moveStart(); stack.length = 0; break;
        case 4: // vmoveto
          dropWidth(1);
          y += stack[0];
          moveStart(); stack.length = 0; break;
        case 5: // rlineto
          for (let i = 0; i + 1 < stack.length; i += 2) {
            x += stack[i]; y += stack[i + 1];
            out.push(1, x, y);
          }
          stack.length = 0; break;
        case 6: case 7: { // hlineto, vlineto (alternating axes)
          let horiz = op === 6;
          for (let i = 0; i < stack.length; i++) {
            if (horiz) x += stack[i]; else y += stack[i];
            out.push(1, x, y); horiz = !horiz;
          }
          stack.length = 0; break;
        }
        case 8: // rrcurveto
          for (let i = 0; i + 5 < stack.length; i += 6) {
            const x1 = x + stack[i], y1 = y + stack[i + 1];
            const x2 = x1 + stack[i + 2], y2 = y1 + stack[i + 3];
            const x3 = x2 + stack[i + 4], y3 = y2 + stack[i + 5];
            cubic(x1, y1, x2, y2, x3, y3);
            x = x3; y = y3;
          }
          stack.length = 0; break;
        case 24: { // rcurveline
          let i = 0;
          while (i + 5 < stack.length - 2) {
            const x1 = x + stack[i], y1 = y + stack[i + 1];
            const x2 = x1 + stack[i + 2], y2 = y1 + stack[i + 3];
            const x3 = x2 + stack[i + 4], y3 = y2 + stack[i + 5];
            cubic(x1, y1, x2, y2, x3, y3);
            x = x3; y = y3; i += 6;
          }
          x += stack[i]; y += stack[i + 1];
          out.push(1, x, y);
          stack.length = 0; break;
        }
        case 25: { // rlinecurve
          let i = 0;
          while (i + 1 < stack.length - 6) {
            x += stack[i]; y += stack[i + 1];
            out.push(1, x, y); i += 2;
          }
          const x1 = x + stack[i], y1 = y + stack[i + 1];
          const x2 = x1 + stack[i + 2], y2 = y1 + stack[i + 3];
          const x3 = x2 + stack[i + 4], y3 = y2 + stack[i + 5];
          cubic(x1, y1, x2, y2, x3, y3);
          x = x3; y = y3;
          stack.length = 0; break;
        }
        case 27: { // hhcurveto
          let i = 0;
          if (stack.length & 1) { y += stack[0]; i = 1; }
          for (; i + 3 < stack.length; i += 4) {
            const x1 = x + stack[i], y1 = y;
            const x2 = x1 + stack[i + 1], y2 = y1 + stack[i + 2];
            const x3 = x2 + stack[i + 3], y3 = y2;
            cubic(x1, y1, x2, y2, x3, y3);
            x = x3; y = y3;
          }
          stack.length = 0; break;
        }
        case 26: { // vvcurveto
          let i = 0;
          if (stack.length & 1) { x += stack[0]; i = 1; }
          for (; i + 3 < stack.length; i += 4) {
            const x1 = x, y1 = y + stack[i];
            const x2 = x1 + stack[i + 1], y2 = y1 + stack[i + 2];
            const x3 = x2, y3 = y2 + stack[i + 3];
            cubic(x1, y1, x2, y2, x3, y3);
            x = x3; y = y3;
          }
          stack.length = 0; break;
        }
        case 30: case 31: { // vhcurveto, hvcurveto
          let i = 0, horizFirst = op === 31;
          while (i + 3 < stack.length) {
            const last = i + 4 === stack.length || i + 5 === stack.length;
            const df = i + 5 === stack.length ? stack[i + 4] : 0;
            let x1, y1, x2, y2, x3, y3;
            if (horizFirst) {
              x1 = x + stack[i]; y1 = y;
              x2 = x1 + stack[i + 1]; y2 = y1 + stack[i + 2];
              y3 = y2 + stack[i + 3]; x3 = last ? x2 + df : x2;
            } else {
              x1 = x; y1 = y + stack[i];
              x2 = x1 + stack[i + 1]; y2 = y1 + stack[i + 2];
              x3 = x2 + stack[i + 3]; y3 = last ? y2 + df : y2;
            }
            cubic(x1, y1, x2, y2, x3, y3);
            x = x3; y = y3;
            i += last && i + 5 === stack.length ? 5 : 4;
            horizFirst = !horizFirst;
          }
          stack.length = 0; break;
        }
        case 10: { // callsubr
          const idx = stack.pop() + lBias;
          if (idx < 0 || idx >= lsubrs.length) throw new Error("CFF: bad local subr " + idx);
          exec(lsubrs[idx]);
          break;
        }
        case 29: { // callgsubr
          const idx = stack.pop() + gBias;
          if (idx < 0 || idx >= gsubrs.length) throw new Error("CFF: bad global subr " + idx);
          exec(gsubrs[idx]);
          break;
        }
        case 11: depth--; return; // return
        case 14: // endchar
          dropWidth();
          if (pathOpen) out.push(3);
          depth--; return;
        case 1235: { // flex
          const s = stack;
          const x1 = x + s[0], y1 = y + s[1], x2 = x1 + s[2], y2 = y1 + s[3], x3 = x2 + s[4], y3 = y2 + s[5];
          const x4 = x3 + s[6], y4 = y3 + s[7], x5 = x4 + s[8], y5 = y4 + s[9], x6 = x5 + s[10], y6 = y5 + s[11];
          cubic(x1, y1, x2, y2, x3, y3); cubic(x4, y4, x5, y5, x6, y6);
          x = x6; y = y6; stack.length = 0; break;
        }
        case 1234: { // hflex
          const s = stack;
          const x1 = x + s[0], x2 = x1 + s[1], y2 = y + s[2], x3 = x2 + s[3];
          const x4 = x3 + s[4], x5 = x4 + s[5], x6 = x5 + s[6];
          cubic(x1, y, x2, y2, x3, y2); cubic(x4, y2, x5, y, x6, y);
          x = x6; stack.length = 0; break;
        }
        case 1236: { // hflex1
          const s = stack;
          const x1 = x + s[0], y1 = y + s[1], x2 = x1 + s[2], y2 = y1 + s[3], x3 = x2 + s[4];
          const x4 = x3 + s[5], x5 = x4 + s[6], y5 = y2 + s[7], x6 = x5 + s[8];
          cubic(x1, y1, x2, y2, x3, y2); cubic(x4, y2, x5, y5, x6, y);
          x = x6; stack.length = 0; break;
        }
        case 1237: { // flex1
          const s = stack;
          const x1 = x + s[0], y1 = y + s[1], x2 = x1 + s[2], y2 = y1 + s[3], x3 = x2 + s[4], y3 = y2 + s[5];
          const x4 = x3 + s[6], y4 = y3 + s[7], x5 = x4 + s[8], y5 = y4 + s[9];
          const horiz = Math.abs(x5 - x) > Math.abs(y5 - y);
          const x6 = horiz ? x5 + s[10] : x, y6 = horiz ? y : y5 + s[10];
          cubic(x1, y1, x2, y2, x3, y3); cubic(x4, y4, x5, y5, x6, y6);
          x = x6; y = y6; stack.length = 0; break;
        }
        default:
          stack.length = 0;
      }
    }
    depth--;
  }

  exec(cs);
  if (pathOpen && out[out.length - 1] !== 3) out.push(3);
}

// ───────────── glyph extraction ─────────────
function getGlyph(font, gid) {
  const cached = font._gl[gid];
  if (cached !== undefined) return cached;
  const cff = font._cff;
  const cs = cff.charStrings[gid];
  const lsubrs = cff.fdSelect && cff.fdArray
    ? (cff.fdArray[cff.fdSelect[gid]]?.lsub || [])
    : cff.lsubrs;
  const out = [];
  if (cs && cs.length) {
    try { execCharString(cs, cff.gsubrs, lsubrs, out); }
    catch { out.length = 0; } // malformed charstring → empty glyph
  }
  return (font._gl[gid] = out);
}

// ───────────── entry points ─────────────
export function parseOTF(buffer) {
  const data = toBytes(buffer);
  const { tables } = readSfntDirectory(data);
  if (!tables.head) throw new Error("OTF: missing required head table");
  const font = { _data: data, _ix: 0, _gl: {} };

  let t;
  font.head = parseHead(data, tables.head[0]);
  if ((t = tables.maxp)) font._nG = parseMaxp(data, t[0]);
  if ((t = tables.hhea)) font.hhea = parseHhea(data, t[0]);
  if ((t = tables.hmtx)) font.hmtx = parseHmtx(data, t[0], font.hhea.nHM, font._nG);
  if ((t = tables.cmap)) font.cmap = parseCmap(data, t[0], t[1]);
  if ((t = tables.kern)) font.kern = parseKern(data, t[0]);

  if (tables["CFF2"]) throw new Error("OTF: CFF2 (variable) not supported");
  const cffTbl = tables["CFF "];
  if (!cffTbl) throw new Error("OTF: no CFF table");
  font._cff = parseCFF(data, cffTbl[0]);

  return makeFont(font, getGlyph);
}

export const loadOTF = url => fetch(url).then(r => r.arrayBuffer()).then(parseOTF);

export default class OTFFontParser {
  load = loadOTF;
  loadFromBuffer = parseOTF;
}
