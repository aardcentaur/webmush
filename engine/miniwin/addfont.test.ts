// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A font file in the store, end to end: AddFont reads it by the Windows path
// a plugin gives, with MUSHclient's checks and return codes; its family is
// then listed by utils.getfontfamilies and used by WindowFont,
// WindowFontInfo, WindowTextWidth and WindowText. Also: the substitution
// rule for families the engine lacks, the browser glyph source against
// stand-ins for OffscreenCanvas and FontFace, a folder of the store as a
// font store, and the install folder's font files loaded when a world opens.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { GlyphFont, MiniwinScripts } from "../api/miniwin.ts";
import type { LuaTable } from "../api/vm.ts";
import type { WorldContext } from "../api/world.ts";
import { CanvasGlyphSource, type CanvasScope } from "./canvas-glyphs.ts";
import { E, Miniwindows } from "./engine.ts";
import { buildFnt, buildFon, tinyFixedFon, tinyPixel } from "./fon-build.test.ts";
import { FontFile } from "./fontfile.ts";
import { ansiUnits, FontLibrary, FALLBACK_FAMILY } from "./fonts.ts";
import { fontFolderStore, fontPaths, loadFonts } from "./fonts-runtime.ts";
import { OutlineGlyphSource } from "./glyphs.ts";
import { fontFilesOf, fs } from "./node-support.test.ts";
import { MiniwinSession } from "./session.ts";

/** The world's files, by Windows path (case ignored, as Windows' are). */
function store(files: Record<string, Uint8Array>) {
  const map = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
  const reads: string[] = [];
  return {
    reads,
    set: (p: string, b: Uint8Array) => map.set(p.toLowerCase(), b),
    read: (p: string) => {
      reads.push(p);
      return map.get(p.toLowerCase()) ?? null;
    },
    write: () => 30013,
  };
}

const info = (m: Miniwindows, id: string, n: number) => m.WindowFontInfo("w", id, n);

test("AddFont: a bitmap font from the store, measured and drawn pixel for pixel", () => {
  const files = store({ "C:\\MUSHclient\\Tiny.fon": tinyFixedFon() });
  const m = new Miniwindows({ files, glyphs: new OutlineGlyphSource() });
  assert.deepEqual(m.fontFamilies(), [FALLBACK_FAMILY]);
  m.WindowCreate("w", 0, 0, 40, 20, 12, 0, 0);
  // before: no font file at all, so the built-in fallback font, by its own name
  assert.equal(m.WindowFont("w", "f", "Tiny Fixed", 4), E.eOK);
  assert.equal(info(m, "f", 21), FALLBACK_FAMILY);

  assert.equal(m.AddFont("C:\\MUSHclient\\Tiny.fon"), E.eOK);
  assert.deepEqual(m.fontFamilies(), ["Tiny Fixed"]);
  // the same path again (case ignored) is eOK without reading it again
  const reads = files.reads.length;
  assert.equal(m.AddFont("c:\\mushclient\\TINY.FON"), E.eOK);
  assert.equal(files.reads.length, reads);

  assert.equal(m.WindowFont("w", "f", "Tiny Fixed", 4), E.eOK);
  assert.equal(info(m, "f", 21), "Tiny Fixed");
  assert.deepEqual(
    [1, 2, 3, 6, 8].map((n) => info(m, "f", n)),
    [6, 5, 1, 4, 400],
  );
  assert.equal(m.WindowTextWidth("w", "f", "AB"), 8);
  assert.equal(m.WindowText("w", "f", "AB", 2, 3, 0, 0, 0xffffff), 8);
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 40; x++) {
      const cx = x - 2,
        cy = y - 3;
      const inside = cy >= 0 && cy < 6 && cx >= 0 && cx < 8;
      const on = inside && tinyPixel(cx < 4 ? 0x41 : 0x42, cx % 4, cy);
      assert.equal(m.WindowGetPixel("w", x, y), on ? 0xffffff : 0, `(${x}, ${y})`);
    }
  }
});

