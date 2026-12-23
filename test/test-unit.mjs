// Font-free unit tests: format sniffing, sfnt assembly, platform inflate, the WOFF2
// brotli fallback chain, gvar/fvar/HVAR/avar/kern/cmap/OTF/WOFF2 edge cases. Needs no files in fonts/.
import zlib from "node:zlib";
import { detectFontFormat, parseFont } from "../src/index.mjs";
import { buildSfnt, inflate, readSfntDirectory, u16, u32 } from "../src/_common.mjs";
import { decompressWOFF2, parseWOFF2 } from "../src/woff2.mjs";
import { parseTTF } from "../src/ttf.mjs";
import { parseOTF } from "../src/otf.mjs";

let pass = 0, fail = 0;
const test = (name, ok, info = "") => {
  if (ok) { pass++; console.log("✓", name); }
  else    { fail++; console.log("✗", name, info); }
};
const throws = async (fn, re) => {
  try { await fn(); return false; } catch (e) { return re.test(e.message); }
};
const magic = n => { const b = new Uint8Array(8); new DataView(b.buffer).setUint32(0, n); return b.buffer; };

// ── detectFontFormat ──
for (const [n, fmt] of [[0x00010000, "ttf"], [0x74727565, "ttf"], [0x4f54544f, "otf"],
                        [0x774f4646, "woff"], [0x774f4632, "woff2"]]) {
  test(`detectFontFormat 0x${n.toString(16)} → ${fmt}`, detectFontFormat(magic(n)) === fmt);
}
test("detectFontFormat rejects < 4 bytes", await throws(() => detectFontFormat(new ArrayBuffer(3)), /at least 4 bytes/));
test("detectFontFormat rejects unknown magic", await throws(() => detectFontFormat(magic(0x12345678)), /0x12345678/));

// ── buildSfnt ↔ readSfntDirectory ──
{
  const tables = [
    { tag: "zzzz", data: Uint8Array.of(1, 2, 3, 4, 5) },
    { tag: "aaaa", data: Uint8Array.of(9, 8, 7, 6) },
    { tag: "mmmm", data: new Uint8Array(0) },
  ];
  const buf = buildSfnt(0x4f54544f, tables);
  const b = new Uint8Array(buf);
  const { tables: dir, numTables } = readSfntDirectory(b);
  test("buildSfnt: flavor written", u32(b, 0) === 0x4f54544f);
  test("buildSfnt: numTables", numTables === 3 && u16(b, 4) === 3);
  test("buildSfnt: directory sorted by tag", Object.keys(dir).join() === "aaaa,mmmm,zzzz");
  test("buildSfnt: offsets 4-byte aligned", Object.values(dir).every(([off]) => off % 4 === 0));
  test("buildSfnt: lengths are the unpadded lengths", dir.zzzz[1] === 5 && dir.aaaa[1] === 4 && dir.mmmm[1] === 0);
  test("buildSfnt: table data lands at its offset",
    [...b.subarray(dir.zzzz[0], dir.zzzz[0] + 5)].join() === "1,2,3,4,5" &&
    [...b.subarray(dir.aaaa[0], dir.aaaa[0] + 4)].join() === "9,8,7,6");
  test("buildSfnt: total size = header + dir + padded tables", buf.byteLength === 12 + 48 + 4 + 0 + 8);
  test("buildSfnt: does not reorder the caller's array", tables[0].tag === "zzzz");
}

// ── inflate ──
{
  const payload = new TextEncoder().encode("font-parsers ".repeat(200));
  const same = out => out.length === payload.length && out.every((v, i) => v === payload[i]);
  test("inflate deflate (zlib)", same(await inflate(zlib.deflateSync(payload), "deflate")));
  test("inflate deflate-raw", same(await inflate(zlib.deflateRawSync(payload), "deflate-raw")));
  test("inflate gzip", same(await inflate(zlib.gzipSync(payload), "gzip")));
  // 'brotli' is runtime-dependent (Node 24+: yes, Chrome 156: no). Either decode correctly or reject.
  let r;
  try { r = same(await inflate(zlib.brotliCompressSync(payload), "brotli")) ? "decodes" : "WRONG"; }
  catch { r = "rejects"; }
  test(`inflate brotli: decodes correctly or rejects cleanly (here: ${r})`, r !== "WRONG");
  test("inflate rejects an invalid format", await throws(() => inflate(payload, "br"), /./));
}

