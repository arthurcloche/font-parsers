// Universal entry point — sniffs magic bytes and delegates to ttf/otf/woff/woff2.
// Imports all four parsers; for smallest bundles, import src/ttf.mjs or src/otf.mjs directly.
//
// Exports:
//   detectFontFormat(buffer)          ArrayBuffer | Uint8Array → 'ttf'|'otf'|'woff'|'woff2' (throws otherwise)
//   parseFont(buffer, opts?)          ArrayBuffer | Uint8Array → Promise<Font> (`opts.brotli` used for WOFF2 only)
//   loadFont(url, opts?)              url → Promise<Font>
//   default class FontParser          { load(url, opts?), loadFromBuffer(buffer, opts?) }

import { toBytes, u32 } from "./_common.mjs";

const FORMATS = {
  0x00010000: "ttf",
  0x74727565: "ttf",   // "true"
  0x4f54544f: "otf",   // "OTTO" (CFF)
  0x774f4646: "woff",  // "wOFF"
  0x774f4632: "woff2", // "wOF2"
};

export function detectFontFormat(buffer) {
  const b = toBytes(buffer);
  if (b.byteLength < 4) throw new Error("Invalid font file: expected at least 4 bytes");
  const magic = u32(b, 0);
  const format = FORMATS[magic];
  if (!format) throw new Error(`Unknown font magic: 0x${magic.toString(16).padStart(8, "0")}`);
  return format;
}

export async function parseFont(buffer, opts = {}) {
  switch (detectFontFormat(buffer)) {
    case "ttf":   return (await import("./ttf.mjs")).parseTTF(buffer);
    case "otf":   return (await import("./otf.mjs")).parseOTF(buffer);
    case "woff":  return (await import("./woff.mjs")).parseWOFF(buffer);
    case "woff2": return (await import("./woff2.mjs")).parseWOFF2(buffer, opts);
  }
}

export const loadFont = (url, opts) =>
  fetch(url).then(r => r.arrayBuffer()).then(b => parseFont(b, opts));

export default class FontParser {
  load = loadFont;
  loadFromBuffer = parseFont;
}