test("AddFont's return codes: empty, missing, not a font; only a success is remembered", () => {
  const files = store({ "C:\\junk.ttf": Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) });
  const m = new Miniwindows({ files });
  assert.equal(m.AddFont(""), E.eBadParameter);
  assert.equal(m.AddFont("C:\\nothing.ttf"), E.eFileNotFound);
  assert.equal(m.AddFont("C:\\junk.ttf"), E.eFileNotFound);
  // a 32-bit font executable: Windows would take it; this reader does not
  const pe = new Uint8Array(256);
  pe.set([0x4d, 0x5a]);
  new DataView(pe.buffer).setUint32(0x3c, 64, true);
  pe.set([0x50, 0x45, 0, 0], 64);
  files.set("C:\\pe.fon", pe);
  assert.equal(m.AddFont("C:\\pe.fon"), E.eFileNotFound);
  // the failure was not remembered: the same path works once it holds a font
  files.set("C:\\junk.ttf", tinyFixedFon());
  assert.equal(m.AddFont("C:\\junk.ttf"), E.eOK);
  // with no store at all every path is missing
  assert.equal(new Miniwindows().AddFont("C:\\x.fon"), E.eFileNotFound);
});

// A TrueType file this machine has, through the same path: real metrics from
// its tables, real glyphs from its outlines (the glyph source Node uses).
const CANDIDATES = ["Verdana", "Courier New", "Georgia", "Arial"];
const present = CANDIDATES.map((f) => [f, fontFilesOf(f)] as const).find(([, p]) => p.length);
test("AddFont: a TrueType file from the store, measured from its tables, drawn from its outlines", {
  skip: present ? false : `none of ${CANDIDATES.join(", ")} is on this machine`,
}, () => {
  const [family, paths] = present!;
  // the regular face: the file the library itself picks for a plain request
  const lib = new FontLibrary();
  const byPath = new Map(paths.map((p) => [p, fs.readFileSync(p)] as const));
  const regular =
    paths.find((p) => {
      const f = new FontFile(byPath.get(p)!, 0);
      return f.family === family && !f.isBold && !f.isItalic;
    }) ?? paths[0]!;
  const bytes = byPath.get(regular)!;
  lib.add(bytes);
  const direct = lib.create({
    name: family,
    size: 10,
    bold: false,
    italic: false,
    underline: false,
    strikeout: false,
    charset: 1,
    pitchAndFamily: 0,
  });

  const files = store({ "C:\\MUSHclient\\fonts\\face.ttf": bytes });
  const glyphs = new OutlineGlyphSource();
  const m = new Miniwindows({ files, glyphs });
  m.WindowCreate("w", 0, 0, 200, 40, 12, 0, 0);
  assert.equal(m.AddFont("C:\\MUSHclient\\fonts\\face.ttf"), E.eOK);
  assert.ok(m.fontFamilies().includes(family));
  assert.equal(m.WindowFont("w", "f", family, 10), E.eOK);
  assert.equal(info(m, "f", 21), family);
  const want = direct.metrics;
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map((n) => info(m, "f", n)),
    [
      want.height,
      want.ascent,
      want.descent,
      want.internalLeading,
      want.externalLeading,
      want.aveCharWidth,
      want.maxCharWidth,
      want.weight,
    ],
  );
  const text = "Mim WWW";
  const width = direct.width(ansiUnits(Uint8Array.from(text, (c) => c.charCodeAt(0))));
  assert.equal(m.WindowTextWidth("w", "f", text), width);
  assert.equal(m.WindowText("w", "f", text, 5, 5, 0, 0, 0xffffff), width);
  // a lone "M": every pixel its outline covers, blended white over black
  m.WindowRectOp("w", 2, 0, 0, 0, 0, 0);
  m.WindowText("w", "f", "M", 5, 5, 0, 0, 0xffffff);
  const img = glyphs.draw(
    {
      family,
      file: bytes,
      faceIndex: 0,
      bold: false,
      italic: false,
      syntheticBold: false,
      syntheticItalic: false,
      ppem: direct.ppem,
      ascent: want.ascent,
      descent: want.descent,
    },
    0x4d,
  )!;
  let covered = 0;
  for (let j = 0; j < img.height; j++) {
    for (let i = 0; i < img.width; i++) {
      const a = img.alpha[j * img.width + i]!;
      assert.equal(m.WindowGetPixel("w", 5 + img.left + i, 5 + img.top + j), a * 0x010101);
      if (a) covered++;
    }
  }
  assert.ok(covered > 20, `the outline of M covers ${covered} pixels`);
});