// ── WOFF2 brotli fallback chain (header-only WOFF2: zero tables, empty brotli stream) ──
{
  const hdr = new Uint8Array(48);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, 0x774f4632); // wOF2
  dv.setUint32(4, 0x00010000); // flavor: TrueType
  // numTables = 0 (offset 12), totalCompressedSize = 0 (offset 20)

  let calls = 0, got = null;
  const custom = bytes => { calls++; got = bytes; return Promise.resolve(new Uint8Array(0)); };
  const { flavor, sfnt } = await decompressWOFF2(hdr.buffer, { brotli: custom });
  test("WOFF2 custom { brotli } decoder is used", calls === 1 && got instanceof Uint8Array && got.length === 0);
  test("WOFF2 custom decoder result is assembled into an sfnt", flavor === "ttf" && sfnt.byteLength === 12);

  // parseWOFF2 must forward opts too (it needs a real font after that, so just check the call happens)
  calls = 0;
  await parseWOFF2(hdr.buffer, { brotli: custom }).catch(() => {});
  test("parseWOFF2 forwards { brotli }", calls === 1);

  // Simulate a browser that has no brotli: no node:zlib reachable, DecompressionStream rejects.
  const proc = globalThis.process;
  globalThis.process = undefined;
  try {
    let err;
    try { await decompressWOFF2(hdr.buffer); } catch (e) { err = e; }
    test("WOFF2 without any brotli decoder → actionable error", /no brotli decoder.*\{ brotli/.test(err?.message ?? ""), err?.message);
    test("…and keeps the underlying cause", err?.cause !== undefined);
  } finally {
    globalThis.process = proc;
  }
}

