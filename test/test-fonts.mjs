// Auto-discovering font tests — exercises every .ttf, .otf, .woff, and .woff2 in
// fonts/ (or $FONTS_DIR):
//
//   • parses through parseFont() with non-empty outlines and NaN-free SVG + points
//   • pairs every .woff/.woff2 against the .ttf/.otf matching its container flavor
//     (X.ttf.woff2 → X.ttf, X.woff2 → X.otf if OTTO else X.ttf) and checks identical
//     metadata, layout, toPoints, and raw glyph streams
//   • pairs same-basename .ttf + .otf files and checks matching metrics, layout, and bboxes
//   • sweeps variable fonts across axis min / default / max (with 4-char axis tags)
//   • verifies `{ brotli }` forwarding on .woff2 through both parseFont() and parseWOFF2()
//
// With no fonts present the file reports a skip and exits 0.
import fs from "node:fs";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { parseFont } from "../src/index.mjs";
import { parseWOFF2 } from "../src/woff2.mjs";
import { u32 } from "../src/_common.mjs";

const dir = process.env.FONTS_DIR || "fonts";
const files = fs.existsSync(dir)
  ? fs.readdirSync(dir).filter(f => /\.(ttf|otf|woff2?)$/i.test(f)).sort()
  : [];
if (!files.length) {
  console.log(`skip: no .ttf/.otf/.woff/.woff2 files in ${dir}/ — see fonts/README.md`);
  process.exit(0);
}

let pass = 0, fail = 0;
const test = (name, ok, info = "") => {
  if (ok) { pass++; console.log("✓", name); }
  else    { fail++; console.log("✗", name, info); }
};

const TEXT = "Hamburgefonstiv ÀÉÎõü fi 123 AV To\nSecond line, with — dashes & 𝒳";
const GLYPHS = 300;
const hash = v => crypto.createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 12);
const read = f => fs.readFileSync(`${dir}/${f}`);

function snapshot(font, axisValues) {
  const o = axisValues ? { axisValues } : {};
  const svg = font.toSVG(TEXT, 100, o);
  const pts = font.toPoints("Handgloves 0123", 100, o);
  const glyphs = [];
  for (let g = 0; g < GLYPHS; g++) glyphs.push(font.toGlyphPath(g, axisValues));
  // Strip internal `gid` from layout hashes so re-encoded webfont builds (e.g. FontForge WOFF)
  // that renumber glyph IDs still verify identical paths, positions, points, and command streams.
  const stripGid = r => ({ block: r.block, letters: r.letters.map(({ gid, ...rest }) => rest) });
  const textRaw = svg.letters.map(l => font.toGlyphPath(l.gid, axisValues));
  return {
    svg: hash(stripGid(svg)),
    pts: hash(stripGid(pts)),
    textRaw: hash(textRaw),
    textGids: svg.letters.map(l => l.gid),
    glyphs: hash(glyphs),
    nonEmpty: glyphs.filter(p => p.length).length,
    svgHasNaN: svg.letters.some(l => l.d.includes("NaN") || Number.isNaN(l.center.x) || Number.isNaN(l.center.y)),
    ptsHasNaN: pts.letters.some(l => l.shape.some(p => Number.isNaN(p.x) || Number.isNaN(p.y))),
    glyphHasNaN: glyphs.some(p => p.some(Number.isNaN)),
    streams: glyphs,
  };
}

const axisSets = font => {
  const axes = font.fvar?.[0] ?? [];
  return axes.length
    ? [undefined, axes.map(a => a[1]), axes.map(a => a[2]), axes.map(a => a[3])]
    : [undefined];
};

const svgBBox = (font, ch) => {
  const d = font.toSVG(ch, 1000).letters[0]?.d ?? "";
  const nums = d.match(/-?\d+(\.\d+)?/g)?.map(Number) || [];
  let minX = +Infinity, maxX = -Infinity, minY = +Infinity, maxY = -Infinity;
  for (let i = 0; i < nums.length; i += 2) {
    if (nums[i] < minX) minX = nums[i];
    if (nums[i] > maxX) maxX = nums[i];
    if (nums[i + 1] < minY) minY = nums[i + 1];
    if (nums[i + 1] > maxY) maxY = nums[i + 1];
  }
  return { w: maxX - minX, h: maxY - minY };
};

const fonts = {};
const bufs = {};
for (const f of files) {
  bufs[f] = read(f);
  try { fonts[f] = await parseFont(bufs[f]); }
  catch (e) { test(`${f}: parses`, false, e.message); }
}