// ------------------------------------------------------------ the registry

test("utils.getfontfamilies and AddFont from the registry", () => {
  const files = store({ "C:\\MUSHclient\\Tiny.fon": tinyFixedFon() });
  const session = new MiniwinSession({
    page: { surface: () => undefined, effect: () => undefined },
    scripts: {} as MiniwinScripts,
    files,
  });
  const ctx = { owner: "world", name: "x" } as unknown as WorldContext;
  const families = () => {
    const t = session.registry.functions["utils.getfontfamilies"]!;
    assert.equal(t.status, "done");
    const v = (t as { implementation: (c: WorldContext, a: []) => LuaTable }).implementation(
      ctx,
      [],
    );
    assert.deepEqual(v.array, []);
    return v.keyed.map(([k, x]) => [new TextDecoder().decode(k as Uint8Array), x]);
  };
  assert.deepEqual(families(), [[FALLBACK_FAMILY, true]]);
  const add = session.registry.functions["world.AddFont"]!;
  assert.equal(add.status, "done");
  const path = new TextEncoder().encode("C:\\MUSHclient\\Tiny.fon");
  assert.equal(
    (add as { implementation: (c: WorldContext, a: unknown[]) => unknown }).implementation(ctx, [
      path,
    ]),
    E.eOK,
  );
  assert.deepEqual(families(), [["Tiny Fixed", true]]);
});

// ------------------------------------------------------------ the substitution rule

/** A proportional bitmap family. */
const tinySans = () =>
  buildFon([
    buildFnt({
      family: "Tiny Sans",
      height: 7,
      ascent: 6,
      internalLeading: 1,
      fixed: false,
      width: (c) => 2 + (c % 3),
      pixel: (c, x, y) => (c + x + y) % 2 === 0,
    }),
  ]);

test("substitution: the same answer whatever order the files came in", () => {
  const ask = (lib: FontLibrary, name: string, pitchAndFamily = 0) =>
    lib.create({
      name,
      size: 10,
      bold: false,
      italic: false,
      underline: false,
      strikeout: false,
      charset: 1,
      pitchAndFamily,
    });
  for (const order of [
    [tinyFixedFon, tinySans],
    [tinySans, tinyFixedFon],
  ]) {
    const lib = new FontLibrary();
    for (const make of order) lib.add(make());
    // a family Windows has as fixed pitch: a fixed-pitch substitute
    assert.equal(ask(lib, "Lucida Console").face, "Tiny Fixed");
    assert.equal(ask(lib, "FixedSys").face, "Tiny Fixed");
    // fixed pitch asked by pitch and family (FF_MODERN | FIXED_PITCH)
    assert.equal(ask(lib, "No Such Font", 49).face, "Tiny Fixed");
    // anything else: a proportional one, as Windows gives Arial
    assert.equal(ask(lib, "No Such Font").face, "Tiny Sans");
    assert.equal(ask(lib, "Monaco").face, "Tiny Sans");
    assert.equal(ask(lib, "No Such Font").substitute, true);
  }
  // with only a fixed-pitch family present, everything gets it
  const only = new FontLibrary();
  only.add(tinyFixedFon());
  assert.equal(ask(only, "Arial").face, "Tiny Fixed");
  // the defaults come before other families of the kind
  const lib = new FontLibrary();
  lib.add(tinyFixedFon());
  lib.add(tinySans());
  lib.fixedDefaults = ["Tiny Sans"];
  assert.equal(ask(lib, "Consolas").face, "Tiny Sans");
});

