// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Windows bitmap fonts: the reader, on .fon and .fnt files built here byte
// by byte; GDI's choice of size, its scaling and its emboldening and
// slanting.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFnt, tinyFixedFon, tinyPixel } from "./fon-build.test.ts";
import { bitmapIndex, bitmapPixel, readBitmapFont } from "./fon.ts";
import { ansiUnits, FontLibrary, type FontRequest, utf8Units } from "./fonts.ts";

const req = (name: string, size: number, more: Partial<FontRequest> = {}): FontRequest => ({
  name,
  size,
  bold: false,
  italic: false,
  underline: false,
  strikeout: false,
  charset: 1,
  pitchAndFamily: 0,
  ...more,
});

// ------------------------------------------------------------ the reader

test("a .fon: every font resource read, the font directory passed over", () => {
  const faces = readBitmapFont(tinyFixedFon());
  assert.equal(faces.length, 5);
  assert.deepEqual(
    faces.map((f) => [f.family, f.pixHeight, f.weight, f.italic, f.pixWidth]),
    [
      ["Tiny Fixed", 6, 400, false, 4],
      ["Tiny Fixed", 6, 700, false, 4],
      ["Tiny Fixed", 6, 400, true, 4],
      ["Tiny Fixed", 6, 700, true, 4],
      ["Tiny Fixed", 8, 400, false, 5],
    ],
  );
  const f = faces[0]!;
  assert.equal(f.firstChar, 32);
  assert.equal(f.lastChar, 255);
  // pixels as stored: columns one byte wide, high bit leftmost
  for (const c of [65, 66, 200]) {
    for (let y = 0; y < 6; y++) {
      for (let x = 0; x < 4; x++) {
        assert.equal(bitmapPixel(f, bitmapIndex(f, c), x, y), tinyPixel(c, x, y));
      }
    }
  }
  // a byte below the first character is the default character ("?")
  assert.equal(bitmapIndex(f, 0x10), 0x3f - 32);
});

test("a bare .fnt, versions 2.0 and 3.0, wide characters across byte columns", () => {
  for (const version of [0x200, 0x300] as const) {
    const fnt = buildFnt({
      family: "Wide",
      height: 3,
      ascent: 2,
      internalLeading: 0,
      fixed: false,
      width: (c) => (c % 2 ? 11 : 3),
      pixel: (c, x, y) => (x + y + c) % 2 === 0,
      version,
    });
    const [f] = readBitmapFont(fnt);
    assert.equal(f!.family, "Wide");
    assert.equal(f!.widths[bitmapIndex(f!, 65)], 11);
    for (let x = 0; x < 11; x++) {
      assert.equal(bitmapPixel(f!, bitmapIndex(f!, 65), x, 1), (x + 1 + 65) % 2 === 0, `x ${x}`);
    }
  }
});

test("what the reader refuses: a 32-bit executable, a vector font, garbage, a truncated file", () => {
  const pe = new Uint8Array(256);
  pe.set([0x4d, 0x5a]);
  new DataView(pe.buffer).setUint32(0x3c, 64, true);
  pe.set([0x50, 0x45, 0, 0], 64);
  assert.throws(() => readBitmapFont(pe), /32-bit/);
  const vector = buildFnt({
    family: "V",
    height: 2,
    ascent: 2,
    internalLeading: 0,
    fixed: true,
    width: () => 1,
    pixel: () => false,
  });
  vector[66] = 1;
  assert.throws(() => readBitmapFont(vector), /vector/);
  assert.throws(() => new FontLibrary().add(Uint8Array.from([1, 2, 3, 4, 5])), /not a font/);
  assert.throws(() => new FontLibrary().add(tinyFixedFon().subarray(0, 300)));
});

// ------------------------------------------------------------ as GDI makes it

test("a bitmap font's TEXTMETRIC and widths come from the face GDI picks", () => {
  const lib = new FontLibrary();
  assert.deepEqual(lib.add(tinyFixedFon()), ["Tiny Fixed"]);
  // 4 pt is 5 px (MulDiv rounding): the 6 px face exactly (em 5)
  const f = lib.create(req("tiny fixed", 4));
  assert.equal(f.face, "Tiny Fixed");
  assert.equal(f.substitute, false);
  const m = f.metrics;
  assert.deepEqual(
    [m.height, m.ascent, m.descent, m.internalLeading, m.aveCharWidth, m.maxCharWidth, m.weight],
    [6, 5, 1, 1, 4, 4, 400],
  );
  assert.deepEqual(
    [m.overhang, m.digitizedAspectX, m.firstChar, m.lastChar, m.defaultChar, m.breakChar],
    [0, 96, 32, 255, 63, 32],
  );
  assert.equal(m.pitchAndFamily, 0x30); // FF_MODERN, fixed pitch, not TrueType
  assert.equal(f.width(ansiUnits(Uint8Array.from([0x41, 0x80, 0xe9]))), 12);
  // a character outside the font's range has the default character's width
  assert.equal(f.width(utf8Units(Uint8Array.from([0xe2, 0x94, 0x80]))!), 4);
});

test("sizes: the closest face, scaled by whole numbers when much bigger is asked", () => {
  const lib = new FontLibrary();
  lib.add(tinyFixedFon());
  const pick = (size: number) => {
    const m = lib.create(req("Tiny Fixed", size)).metrics;
    return [m.height, m.aveCharWidth, m.digitizedAspectX];
  };
  assert.deepEqual(pick(1), [6, 4, 96]); // 1 px: the smallest face, taller than asked
  assert.deepEqual(pick(5), [8, 5, 96]); // 7 px: the 8 px face (em 7)
  assert.deepEqual(pick(7), [8, 5, 96]); // 9 px: em 7, smaller by 2, beats em 10 doubled
  assert.deepEqual(pick(8), [12, 8, 192]); // 11 px: the 6 px face doubled (em 10)
  assert.deepEqual(pick(11), [18, 12, 288]); // 15 px: the 6 px face tripled (em 15) exactly
  assert.deepEqual(pick(-6), [8, 5, 96]); // a cell height of 8: the 8 px face's cell
});

test("bold and italic: the file's own style, else GDI's emboldening and slant", () => {
  const lib = new FontLibrary();
  lib.add(tinyFixedFon());
  const bold = lib.create(req("Tiny Fixed", 4, { bold: true }));
  assert.equal(bold.syntheticBold, false);
  assert.equal(bold.metrics.aveCharWidth, 4);
  assert.equal(bold.metrics.weight, 700);
  // at 7 px there is only a regular face: emboldened (+1 px) and slanted
  const both = lib.create(req("Tiny Fixed", 5, { bold: true, italic: true }));
  assert.equal(both.syntheticBold, true);
  assert.equal(both.syntheticItalic, true);
  assert.deepEqual(
    [both.metrics.aveCharWidth, both.metrics.weight, both.metrics.overhang, both.metrics.italic],
    [6, 700, 1 + 3, 255],
  );
  assert.equal(both.width([0x41, 0x42]), 12);
  // the glyph: each set pixel and the one right of it, rows shifted by the slant
  const g = both.bitmapGlyph!(0x41)!;
  assert.equal(g.width, 5 + 1 + 3);
  for (let y = 0; y < 8; y++) {
    const shift = Math.floor((8 - 1 - y) / 2);
    for (let x = 0; x < g.width; x++) {
      const src = (sx: number) => sx >= 0 && sx < 5 && tinyPixel(0x41, sx, y);
      const want = src(x - shift) || src(x - shift - 1);
      assert.equal(g.alpha[y * g.width + x] === 255, want, `x ${x} y ${y}`);
    }
  }
});
