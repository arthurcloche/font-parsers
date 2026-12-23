# font-parsers

Minimal, tree-shakeable, zero-dependency font parsers for **TTF, OTF, WOFF & WOFF2**.

Each format is its own ES module sharing an internal `_common.mjs` (binary IO, SFNT
directory/assembly, `cmap`, `hmtx`, `kern`, `fvar`/`avar`/`HVAR`, layout, path emission,
and `DecompressionStream` inflate), so a bundler only pulls in what you import.

```
src/
├── _common.mjs   shared: binary IO, SFNT build, cmap, hmtx, kern, fvar/avar/HVAR, layout, paths, inflate
├── ttf.mjs       TTF: glyf/loca outlines (simple + composite) + gvar variations
├── otf.mjs       OTF: CFF v1 outlines via Type 2 charstrings (CID-keyed supported)
├── woff.mjs      WOFF 1.0: per-table zlib inflate → delegates to ttf.mjs / otf.mjs
├── woff2.mjs     WOFF2: brotli + glyf/loca/hmtx transform reconstruction → delegates to ttf.mjs / otf.mjs
└── index.mjs     auto-detect format from magic bytes (imports all four)
```

## Public API

All `parse*` functions and `detectFontFormat` accept either an `ArrayBuffer` or a `Uint8Array`
(including Node `Buffer` slices with non-zero `byteOffset`).

```js
import { parseTTF, loadTTF }     from "./src/ttf.mjs";   // sync parseTTF
import { parseOTF, loadOTF }     from "./src/otf.mjs";   // sync parseOTF
import { parseWOFF, loadWOFF }   from "./src/woff.mjs";  // async
import { parseWOFF2, loadWOFF2 } from "./src/woff2.mjs"; // async

const font = parseTTF(buffer);
const { letters, block } = font.toSVG("Hello", 100, { align: "center" });
// letters[i] = { d, gid, width, height, center: { x, y }, letterIndex, wordIndex, lineIndex }
// block      = { width, height }
```

Each parser also exports a default class (`{ load(url, opts?), loadFromBuffer(buffer, opts?) }`)
and `woff.mjs` / `woff2.mjs` export `decompressWOFF` / `decompressWOFF2` returning
`Promise<{ flavor: "ttf" | "otf", sfnt: ArrayBuffer }>`.

Universal auto-detecting entry:

```js
import { loadFont, parseFont, detectFontFormat } from "./src/index.mjs";

detectFontFormat(buffer);                          // "ttf" | "otf" | "woff" | "woff2" (throws otherwise)
const font = await loadFont("/fonts/foo.woff2", { brotli });
```