test("a missing font that is the world's output or input font gets a fixed-pitch fallback", () => {
  const files = store({ "C:\\f.fon": tinyFixedFon(), "C:\\s.fon": tinySans() });
  let names = ["Other Output", "Other Input"];
  const m = new Miniwindows({ files, worldFonts: () => names });
  m.AddFont("C:\\f.fon");
  m.AddFont("C:\\s.fon");
  m.WindowCreate("w", 0, 0, 10, 10, 12, 0, 0);
  const face = (name: string) => {
    m.WindowFont("w", "f", name, 9);
    return info(m, "f", 21);
  };
  assert.equal(face("Menlo"), "Tiny Sans");
  names = ["Menlo", "Other Input"];
  assert.equal(face("Menlo"), "Tiny Fixed");
  assert.equal(face(" MENLO "), "Tiny Fixed");
  assert.equal(face("Monaco"), "Tiny Sans");
  names = ["Other Output", "menlo"];
  assert.equal(face("Menlo"), "Tiny Fixed");
  // a family the engine has is given as itself
  names = ["Tiny Sans", "Tiny Sans"];
  assert.equal(face("Tiny Sans"), "Tiny Sans");
  assert.equal(face("Menlo"), "Tiny Sans");
  // a blank name matches nothing
  names = ["", "  "];
  assert.equal(face(""), "Tiny Sans");
  assert.equal(face("  "), "Tiny Sans");
});

test("WindowFontInfo(21) and utils.getfontfamilies agree: the face is always one listed", () => {
  const files = store({ "C:\\a.fon": tinySans() });
  const m = new Miniwindows({ files });
  m.WindowCreate("w", 0, 0, 10, 10, 12, 0, 0);
  for (const name of ["", "Courier", "Dina", "Tiny Sans"]) {
    m.WindowFont("w", "f", name, 9);
    assert.ok(m.fontFamilies().includes(info(m, "f", 21) as string), `${name}: fallback font`);
  }
  m.AddFont("C:\\a.fon");
  for (const name of ["", "Courier", "Dina", "tiny sans"]) {
    m.WindowFont("w", "f", name, 9);
    assert.equal(info(m, "f", 21), "Tiny Sans", name);
    assert.ok(m.fontFamilies().includes(info(m, "f", 21) as string));
  }
});

// ------------------------------------------------------------ the browser's glyph source

/** Stand-ins for the worker's OffscreenCanvas and FontFace, recording what
 * the source asks of them. `status` is what a new FontFace reports at once.
 * `measure` gives the width `measureText` answers for the canvas's font
 * (0.6 of its pixel size by default), and null leaves `measureText` out. */
function fakeScope(
  status: "loaded" | "loading",
  measure: ((font: string) => number) | null = (font) => 0.6 * parseFloat(font),
) {
  const added: string[] = [];
  const fontsSet: string[] = [];
  const measured: string[] = [];
  let resolve: () => void = () => undefined;
  class FakeFontFace {
    status: string = status;
    readonly family: string;
    constructor(family: string, _source: ArrayBuffer) {
      this.family = family;
    }
    load(): Promise<this> {
      return new Promise((r) => {
        resolve = () => {
          this.status = "loaded";
          r(this);
        };
      });
    }
  }
  class FakeCanvas {
    width: number;
    height: number;
    constructor(w: number, h: number) {
      this.width = w;
      this.height = h;
    }
    getContext() {
      return {
        font: "",
        textBaseline: "",
        fillStyle: "",
        clearRect: () => undefined,
        fillText(this: { font: string }) {
          fontsSet.push(this.font);
        },
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          const data = new Uint8ClampedArray(w * h * 4);
          data[3] = 200; // one covered pixel
          return { data };
        },
        ...(measure === null
          ? {}
          : {
              measureText(this: { font: string }, _text: string) {
                measured.push(this.font);
                return { width: measure(this.font) };
              },
            }),
      };
    }
  }
  const scope = {
    fonts: { add: (f: FakeFontFace) => added.push(f.family) },
    FontFace: FakeFontFace,
    OffscreenCanvas: FakeCanvas,
  } as unknown as CanvasScope;
  return { scope, added, fontsSet, measured, finishLoading: () => resolve() };
}

