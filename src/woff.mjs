// WOFF 1.0 parser — per-table zlib inflate → SFNT → delegates to ttf.mjs or otf.mjs.
//
// Exports:
//   decompressWOFF(buffer)         ArrayBuffer | Uint8Array → Promise<{ flavor: 'ttf'|'otf', sfnt: ArrayBuffer }>
//   parseWOFF(buffer)              ArrayBuffer | Uint8Array → Promise<Font>
//   loadWOFF(url)                  url → Promise<Font>
//   default class WOFFFontParser   { load(url), loadFromBuffer(buffer) }
//
// Async because platform DecompressionStream('deflate') is async (Node 17+, all modern browsers).

import { toBytes, u16, u32, tag4, inflate, buildSfnt } from "./_common.mjs";

const WOFF_SIG   = 0x774f4646; // "wOFF"
const OTF_FLAVOR = 0x4f54544f; // "OTTO"

export async function decompressWOFF(buffer) {
  const b = toBytes(buffer);
  if (u32(b, 0) !== WOFF_SIG) throw new Error("WOFF: bad signature");
  const flavorRaw = u32(b, 4);

  // Directory at byte 44, 20 bytes/entry: tag(4), offset(4), compLen(4), origLen(4), checksum(4).
  const tables = await Promise.all(Array.from({ length: u16(b, 12) }, async (_, i) => {
    const p = 44 + i * 20, off = u32(b, p + 4), compLen = u32(b, p + 8);
    const slice = b.subarray(off, off + compLen);
    return {
      tag: tag4(b, p),
      data: compLen === u32(b, p + 12) ? slice : await inflate(slice, "deflate"),
    };
  }));

  return { flavor: flavorRaw === OTF_FLAVOR ? "otf" : "ttf", sfnt: buildSfnt(flavorRaw, tables) };
}

export async function parseWOFF(buffer) {
  const { flavor, sfnt } = await decompressWOFF(buffer);
  return flavor === "otf"
    ? (await import("./otf.mjs")).parseOTF(sfnt)
    : (await import("./ttf.mjs")).parseTTF(sfnt);
}

export const loadWOFF = url => fetch(url).then(r => r.arrayBuffer()).then(parseWOFF);

export default class WOFFFontParser {
  load = loadWOFF;
  loadFromBuffer = parseWOFF;
}