// ── gvar offset size (the same one-glyph variable font, built here in both encodings) ──
{
  // big-endian writer
  const concat = (...arrs) => {
    const out = new Uint8Array(arrs.reduce((n, x) => n + x.length, 0));
    let o = 0; for (const x of arrs) { out.set(x, o); o += x.length; }
    return out;
  };
  const bytes = () => {
    const a = [];
    const w = {
      u8: (...v) => (a.push(...v.map(x => x & 255)), w),
      u16: (...v) => (v.forEach(x => a.push(x >> 8 & 255, x & 255)), w),
      u32: (...v) => (v.forEach(x => a.push(x >>> 24, x >> 16 & 255, x >> 8 & 255, x & 255)), w),
      done: () => Uint8Array.from(a),
    };
    return w;
  };
  const head = new Uint8Array(54); head[18] = 0x03; head[19] = 0xe8; // unitsPerEm 1000, short loca
  const hhea = new Uint8Array(36); hhea[35] = 2;                    // numberOfHMetrics
  // glyph 0 is empty; glyph 1 is a 100-unit square, every point on-curve with 16-bit deltas
  const glyf = bytes().u16(1, 0, 0, 100, 100, 3, 0).u8(1, 1, 1, 1).u16(0, 100, 0, -100, 0, 0, 100, 0).done();
  const tables = [
    { tag: "head", data: head },
    { tag: "hhea", data: hhea },
    { tag: "maxp", data: bytes().u32(0x00010000).u16(2).done() },
    { tag: "hmtx", data: bytes().u16(500, 0, 500, 0).done() },
    { tag: "loca", data: bytes().u16(0, 0, glyf.length / 2).done() },
    { tag: "glyf", data: glyf },
    // one axis, wght 100..900 with 400 as the default, no named instances
    { tag: "fvar", data: bytes().u16(1, 0, 16, 2, 1, 20, 0, 8).u8(...Buffer.from("wght"))
        .u32(100 << 16, 400 << 16, 900 << 16).u16(0, 256).done() },
  ];
  // glyph 1's variation data: one tuple at the shared peak, pushing the right-hand edge out by 50
  const data = bytes().u16(0x8001, 8, 10, 0)  // 1 tuple + shared point numbers, data at +8, 10 bytes, shared tuple 0
    .u8(0)                                    // shared point numbers: every point
    .u8(7, 0, 50, 50, 0, 0, 0, 0, 0, 0x87)    // x deltas for 4 points + 4 phantoms, then a run of 8 zero y deltas
    .u8(0).done();                            // pad: 16-bit offsets are stored halved, so lengths are even
  const gvar = long => {
    const offsets = [0, 0, data.length];
    const header = 20 + offsets.length * (long ? 4 : 2);
    const w = bytes().u16(1, 0, 1, 1).u32(header).u16(2, long ? 1 : 0).u32(header + 2);
    if (long) w.u32(...offsets); else w.u16(...offsets.map(o => o / 2));
    return w.u16(0x4000).u8(...data).done();  // shared tuple: peak at 1.0
  };
  const path = (long, wght) => {
    try { return parseTTF(buildSfnt(0x00010000, [...tables, { tag: "gvar", data: gvar(long) }])).toGlyphPath(1, [wght]).join(); }
    catch (e) { return `threw ${e.message}`; }
  };
  const square = right => `0,0,100,1,0,0,1,${right},0,1,${right},100,1,0,100,3`;

  test("gvar with 32-bit offsets: tuple applied at the axis maximum", path(true, 900) === square(150), path(true, 900));
  test("gvar with 16-bit offsets: same outline", path(false, 900) === square(150), path(false, 900));
  test("gvar with 16-bit offsets: interpolates between default and maximum", path(false, 650) === square(125), path(false, 650));
  test("gvar: default outline untouched in both encodings", path(true, 400) === square(100) && path(false, 400) === square(100));

  // ── Helper: minimal cmap format 4 mapping ASCII 'A'..('A'+n-1) → gid 1..n ──
  const simpleCmap = (startChar, count, firstGid = 1) => {
    const endChar = startChar + count - 1;
    const idDelta = (firstGid - startChar) & 0xffff;
    const sub = bytes()
      .u16(4, 32, 0, 4, 4, 1, 0)         // fmt4, len=32, lang=0, segCountX2=4 (2 segs)
      .u16(endChar, 0xffff, 0)           // endCode[], reservedPad
      .u16(startChar, 0xffff)            // startCode[]
      .u16(idDelta, 1)                   // idDelta[]
      .u16(0, 0).done();                 // idRangeOffset[]
    return bytes().u16(0, 1, 3, 1).u32(12).u8(...sub).done();
  };

  // ── Uint8Array with non-zero byteOffset (pooled Node Buffer safety) ──
  {
    const sfnt = new Uint8Array(buildSfnt(0x00010000, [
      ...tables.slice(0, 6),
      { tag: "cmap", data: simpleCmap(65, 1) },
    ]));
    const slab = new Uint8Array(sfnt.length + 17);
    slab.set(sfnt, 17);
    const slice = slab.subarray(17);
    const { tables: dir } = readSfntDirectory(slice);
    let ok = false;
    try {
      const f = parseTTF(slice);
      // Verify parseCmap works when passed a Uint8Array with non-zero byteOffset too
      const cmap = (await import("../src/_common.mjs")).parseCmap(slice, dir.cmap[0], dir.cmap[1]);
      ok = detectFontFormat(slice) === "ttf" && f.head.unitsPerEm === 1000
        && f.toSVG("A", 100).letters[0].gid === 1 && cmap.tabs.length === 1;
    } catch {}
    test("Uint8Array slice with non-zero byteOffset parses cleanly (incl. parseCmap)", ok);
  }

  // ── fvar: real 4-char axis tag + signed 16.16 Fixed (negative slant) + exact /65536 ──
  {
    const fvarNeg = bytes().u16(1, 0, 16, 2, 2, 20, 0, 12)
      .u8(...Buffer.from("wght")).u32(100 << 16, 400 << 16, 900 << 16).u16(0, 256)
      .u8(...Buffer.from("slnt")).u32((-14 << 16) >>> 0, 0, 0).u16(0, 257).done();
    const f = parseTTF(buildSfnt(0x00010000, [...tables.slice(0, 6), { tag: "fvar", data: fvarNeg }]));
    const [a0, a1] = f.fvar[0];
    test("fvar exposes 4-char axis tags ('wght', 'slnt')", a0[0] === "wght" && a1[0] === "slnt", `${a0[0]}, ${a1[0]}`);
    test("fvar decodes signed negative Fixed axis (-14..0)", a1[1] === -14 && a1[2] === 0 && a1[3] === 0, JSON.stringify(a1));
    // Verify fractional Fixed divides by 65536 (0x00008000 = 0.5 exactly)
    const fvarFrac = bytes().u16(1, 0, 16, 2, 1, 20, 0, 8)
      .u8(...Buffer.from("opsz")).u32(0x00008000, 0x00010000, 0x00028000).u16(0, 256).done();
    const ff = parseTTF(buildSfnt(0x00010000, [...tables.slice(0, 6), { tag: "fvar", data: fvarFrac }]));
    test("fvar Fixed divides by 65536 exactly (0.5, 1, 2.5)", ff.fvar[0][0][1] === 0.5 && ff.fvar[0][0][3] === 2.5, JSON.stringify(ff.fvar[0][0]));
  }

  // ── gvar: empty glyph (offsets[g] === offsets[g+1]) must not inherit next glyph's deltas ──
  {
    const g1 = glyf; // static square (glyph 1)
    const g2 = glyf; // varying square (glyph 2)
    const glyf2 = Uint8Array.from([...g1, ...g2]);
    const loca2 = bytes().u16(0, 0, g1.length / 2, glyf2.length / 2).done();
    const gvarOffsets = [0, 0, 0, data.length]; // gid 0 empty, gid 1 empty, gid 2 varies
    const hdr = 20 + gvarOffsets.length * 4;
    const gvarEmpty = bytes().u16(1, 0, 1, 1).u32(hdr).u16(3, 1).u32(hdr + 2)
      .u32(...gvarOffsets).u16(0x4000).u8(...data).done();
    const f = parseTTF(buildSfnt(0x00010000, [
      { tag: "head", data: head },
      { tag: "hhea", data: bytes().u16(...new Array(17).fill(0), 3).done() },
      { tag: "maxp", data: bytes().u32(0x00010000).u16(3).done() },
      { tag: "hmtx", data: bytes().u16(500, 0, 500, 0, 500, 0).done() },
      { tag: "loca", data: loca2 },
      { tag: "glyf", data: glyf2 },
      tables[6], // fvar
      { tag: "gvar", data: gvarEmpty },
    ]));
    test("gvar empty glyph stays untouched while next glyph varies",
      f.toGlyphPath(1, [900]).join() === square(100) && f.toGlyphPath(2, [900]).join() === square(150),
      `g1=${f.toGlyphPath(1, [900]).join()} g2=${f.toGlyphPath(2, [900]).join()}`);
  }

  // ── gvar IUP: untouched contour (no NaN, no wrong Y) + before-first wrap-around + base-outline caching ──
  {
    // Glyph 1 has 2 contours:
    //   contour 0 (pts 0..3): (0,0), (100,0), (100,100), (0,100)
    //   contour 1 (pts 4..7): (200,0), (300,0), (300,100), (200,100)
    const twoContour = bytes()
      .u16(2, 0, 0, 300, 100, 3, 7, 0)
      .u8(1, 1, 1, 1, 1, 1, 1, 1)
      .u16(0, 100, 0, -100, 200, 100, 0, -100)
      .u16(0, 0, 100, 0, -100, 0, 100, 0).done();
    // Touch only pts 1 (100,0) and 3 (0,100) in contour 0; contour 1 has ZERO touched points.
    // dx(pt1)=+20, dx(pt3)=+60; dy(pt1)=0, dy(pt3)=0.
    // Point 0 (0,0): wraps around contour 0 between prev=pt3 (x=0, dx=+60) and next=pt1 (x=100, dx=+20) → x=0 gets dx=+60!
    // (Buggy before-first code gave prev=pt1, next=pt1 → dx=+20!)
    // Contour 1: untouched → all deltas 0 (buggy code gave NaN on X and +60 on Y!).
    const privPts = bytes().u8(2, 1, 1, 2).done(); // 2 points: 1, 1+2=3
    const dts = bytes().u8(1, 20, 60, 0x81).done(); // x: [20, 60], y: [0, 0]
    const payload = Uint8Array.from([...privPts, ...dts]);
    const gData = bytes().u16(1, 8, payload.length, 0x2000).u8(...payload).done(); // 1 tuple, PRIVATE_POINT_NUMBERS, shared tuple 0
    const hdr = 20 + 3 * 4;
    const gvarIup = bytes().u16(1, 0, 1, 1).u32(hdr).u16(2, 1).u32(hdr + 2)
      .u32(0, 0, gData.length).u16(0x4000).u8(...gData).done();
    const f = parseTTF(buildSfnt(0x00010000, [
      ...tables.slice(0, 4),
      { tag: "loca", data: bytes().u16(0, 0, twoContour.length / 2).done() },
      { tag: "glyf", data: twoContour },
      tables[6],
      { tag: "gvar", data: gvarIup },
    ]));
    const p = f.toGlyphPath(1, [900]);
    const noNaN = !p.some(Number.isNaN);
    // Contour 0 (indices 0..15): M pt3=(60,100) L pt0=(60,0) L pt1=(120,0) L pt2=(120,100) L pt3=(60,100) Z
    // Contour 1 (indices 16..31): M pt7=(200,100) L pt4=(200,0) ... (untouched → base coords unchanged)
    const pt0x = p[4], c1x = p[17], c1y = p[18];
    test("gvar IUP: untouched contour produces no NaN and keeps base coords", noNaN && c1x === 200 && c1y === 100, `noNaN=${noNaN}, c1=(${c1x},${c1y})`);
    test("gvar IUP: point before first touched point wraps to last touched point", pt0x === 60, `pt0x=${pt0x} (expected 60)`);

    // Multi-tuple base-outline invariance: pt0=(0,0), pt1=(50,0), pt2=(100,100).
    // Tuple 0 (ax0=1) moves pt1 x by +40 (50→90). Tuple 1 (ax1=1) touches [0,2] with dx=[0,+100]:
    // on base pt1.x=50, IUP must give +50 (50→100); on deformed pt1.x=90, it would cache +90 (50→140).
    const tri = bytes().u16(1, 0, 0, 100, 100, 2, 0).u8(1, 1, 1).u16(0, 50, 50, 0, 0, 100).done();
    const t0Pay = bytes().u8(6, 0, 40, 0, 0, 0, 0, 0, 0x86).done(); // all 3+4=7 pts: dx=[0,40,0..], dy=[0..]
    const t1Pay = bytes().u8(2, 1, 0, 2, 1, 0, 100, 0x81).done(); // private pts [0, 2], dx=[0, 100], dy=[0, 0]
    const gData2 = bytes()
      .u16(2, 12, t0Pay.length, 0, t1Pay.length, 0x2001)
      .done();
    const gData2Full = concat(gData2, t0Pay, t1Pay);
    const hdr2 = 20 + 3 * 4;
    const gvar2 = concat(
      bytes().u16(1, 0, 2, 2).u32(hdr2).u16(2, 1).u32(hdr2 + 8).u32(0, 0, gData2Full.length)
        .u16(0x4000, 0, 0, 0x4000).done(),
      gData2Full
    );
    const fvar2 = bytes().u16(1, 0, 16, 2, 2, 20, 0, 12)
      .u8(...Buffer.from("ax00")).u32(0, 0, 100 << 16).u16(0, 256)
      .u8(...Buffer.from("ax01")).u32(0, 0, 100 << 16).u16(0, 257).done();
    const f2 = parseTTF(buildSfnt(0x00010000, [
      ...tables.slice(0, 4),
      { tag: "loca", data: bytes().u16(0, 0, tri.length / 2).done() },
      { tag: "glyf", data: tri },
      { tag: "fvar", data: fvar2 },
      { tag: "gvar", data: gvar2 },
    ]));
    // First evaluate with BOTH axes active (triggers tuple 0 then tuple 1 IUP), then with ONLY ax1 active:
    f2.toGlyphPath(1, [100, 100]);
    const onlyAx1 = f2.toGlyphPath(1, [0, 100]);
    // Contour: M pt2=(200,100), L pt0=(0,0), L pt1=(onlyAx1[7], onlyAx1[8]) → base 50 + IUP(+50) = 100
    test("gvar IUP computes and caches against un-varied base coords", onlyAx1[7] === 100, `pt1x=${onlyAx1[7]} (expected 100)`);
  }

  // ── gvar composite glyph with sparse private point numbers ──
  {
    const g1 = glyf; // simple 100x100 square (gid 1)
    // Composite glyph (gid 2): two copies of gid 1 at (0,0) and (200,0)
    const comp = bytes()
      .u16(-1, 0, 0, 300, 100)
      .u16(0x0022, 1).u8(0, 0)         // MORE_COMPONENTS | ARGS_ARE_XY_VALUES, gid=1, dx=0, dy=0
      .u16(0x0003, 1).u16(200, 0).done(); // ARG_1_AND_2_ARE_WORDS | ARGS_ARE_XY_VALUES, gid=1, dx=200, dy=0
    const g1Pad = g1.length & 1 ? Uint8Array.from([...g1, 0]) : g1;
    const compPad = comp.length & 1 ? Uint8Array.from([...comp, 0]) : comp;
    const glyfC = Uint8Array.from([...g1Pad, ...compPad]);
    const locaC = bytes().u16(0, 0, g1Pad.length / 2, glyfC.length / 2).done();
    // Variation for gid 2: private points = [1] (second component only), dx=+30, dy=+40
    const payload = bytes().u8(1, 0, 1, 0, 30, 0, 40).done(); // 1 pt (idx 1), x delta=30, y delta=40
    const gData = bytes().u16(1, 8, payload.length, 0x2000).u8(...payload).done();
    const hdr = 20 + 4 * 4;
    const gvarC = bytes().u16(1, 0, 1, 1).u32(hdr).u16(3, 1).u32(hdr + 2)
      .u32(0, 0, 0, gData.length).u16(0x4000).u8(...gData).done();
    const f = parseTTF(buildSfnt(0x00010000, [
      { tag: "head", data: head },
      { tag: "hhea", data: bytes().u16(...new Array(17).fill(0), 3).done() },
      { tag: "maxp", data: bytes().u32(0x00010000).u16(3).done() },
      { tag: "hmtx", data: bytes().u16(500, 0, 500, 0, 500, 0).done() },
      { tag: "loca", data: locaC },
      { tag: "glyf", data: glyfC },
      tables[6],
      { tag: "gvar", data: gvarC },
    ]));
    const p = f.toGlyphPath(2, [900]);
    // Component 0 unchanged (starts M 0,100); component 1 shifted by (+30,+40) → starts M 230,140
    test("gvar composite sparse deltas apply dx/dy to referenced component only",
      !p.some(Number.isNaN) && p[1] === 0 && p[2] === 100 && p[17] === 230 && p[18] === 140,
      `comp0=(${p[1]},${p[2]}) comp1=(${p[17]},${p[18]})`);
  }

  // ── HVAR with advMapOff === 0 (implicit 1:1 glyph mapping) ──
  {
    // HVAR: major=1, minor=0, ivsOff=20, advMapOff=0, lsbOff=0, rsbOff=0
    // IVS at +20: fmt=1, regListOff=12, subCount=1, subOff[0]=22
    // RegionList at +32: axisCount=1, regCount=1, region=[0, 1, 1] (0, 0x4000, 0x4000)
    // ItemVarData at +42: itemCount=2, shortDeltaCount=1, regIdxCount=1, regIdx=[0], rows=[0, +100]
    const hvar = bytes()
      .u16(1, 0).u32(20, 0, 0, 0)
      .u16(1).u32(12).u16(1).u32(22)
      .u16(1, 1, 0, 0x4000, 0x4000)
      .u16(2, 1, 1, 0, 0, 100).done();
    const f = parseTTF(buildSfnt(0x00010000, [
      ...tables,
      { tag: "cmap", data: simpleCmap(65, 1) },
      { tag: "HVAR", data: hvar },
    ]));
    const wDef = f.toSVG("A", 1000, { axisValues: [400] }).block.width;
    const wMax = f.toSVG("A", 1000, { axisValues: [900] }).block.width;
    test("HVAR with advMapOff=0 applies implicit 1:1 advance width deltas", wDef === 500 && wMax === 600, `def=${wDef}, max=${wMax}`);
  }

  // ── avar with empty segment (identity axis) must not produce NaN ──
  {
    // avar: major=1, minor=0, reserved=0, axisCount=1, seg0 positionMapCount=0
    const avar = bytes().u16(1, 0, 0, 1, 0).done();
    const f = parseTTF(buildSfnt(0x00010000, [
      ...tables,
      { tag: "gvar", data: gvar(true) },
      { tag: "avar", data: avar },
    ]));
    const p = f.toGlyphPath(1, [900]);
    test("avar empty identity segment does not produce NaN", p.join() === square(150), p.join());
  }

  // ── kern: non-format-0 subtable before format-0 subtable must be skipped by length ──
  {
    // kern v0: version=0, nTables=2
    // subtable 0: version=0, length=10, coverage=0x0201 (format 2), 4 padding bytes
    // subtable 1: version=0, length=20, coverage=0x0001 (format 0), nPairs=1, search/entry/range=0, pair (1,1) = -50
    const kern = bytes()
      .u16(0, 2)
      .u16(0, 10, 0x0201, 0, 0)
      .u16(0, 20, 0x0001, 1, 0, 0, 0, 1, 1, -50).done();
    const f = parseTTF(buildSfnt(0x00010000, [
      ...tables.slice(0, 6),
      { tag: "cmap", data: simpleCmap(65, 1) },
      { tag: "kern", data: kern },
    ]));
    const w = f.toSVG("AA", 1000).block.width;
    test("kern skips non-format-0 subtable cleanly to read subsequent format-0 pairs", w === 950, `width=${w} (expected 950)`);
  }

  // ── cmap format 4 with idRangeOffset !== 0 must add idDelta when gid !== 0 ──
  {
    // 2 segments: 'A'..'B' (65..66) with idDelta=+1, idRangeOffset=4 → glyphIdArray=[2, 0]
    // 'A' → glyphIdArray[0]=2 (non-zero) → (2 + 1) = 3; 'B' → glyphIdArray[1]=0 → 0 (.notdef)
    const sub = bytes()
      .u16(4, 36, 0, 4, 4, 1, 0)
      .u16(66, 0xffff, 0)
      .u16(65, 0xffff)
      .u16(1, 1)       // idDelta = +1 for seg 0
      .u16(4, 0)       // idRangeOffset = 4 bytes past &ir[0] → points to ga[0]
      .u16(2, 0).done();
    const cmap4 = bytes().u16(0, 1, 3, 1).u32(12).u8(...sub).done();
    const f = parseTTF(buildSfnt(0x00010000, [
      { tag: "head", data: head },
      { tag: "hhea", data: bytes().u16(...new Array(17).fill(0), 4).done() },
      { tag: "maxp", data: bytes().u32(0x00010000).u16(4).done() },
      { tag: "hmtx", data: bytes().u16(500, 0, 500, 0, 500, 0, 500, 0).done() },
      { tag: "loca", data: bytes().u16(0, 0, 0, 0, 0).done() },
      { tag: "glyf", data: new Uint8Array(0) },
      { tag: "cmap", data: cmap4 },
    ]));
    const ls = f.toSVG("AB", 100).letters;
    test("cmap fmt4 idRangeOffset adds idDelta on non-zero glyphIdArray entry", ls[0].gid === 3 && ls[1].gid === 0, `gids=${ls[0].gid},${ls[1].gid}`);
  }

  // ── toPoints: zero-length segment must not emit NaN ──
  {
    // Degenerate square whose FIRST segment is zero-length: pt4=(0,100) → pt0=(0,100), so s=0 hits start=0, segLen=0
    const degGlyf = bytes().u16(1, 0, 0, 100, 100, 4, 0).u8(1, 1, 1, 1, 1)
      .u16(0, 0, 100, 0, -100, 100, -100, 0, 100, 0).done();
    const f = parseTTF(buildSfnt(0x00010000, [
      ...tables.slice(0, 4),
      { tag: "loca", data: bytes().u16(0, 0, degGlyf.length / 2).done() },
      { tag: "glyf", data: degGlyf },
      { tag: "cmap", data: simpleCmap(65, 1) },
    ]));
    const pts = f.toPoints("A", 100).letters[0].shape;
    test("toPoints handles zero-length contour segments without NaN",
      pts.length > 0 && pts.every(p => !Number.isNaN(p.x) && !Number.isNaN(p.y)),
      `first pt=(${pts[0]?.x},${pts[0]?.y})`);
  }

  // ── OTF Type 2 charstrings: hmoveto (22) & vmoveto (4) width parity (1-arg vs 2-arg) ──
  {
    const cffIdx = items => {
      if (!items.length) return bytes().u16(0).done();
      let off = 1;
      const offs = [1];
      for (const it of items) { off += it.length; offs.push(off); }
      const w = bytes().u16(items.length).u8(2); // offSize=2
      for (const o of offs) w.u16(o);
      for (const it of items) w.u8(...it);
      return w.done();
    };
    const encInt = n => n >= -107 && n <= 107 ? [n + 139] : [28, (n >> 8) & 255, n & 255];
    const cs = [
      Uint8Array.of(14),                                                                      // gid 0: endchar
      Uint8Array.from([...encInt(50), 22, ...encInt(10), 6, 14]),                             // gid 1: [50] hmoveto (no width)
      Uint8Array.from([...encInt(200), ...encInt(50), 22, ...encInt(10), 6, 14]),             // gid 2: [w=200, 50] hmoveto
      Uint8Array.from([...encInt(60), 4, ...encInt(10), 7, 14]),                              // gid 3: [60] vmoveto (no width)
      Uint8Array.from([...encInt(200), ...encInt(60), 4, ...encInt(10), 7, 14]),              // gid 4: [w=200, 60] vmoveto
    ];
    const hdr = Uint8Array.of(1, 0, 4, 2);
    const nameIdx = cffIdx([Buffer.from("Test")]);
    const strIdx = cffIdx([]);
    const gsubrIdx = cffIdx([]);
    const csIdx = cffIdx(cs);
    // Compute Top DICT with exact CharStrings offset (op 17)
    const dummyTop = cffIdx([Uint8Array.from([28, 0, 0, 17])]);
    const csOff = hdr.length + nameIdx.length + dummyTop.length + strIdx.length + gsubrIdx.length;
    const topIdx = cffIdx([Uint8Array.from([28, (csOff >> 8) & 255, csOff & 255, 17])]);
    const cff = Uint8Array.from([...hdr, ...nameIdx, ...topIdx, ...strIdx, ...gsubrIdx, ...csIdx]);
    const otf = parseOTF(buildSfnt(0x4f54544f, [
      { tag: "head", data: head },
      { tag: "hhea", data: bytes().u16(...new Array(17).fill(0), 5).done() },
      { tag: "maxp", data: bytes().u32(0x00005000).u16(5).done() },
      { tag: "hmtx", data: bytes().u16(500, 0, 500, 0, 500, 0, 500, 0, 500, 0).done() },
      { tag: "cmap", data: simpleCmap(65, 4) },
      { tag: "CFF ", data: cff },
    ]));
    const p1 = otf.toGlyphPath(1), p2 = otf.toGlyphPath(2), p3 = otf.toGlyphPath(3), p4 = otf.toGlyphPath(4);
    test("OTF hmoveto 1-arg (no width) starts at (50,0) without NaN", p1[1] === 50 && p1[2] === 0, p1.join());
    test("OTF hmoveto 2-arg drops width and starts at (50,0)", p2[1] === 50 && p2[2] === 0, p2.join());
    test("OTF vmoveto 1-arg (no width) starts at (0,60) without NaN", p3[1] === 0 && p3[2] === 60, p3.join());
    test("OTF vmoveto 2-arg drops width and starts at (0,60)", p4[1] === 0 && p4[2] === 60, p4.join());
  }

  // ── WOFF2: transformed hmtx (transformVersion=1) & 16-bit loca overflow promotion ──
  {
    const base128 = n => {
      const out = [n & 0x7f];
      while (n >>>= 7) out.unshift(0x80 | (n & 0x7f));
      return out;
    };
    const knownIdx = { cmap: 0, head: 1, hhea: 2, hmtx: 3, maxp: 4, glyf: 10, loca: 11 };
    const makeWoff2 = (entries) => {
      const raw = concat(...entries.map(e => e.data));
      const comp = zlib.brotliCompressSync(raw);
      const dir = [];
      for (const e of entries) {
        dir.push(((e.tv || 0) << 6) | knownIdx[e.tag], ...base128(e.origLen));
        const transformed = (e.tag === "glyf" || e.tag === "loca") ? (e.tv || 0) === 0 : (e.tv || 0) !== 0;
        if (transformed) dir.push(...base128(e.data.length));
      }
      const hdr = bytes().u32(0x774f4632, 0x00010000, 48 + dir.length + comp.length)
        .u16(entries.length, 0).u32(0, comp.length, 1, 0, 0, 0, 0, 0).done();
      return concat(hdr, Uint8Array.from(dir), comp).buffer;
    };

    // 1) Transformed hmtx (flags=3 → both proportional and monospace lsb omitted, reconstructed from glyf xMin=20)
    // Transformed glyf with 2 glyphs: gid 0 empty, gid 1 simple 4-pt square at x=20..120, y=0..100
    // Triplet flags: bit 7=0 (on-curve), flag 11 (+dx, 1B), flag 1 (+dy, 1B), flag 10 (-dx, 1B)
    const nContoursS = bytes().u16(0, 1).done();
    const nPointsS = Uint8Array.of(4);
    const flagS = Uint8Array.of(11, 11, 1, 10); // (+20,0), (+100,0), (0,+100), (-100,0)
    const glyphS = Uint8Array.of(20, 100, 100, 100, 0); // 4 triplet bytes + instLen=0
    const bboxBmp = new Uint8Array(4); // no explicit bboxes → computed from points (xMin=20)
    const tGlyf = bytes().u16(0, 0, 2, 0)
      .u32(nContoursS.length, nPointsS.length, flagS.length, glyphS.length, 0, bboxBmp.length, 0)
      .u8(...nContoursS, ...nPointsS, ...flagS, ...glyphS, ...bboxBmp).done();
    const tHmtx = bytes().u8(3).u16(600, 720).done(); // flags=3 (both lsb omitted), adv=[600, 720]
    const w2Hmtx = makeWoff2([
      { tag: "cmap", data: simpleCmap(65, 1), origLen: simpleCmap(65, 1).length },
      { tag: "glyf", data: tGlyf, origLen: 64, tv: 0 },
      { tag: "head", data: head, origLen: head.length },
      { tag: "hhea", data: hhea, origLen: hhea.length },
      { tag: "hmtx", data: tHmtx, origLen: 8, tv: 1 },
      { tag: "loca", data: new Uint8Array(0), origLen: 6, tv: 0 },
      { tag: "maxp", data: bytes().u32(0x00010000).u16(2).done(), origLen: 6 },
    ]);
    const { sfnt: hmtxSfnt } = await decompressWOFF2(w2Hmtx);
    const hmtxFont = await parseWOFF2(w2Hmtx);
    const hmtxDir = readSfntDirectory(new Uint8Array(hmtxSfnt)).tables.hmtx;
    const hmtxBytes = new Uint8Array(hmtxSfnt, hmtxDir[0], hmtxDir[1]);
    const lsb1 = (hmtxBytes[6] << 8) | hmtxBytes[7];
    test("WOFF2 transformed hmtx reconstructs advanceWidths and lsb=xMin",
      hmtxFont.toSVG("A", 1000).block.width === 720 && lsb1 === 20,
      `width=${hmtxFont.toSVG("A", 1000).block.width}, lsb1=${lsb1}`);

    // 2) 16-bit loca overflow promotion: 1200 simple 24-pt glyphs → each ~136B → total ~163KB > 131,070B
    const N = 1200, PTS = 24;
    const ncArr = new Uint8Array(N * 2);
    for (let i = 0; i < N; i++) { ncArr[i * 2] = 0; ncArr[i * 2 + 1] = 1; } // 1 contour each
    const npArr = new Uint8Array(N).fill(PTS);
    const flArr = new Uint8Array(N * PTS).fill(11); // on-curve, +dx 1 byte
    const glArr = new Uint8Array(N * (PTS + 1));    // PTS coord bytes + instLen=0 per glyph
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < PTS; k++) glArr[i * (PTS + 1) + k] = (k === 0 ? 1 : 2);
      glArr[i * (PTS + 1) + PTS] = 0; // instLen=0
    }
    // Give last glyph a recognizable first point x=77
    glArr[(N - 1) * (PTS + 1)] = 77;
    const bmpArr = new Uint8Array(((N + 31) >>> 5) * 4);
    const bigGlyf = concat(
      bytes().u16(0, 0, N, 0) // indexFormat=0 (short loca!)
        .u32(ncArr.length, npArr.length, flArr.length, glArr.length, 0, bmpArr.length, 0).done(),
      ncArr, npArr, flArr, glArr, bmpArr
    );
    const w2Big = makeWoff2([
      { tag: "glyf", data: bigGlyf, origLen: 90000, tv: 0 },
      { tag: "head", data: head, origLen: head.length }, // locFmt=0
      { tag: "hhea", data: bytes().u16(...new Array(17).fill(0), 1).done(), origLen: 36 },
      { tag: "hmtx", data: bytes().u16(500, 0).done(), origLen: 4 },
      { tag: "loca", data: new Uint8Array(0), origLen: (N + 1) * 2, tv: 0 },
      { tag: "maxp", data: bytes().u32(0x00010000).u16(N).done(), origLen: 6 },
    ]);
    const bigFont = await parseWOFF2(w2Big);
    const lastPath = bigFont.toGlyphPath(N - 1);
    test("WOFF2 promotes overflowing 16-bit loca to 32-bit and updates head.locFmt",
      bigFont.head.locFmt === 1 && lastPath[0] === 0 && lastPath[4] === 77,
      `locFmt=${bigFont.head.locFmt}, lastPath=${lastPath.slice(0, 6).join()}`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