const verdanaFiles = fontFilesOf("Verdana");
test("browser glyphs (stand-ins): each file given once; outlines until the browser has it", {
  skip: verdanaFiles.length ? false : "Verdana is not on this machine",
}, async () => {
  const bytes = fs.readFileSync(verdanaFiles[0]!);
  const file = new FontFile(bytes, 0);
  const font: GlyphFont = {
    family: file.family,
    file: bytes,
    faceIndex: 0,
    bold: true,
    italic: false,
    syntheticBold: !file.isBold,
    syntheticItalic: false,
    ppem: 13,
    ascent: 13,
    descent: 3,
  };
  // a FontFace that is usable at once (as Chromium is expected to make one
  // from bytes): the canvas draws, with the file under WebMUSH's own name
  const now = fakeScope("loaded");
  const src = new CanvasGlyphSource(now.scope);
  src.prepare(bytes);
  src.prepare(bytes);
  assert.equal(now.added.length, 1);
  assert.ok(src.draw(font, 0x41));
  assert.equal(now.fontsSet.length, 1);
  assert.match(now.fontsSet[0]!, /"webmush-font-1"$/);
  // bold is asked of the canvas only when the engine synthesises it
  assert.equal(now.fontsSet[0]!.includes("bold"), font.syntheticBold);

  // a FontFace that loads later (as the specification describes): until
  // then the file's own outlines, exactly as the outline source draws them
  const later = fakeScope("loading");
  const src2 = new CanvasGlyphSource(later.scope);
  const drawn = src2.draw(font, 0x41)!;
  assert.deepEqual(drawn, new OutlineGlyphSource().draw(font, 0x41));
  assert.equal(later.fontsSet.length, 0);
  assert.equal(src2.stateOf(bytes), "loading");
  later.finishLoading();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(src2.stateOf(bytes), "loaded");
  src2.draw(font, 0x41);
  assert.equal(later.fontsSet.length, 1);
});

test("the engine gives an added TrueType file to the glyph source ahead of drawing", {
  skip: verdanaFiles.length ? false : "Verdana is not on this machine",
}, () => {
  const bytes = fs.readFileSync(verdanaFiles[0]!);
  const s = fakeScope("loaded");
  const src = new CanvasGlyphSource(s.scope);
  const m = new Miniwindows({ files: store({ "C:\\v.ttf": bytes }), glyphs: src });
  assert.equal(m.AddFont("C:\\v.ttf"), E.eOK);
  assert.equal(s.added.length, 1);
  // a bitmap font never reaches the browser: it is drawn from its bitmaps
  m.addFont(tinyFixedFon());
  assert.equal(s.added.length, 1);
});

/** The built-in fallback font as the engine gives it to a glyph source: no file. */
const fallbackFont = (ppem: number): GlyphFont => ({
  family: FALLBACK_FAMILY,
  file: null,
  faceIndex: 0,
  bold: false,
  italic: false,
  syntheticBold: false,
  syntheticItalic: false,
  ppem,
  ascent: Math.round(ppem * 0.9),
  descent: Math.round(ppem * 0.3),
});

test("browser glyphs (stand-ins): the built-in fallback font in monospace, scaled to its cell", () => {
  // A digit 9 px wide at 15 px. The fallback font's cell at 15 px is 8 px (half
  // an em, rounded), so it is drawn at 15 * 8 / 9 px.
  const s = fakeScope("loaded", () => 9);
  const src = new CanvasGlyphSource(s.scope);
  assert.ok(src.draw(fallbackFont(15), 0x41));
  assert.ok(src.draw({ ...fallbackFont(15), bold: true, italic: true }, 0x42));
  const size = (15 * 8) / 9;
  assert.deepEqual(s.fontsSet, [`${size}px monospace`, `italic bold ${size}px monospace`]);
  // At that size the digit advances exactly the cell.
  assert.ok(Math.abs((9 * size) / 15 - 8) < 1e-9);
  // Each size is measured once and the answer kept.
  assert.deepEqual(s.measured, ["15px monospace"]);
  assert.ok(src.draw(fallbackFont(20), 0x41));
  assert.deepEqual(s.measured, ["15px monospace", "20px monospace"]);
  assert.equal(s.fontsSet[2], `${(20 * 10) / 9}px monospace`);
  // With a digit of 0.6 em, 20 px with a 10 px cell is drawn at 50 / 3 px.
  const usual = fakeScope("loaded");
  new CanvasGlyphSource(usual.scope).draw(fallbackFont(20), 0x41);
  assert.equal(parseFloat(usual.fontsSet[0]!), (20 * 10) / 12);
});