for (const [f, font] of Object.entries(fonts)) {
  const sets = axisSets(font);
  const snaps = sets.map(av => snapshot(font, av));
  const axes = font.fvar?.[0] ?? [];
  const axisSummary = axes.length ? `, ${axes.length} axes (${axes.map(a => a[0]).join(",")})` : "";
  test(`${f}: parses, unitsPerEm=${font.head.unitsPerEm}${axisSummary}`, font.head.unitsPerEm > 0);
  if (axes.length) {
    test(`${f}: fvar axes have valid 4-char tags & ordered bounds`,
      axes.every(([tag, min, def, max]) => typeof tag === "string" && tag.length === 4 && min <= def && def <= max));
  }
  test(`${f}: has outlines (${snaps[0].nonEmpty}/${GLYPHS} glyphs non-empty)`, snaps[0].nonEmpty > 0);
  test(`${f}: no NaN in SVG, points, or glyph streams across axis sweep`,
    snaps.every(s => !s.svgHasNaN && !s.ptsHasNaN && !s.glyphHasNaN));
  const laid = font.toSVG(TEXT, 100);
  test(`${f}: layout yields letters and a non-zero block`, laid.letters.length > 0 && laid.block.width > 0);

  // ── cross-format TTF ↔ OTF pairing for same basename ──
  if (/\.otf$/i.test(f)) {
    const ttfName = f.replace(/\.otf$/i, ".ttf");
    const ttf = fonts[ttfName];
    if (ttf) {
      const a = font.toSVG(TEXT, 100), b = ttf.toSVG(TEXT, 100);
      test(`${f} ↔ ${ttfName}: head/hhea metrics match`,
        font.head.unitsPerEm === ttf.head.unitsPerEm && font.hhea.asc === ttf.hhea.asc && font.hhea.desc === ttf.hhea.desc);
      test(`${f} ↔ ${ttfName}: layout width & letter positions match`,
        Math.abs(a.block.width - b.block.width) < 0.01 &&
        a.letters.length === b.letters.length &&
        a.letters.every((l, i) => Math.abs(l.center.x - b.letters[i].center.x) < 0.01 && Math.abs(l.center.y - b.letters[i].center.y) < 0.01));
      const bboxesClose = [..."AoTg0"].every(ch => {
        const ba = svgBBox(font, ch), bb = svgBBox(ttf, ch);
        return Math.abs(ba.w - bb.w) < 8 && Math.abs(ba.h - bb.h) < 8;
      });
      test(`${f} ↔ ${ttfName}: glyph bounding boxes match closely`, bboxesClose);
    }
  }

  // ── WOFF / WOFF2 container vs. the SFNT it wraps (matched by container flavor) ──
  const m = f.match(/^(.*?)\.woff2?$/i);
  if (!m) continue;
  const containerFlavor = u32(bufs[f], 4) === 0x4f54544f ? "otf" : "ttf";
  const src = [m[1], `${m[1]}.${containerFlavor}`].find(c => c !== f && /\.(ttf|otf)$/i.test(c) && fonts[c]);
  if (!src) { console.log(`· ${f}: no matching .${containerFlavor} in ${dir}/ to compare against`); continue; }
  const ref = fonts[src];
  axisSets(ref).forEach((av, i) => {
    const a = snapshot(font, av), b = snapshot(ref, av), tag = av ? `axes[${i}]=${av}` : "default";
    test(`${f} ≡ ${src} @ ${tag}: layout + SVG + points`, a.svg === b.svg && a.pts === b.pts);
    test(`${f} ≡ ${src} @ ${tag}: raw outlines by character`, a.textRaw === b.textRaw);
    if (a.textGids.every((g, k) => g === b.textGids[k])) {
      let where = "";
      if (a.glyphs !== b.glyphs) {
        const g = a.streams.findIndex((p, k) => JSON.stringify(p) !== JSON.stringify(b.streams[k]));
        where = `first differing glyph id: ${g}`;
      }
      test(`${f} ≡ ${src} @ ${tag}: raw outlines by gid (${GLYPHS} glyphs)`, a.glyphs === b.glyphs, where);
    }
  });
  test(`${f}: head/hhea match ${src}`, hash([font.head, font.hhea]) === hash([ref.head, ref.hhea]));

  // `{ brotli }` must reach the decoder through both parseFont() and parseWOFF2()
  if (/\.woff2$/i.test(f)) {
    let called = 0;
    const viaOpts = await parseFont(bufs[f], { brotli: b => (called++, zlib.brotliDecompressSync(b)) });
    test(`${f}: { brotli } forwarded by parseFont()`, called === 1 && snapshot(viaOpts).glyphs === snapshot(font).glyphs);
    const direct = await parseWOFF2(bufs[f], { brotli: b => zlib.brotliDecompressSync(b) });
    test(`${f}: { brotli } honoured by parseWOFF2()`, snapshot(direct).glyphs === snapshot(font).glyphs);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