`{ brotli }` is only read for WOFF2 — see [Compatibility & scope](#compatibility--scope).

## Returned `Font` object

All four parsers return the same surface:

| Member | Returns |
|---|---|
| `font.toPaths(text, size = 100, opts?)` | `{ letters: [{ path: Path2D, gid, width, height, center, letterIndex, wordIndex, lineIndex }], block }` |
| `font.toSVG(text, size = 100, opts?)` | same, with `d: string` (SVG path data) |
| `font.toPoints(text, size = 100, opts?)` | same, with `shape: { x, y, contour }[]` |
| `font.toGlyphPath(gid, axisValues?)` | raw command stream `number[]` in font space (y-up) |
| `font.head` | `{ unitsPerEm, locFmt }` |
| `font.hhea` | `{ asc, desc, nHM }` |
| `font.fvar` | variable TTFs only: `[axes, [instances]]` where `axes[i]` is `[tag, min, def, max]` (e.g. `["wght", 100, 400, 900]`) |

**Coordinate convention:** `toGlyphPath` emits raw font units with **y-up** and baseline at `y = 0`.
`toPaths`, `toSVG`, and `toPoints` scale by `size / head.unitsPerEm` and flip to **screen space (y-down)**
with each glyph’s baseline at `y = 0` (positioned via `letter.center.{x, y}`).

**`opts`:** `align` (`"left" | "center" | "right"`), `anchor` (`"center"`),
`baseline` (`"center"`), `letterSpacing`, `wordSpacing`, `lineSpacing`, `axisValues`
(array of user-space values matching `fvar` axis order), `sampling` (`toPoints` density, default `0.25`).

### Path command stream

Both TTF (`glyf`) and OTF (`CFF`) emit the same flat opcode stream:

```
0, x, y                        → moveTo
1, x, y                        → lineTo
2, cx, cy, x, y                → quadraticCurveTo   (glyf)
3                              → closePath
4, c1x, c1y, c2x, c2y, x, y    → bezierCurveTo      (CFF)
```

CFF cubics stay true cubics: `toPaths` calls `bezierCurveTo`, `toSVG` emits `C`,
and `toPoints` samples them directly.

## Bundle size

Bundled & minified for browser (`bun build <entry> --minify --target=browser`), including
`_common.mjs` and — for WOFF/WOFF2 — both delegated outline parsers:

| Entry | minified | gzip |
|---|---:|---:|
| `src/ttf.mjs` | 14.5 kB | 6.1 kB |
| `src/otf.mjs` | 13.6 kB | 5.5 kB |
| `src/woff.mjs` | 21.6 kB | 8.7 kB |
| `src/woff2.mjs` | 27.1 kB | 11.0 kB |
| `src/index.mjs` (all four) | 28.4 kB | 11.4 kB |

```bash
bun build src/ttf.mjs --minify --target=browser | gzip -9 | wc -c
```

WOFF2 numbers exclude a browser brotli decoder (see below).

## Compatibility & scope

* **WOFF / WOFF2 are async** because `DecompressionStream` is async.
* **WOFF needs no extra code**: uses platform `DecompressionStream("deflate")` (Node 17+, all modern browsers).
* **WOFF2 brotli resolution order:**
  1. `{ brotli: fn }` — `fn(Uint8Array) → Uint8Array | Promise<Uint8Array>` (accepted by `decompressWOFF2`, `parseWOFF2`, `loadWOFF2`, `parseFont`, `loadFont`)
  2. `DecompressionStream("brotli")` — works in Node 24+; browsers don't ship it yet
  3. `node:zlib` on older Node
  4. rejects with `"WOFF2: no brotli decoder available…"` (underlying error on `.cause`)

  In browsers, lazy-load a wasm decoder only when a WOFF2 arrives (`brotli-dec-wasm`: ~97 kB gzip):

  ```js
  const brotli = bytes => import("brotli-dec-wasm").then(m => m.default).then(b => b.decompress(bytes));
  const font = await parseWOFF2(buffer, { brotli });
  ```
* **Variable TTFs:** `fvar` (with 4-char axis tags and signed `Fixed` bounds), `avar`, `gvar`
  (16-bit and 32-bit offsets, IUP, composite variations), and `HVAR` (explicit `DeltaSetIndexMap`
  and implicit `advMapOff = 0` mappings) are supported.
* **Deliberate non-goals** (kept out to stay small): CFF2 variable OTF, `GSUB`/`GPOS` OpenType
  shaping (uses `cmap` + `hmtx` + legacy `kern` format 0), `.ttc` font collections, composite
  point-matching, and custom CFF `FontMatrix`.

## Testing

No fonts are committed (`fonts/` is gitignored), so `npm test` on a fresh checkout runs the
font-free unit suite and skips font tests cleanly. Drop any `.ttf`/`.otf`/`.woff`/`.woff2`
files into `fonts/` (or point `FONTS_DIR` at a folder) to run the full cross-format checks
— see `fonts/README.md`.

```bash
npm test                          # node test/run-all.mjs
FONTS_DIR=/path/to/fonts npm test
node test/visual.mjs              # writes test/visual.html — visual cross-format diff
```

| File | Needs | Checks |
|---|---|---|
| `test/test-unit.mjs` | nothing | format sniffing, `Uint8Array` slices, SFNT build, inflate, WOFF2 brotli fallback, `loca` overflow promotion, transformed `hmtx`, `fvar`/`avar`/`gvar`/`HVAR`, `kern`, `cmap` fmt 4, `toPoints`, OTF `hmoveto`/`vmoveto` |
| `test/test-fonts.mjs` | any fonts in `fonts/` | parses, NaN-free SVG/points/glyphs, container-vs-SFNT identity (flavor-matched), TTF↔OTF metrics & bbox agreement, variable axis sweeps, `{ brotli }` forwarding |

### Interactive playground

`test/playground.html` is a single-file drag-and-drop inspector for outlines, bounding boxes,
advance widths, on-curve points, and Bézier handles (WOFF2 loads `brotli-dec-wasm` from jsDelivr
on first use):

```bash
python3 -m http.server 8765
open http://localhost:8765/test/playground.html
```