test("browser glyphs (stand-ins): the fallback font at its own size when monospace cannot be measured", () => {
  for (const measure of [null, () => 0, () => Number.NaN, () => -3]) {
    const s = fakeScope("loaded", measure);
    const src = new CanvasGlyphSource(s.scope);
    assert.ok(src.draw(fallbackFont(20), 0x41));
    assert.deepEqual(s.fontsSet, ["20px monospace"]);
  }
});

// ------------------------------------------------------------ a folder as the font store

test("a folder of the store as the font store: font files only, in name order, by pitch", () => {
  const files = store({
    "C:\\Fonts\\b.FON": tinySans(),
    "C:\\Fonts\\A.fon": tinyFixedFon(),
    "C:\\Fonts\\readme.txt": new Uint8Array(4),
  });
  const fonts = fontFolderStore(
    "C:\\Fonts",
    () => ["b.FON", "readme.txt", "c.otc", "d.fot", "A.fon"],
    (p) => files.read(p),
  );
  assert.deepEqual(fonts.list(), [
    { path: "C:\\Fonts\\A.fon", role: "fixed" },
    { path: "C:\\Fonts\\b.FON", role: "proportional" },
    { path: "C:\\Fonts\\c.otc", role: "proportional" },
    { path: "C:\\Fonts\\d.fot", role: "proportional" },
  ]);
  const m = new Miniwindows();
  assert.deepEqual(loadFonts(m, fonts), ["Tiny Fixed", "Tiny Sans"]);
  m.WindowCreate("w", 0, 0, 10, 10, 12, 0, 0);
  m.WindowFont("w", "f", "Courier New", 9);
  assert.equal(info(m, "f", 21), "Tiny Fixed");
});

// ------------------------------------------------------------ the install folder's font files

/** A proportional bitmap family of this name. */
const sansNamed = (family: string) =>
  buildFon([
    buildFnt({
      family,
      height: 7,
      ascent: 6,
      internalLeading: 1,
      fixed: false,
      width: (c) => 2 + (c % 3),
      pixel: (c, x, y) => (c + x + y) % 2 === 0,
    }),
  ]);

test("the install folder's font files: chosen by extension with case ignored, in name order", () => {
  const names = [
    "g.fot",
    "b.TTF",
    "readme.txt",
    "A.fon",
    "c.Fnt",
    "MUSHclient.exe",
    "e.OTF",
    "d.otc",
    "f.ttc",
    "old.fon.bak",
    "fon",
    "h.otf",
  ];
  assert.deepEqual(fontPaths("C:\\MUSHclient\\", names), [
    "C:\\MUSHclient\\A.fon",
    "C:\\MUSHclient\\b.TTF",
    "C:\\MUSHclient\\c.Fnt",
    "C:\\MUSHclient\\d.otc",
    "C:\\MUSHclient\\e.OTF",
    "C:\\MUSHclient\\f.ttc",
    "C:\\MUSHclient\\g.fot",
    "C:\\MUSHclient\\h.otf",
  ]);
  assert.deepEqual(fontPaths("C:\\MUSHclient", ["b.fon", "C.fon", "a.FON"]), [
    "C:\\MUSHclient\\a.FON",
    "C:\\MUSHclient\\b.fon",
    "C:\\MUSHclient\\C.fon",
  ]);
});

/** A world's miniwindows whose install folder holds these files, with what was reported. */
function openedWith(installed: Record<string, Uint8Array>, local: Record<string, Uint8Array>) {
  // Relative paths start at the install folder.
  const fullPath = (p: string) => (/^[a-z]:/i.test(p) ? p : `C:\\MUSHclient\\${p}`);
  const base = store({ ...installed, ...local });
  const files = { ...base, read: (p: string) => base.read(fullPath(p)), fullPath };
  const failed: string[] = [];
  const session = new MiniwinSession({
    page: { surface: () => undefined, effect: () => undefined },
    scripts: {} as MiniwinScripts,
    files,
    fonts: {
      list: () => [
        ...Object.keys(installed).map((path) => ({ path, role: "fixed" as const })),
        ...Object.keys(local).map((path) => ({ path })),
      ],
      read: (p) => files.read(p),
    },
    fontFailed: (p) => failed.push(p),
  });
  return { m: session.engine, files, failed };
}

test("the install folder's font files: loaded when the world opens, after the installed fonts, as no default", () => {
  const junk = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const { m, failed } = openedWith(
    { "C:\\Windows\\Fonts\\tiny.fon": tinyFixedFon() },
    {
      "C:\\MUSHclient\\a.fon": sansNamed("Zz Sans"),
      "C:\\MUSHclient\\b.ttf": junk,
      "C:\\MUSHclient\\c.fon": sansNamed("Aa Sans"),
    },
  );
  assert.deepEqual(m.fontFamilies(), ["Tiny Fixed", "Zz Sans", "Aa Sans"]);
  // The file that is not a font is left out and reported once.
  assert.deepEqual(failed, ["C:\\MUSHclient\\b.ttf"]);
  m.WindowCreate("w", 0, 0, 40, 20, 12, 0, 0);
  assert.equal(m.WindowFont("w", "z", "Zz Sans", 5), E.eOK);
  assert.equal(info(m, "z", 21), "Zz Sans");
  // Neither is a proportional default: a missing proportional font gets the
  // first proportional family by name, not the first file loaded.
  assert.equal(m.WindowFont("w", "p", "No Such Font", 5), E.eOK);
  assert.equal(info(m, "p", 21), "Aa Sans");
  // The installed font is still the fixed-pitch default.
  assert.equal(m.WindowFont("w", "f", "Courier New", 5), E.eOK);
  assert.equal(info(m, "f", 21), "Tiny Fixed");
});

test("the install folder's font files: a later AddFont of one is eOK and adds nothing more", () => {
  const { m, files } = openedWith({}, { "C:\\MUSHclient\\Tiny.fon": tinyFixedFon() });
  m.WindowCreate("w", 0, 0, 40, 20, 12, 0, 0);
  const numbers = (id: string) => Array.from({ length: 21 }, (_, n) => info(m, id, n + 1));
  assert.equal(m.WindowFont("w", "f", "Tiny Fixed", 4), E.eOK);
  const before = numbers("f");
  assert.equal(before[20], "Tiny Fixed");
  let adds = 0;
  const addFont = m.addFont.bind(m);
  m.addFont = (bytes) => (adds++, addFont(bytes));
  // GetInfo (76) does not report a file only loaded when the world opened.
  assert.equal(m.firstAddedFont(), "");
  assert.equal(m.AddFont("c:\\mushclient\\TINY.FON"), E.eOK);
  assert.equal(adds, 0);
  assert.equal(m.firstAddedFont(), "c:\\mushclient\\TINY.FON");
  // A relative path to the same file is the same.
  assert.equal(m.AddFont("Tiny.fon"), E.eOK);
  assert.equal(adds, 0);
  assert.deepEqual(m.fontFamilies(), ["Tiny Fixed"]);
  assert.equal(m.WindowFont("w", "g", "Tiny Fixed", 4), E.eOK);
  assert.deepEqual(numbers("g"), before);
  // Any other file is added and its faces loaded.
  files.set("C:\\MUSHclient\\fonts\\sans.fon", tinySans());
  assert.equal(m.AddFont("C:\\MUSHclient\\fonts\\sans.fon"), E.eOK);
  assert.equal(adds, 1);
  assert.deepEqual(m.fontFamilies(), ["Tiny Fixed", "Tiny Sans"]);
});

test("the install folder's font files: one that did not load is added by AddFont as any other", () => {
  const { m, files, failed } = openedWith({}, { "C:\\MUSHclient\\Late.fon": new Uint8Array(4) });
  assert.deepEqual(failed, ["C:\\MUSHclient\\Late.fon"]);
  assert.equal(m.AddFont("C:\\MUSHclient\\Late.fon"), E.eFileNotFound);
  files.set("C:\\MUSHclient\\Late.fon", tinyFixedFon());
  assert.equal(m.AddFont("C:\\MUSHclient\\Late.fon"), E.eOK);
  assert.deepEqual(m.fontFamilies(), ["Tiny Fixed"]);
});
