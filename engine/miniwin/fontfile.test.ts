// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Font files with Macintosh or Unicode names and character maps, and files
// with no OS/2 table. Most files here are invented. The last tests read a
// Mac's own fixed-pitch fonts and are skipped, naming the font, on a machine
// that lacks them.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FontFile } from "./fontfile.ts";
import { type Font, FontLibrary } from "./fonts.ts";
import { fontFolderStore } from "./fonts-runtime.ts";
import { OutlineGlyphSource } from "./glyphs.ts";
import { fs } from "./node-support.test.ts";
import { buildTtf, type NameRecord, utf16be } from "./ttf-build.test.ts";

const windows = (id: number, s: string, language = 0x409): NameRecord => ({
  platform: 3,
  encoding: 1,
  language,
  id,
  bytes: utf16be(s),
});
const unicode = (id: number, s: string): NameRecord => ({
  platform: 0,
  encoding: 3,
  language: 0,
  id,
  bytes: utf16be(s),
});
const roman = (id: number, bytes: string | readonly number[], language = 0): NameRecord => ({
  platform: 1,
  encoding: 0,
  language,
  id,
  bytes: typeof bytes === "string" ? Array.from(bytes, (c) => c.charCodeAt(0)) : bytes,
});

/** The family and subfamily read from a file with these name records. */
function namesFrom(names: readonly NameRecord[]): [string, string] {
  const f = new FontFile(buildTtf({ family: "unused", names }));
  return [f.family, f.subfamily];
}

function create(lib: FontLibrary, name: string, bold = false, italic = false): Font {
  return lib.create({
    name,
    size: 10,
    bold,
    italic,
    underline: false,
    strikeout: false,
    charset: 1,
    pitchAndFamily: 0,
  });
}

test("a file with only Macintosh names gives them, English first", () => {
  assert.deepEqual(namesFrom([roman(1, "Mono"), roman(2, "Gras", 1), roman(2, "Bold")]), [
    "Mono",
    "Bold",
  ]);
});

test("a Macintosh name's bytes above 0x7F are Mac OS Roman", () => {
  // 0x8E is e acute, 0xA5 a bullet and 0xDE the fi ligature.
  assert.equal(namesFrom([roman(1, [0x43, 0x8e, 0xa5, 0xde])])[0], "C\u00e9\u2022\ufb01");
});

test("a Windows name is taken before a Unicode one and a Unicode one before a Macintosh one", () => {
  assert.deepEqual(
    namesFrom([
      unicode(1, "Unicode"),
      roman(1, "Mac"),
      windows(1, "Fenster", 0x407),
      windows(1, "Windows"),
      windows(1, "Fenetre", 0x40c),
    ]),
    ["Windows", ""],
  );
  assert.deepEqual(namesFrom([roman(1, "Mac"), roman(2, "Bold"), unicode(1, "Uni\u0142")]), [
    "Uni\u0142",
    "Bold",
  ]);
  // Each name is chosen by itself.
  assert.deepEqual(namesFrom([roman(1, "Mac"), roman(2, "Plain"), windows(2, "Regular")]), [
    "Mac",
    "Regular",
  ]);
});

test("a file with only a Unicode character map is read by it", () => {
  const f = new FontFile(buildTtf({ family: "U", cmap: [0, 3] }));
  assert.equal(f.glyphFor(0x41), 1);
  assert.equal(f.glyphFor(0x20), 2);
  assert.equal(f.cmapSymbol, false);
  // A Macintosh character map is not read.
  assert.equal(new FontFile(buildTtf({ family: "M", cmap: [1, 0] })).cmap.size, 0);
});

test("a file with no OS/2 table takes those values from its other tables", () => {
  const f = new FontFile(buildTtf({ family: "Bare", os2: false, spaceAdvance: 0 }));
  assert.deepEqual(f.os2, {
    xAvgCharWidth: 1000, // the space is 0 wide and not counted
    usWeightClass: 400,
    fsSelection: 0x40,
    familyClass: 0,
    panose: new Uint8Array(10),
    usFirstCharIndex: 0x20,
    usLastCharIndex: 0x7e,
    winAscent: 800,
    winDescent: 200,
    strikeoutSize: 50,
    strikeoutPosition: 250,
  });
  assert.deepEqual([f.isBold, f.isItalic], [false, false]);
  const both = new FontFile(buildTtf({ family: "Bare", style: "Bold Italic", os2: false }));
  assert.deepEqual([both.isBold, both.isItalic, both.os2.usWeightClass], [true, true, 700]);
});

test("a file with no OS/2 table measures as the same file with one", () => {
  const metrics = (os2: boolean) => {
    const lib = new FontLibrary();
    lib.add(buildTtf({ family: "Bare", os2 }));
    return create(lib, "Bare").metrics;
  };
  assert.deepEqual(metrics(false), metrics(true));
});

test("equal widths make a face fixed pitch only without OS/2 or a Windows character map", () => {
  const fixed = (spec: object) =>
    new FontFile(buildTtf({ family: "P", postFixed: false, ...spec })).isFixedPitch;
  assert.equal(fixed({ os2: false }), true);
  assert.equal(fixed({ cmap: [0, 3] }), true);
  assert.equal(fixed({ os2: false, spaceAdvance: 500 }), false);
  assert.equal(fixed({}), false);
});

for (const [family, path] of [
  ["Menlo", "/System/Library/Fonts/Menlo.ttc"],
  ["Monaco", "/System/Library/Fonts/Monaco.ttf"],
  ["Courier", "/System/Library/Fonts/Courier.ttc"],
] as const) {
  const skip = fs.existsSync(path) ? false : `the Mac's ${family} is not on this machine`;

  test(`the Mac's ${family} loads as a fixed-pitch font`, { skip }, () => {
    const bytes = fs.readFileSync(path);
    const lib = new FontLibrary();
    assert.deepEqual(lib.add(bytes), [family]);
    const f = create(lib, family);
    assert.equal(f.substitute, false);
    assert.equal(f.metrics.pitchAndFamily & 1, 0);
    assert.equal(f.advance(0x69), 8);
    assert.equal(f.advance(0x57), 8);
    assert.equal(f.metrics.aveCharWidth, 8);
    const { height } = f.metrics;
    assert.ok(height >= 13 && height <= 21, `height ${height}`);
    const folder = fontFolderStore(
      "C:\\Fonts",
      () => ["mac.ttc"],
      () => bytes,
    );
    assert.equal(folder.list()[0]?.role, "fixed");
  });

  if (family === "Monaco") continue; // It has one face.
  test(`the Mac's ${family} has its own bold and italic faces, each drawn`, { skip }, () => {
    const lib = new FontLibrary();
    lib.add(fs.readFileSync(path));
    const source = new OutlineGlyphSource();
    const drawn = new Set<string>();
    const faces: number[] = [];
    for (const [bold, italic] of [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ] as const) {
      const f = create(lib, family, bold, italic);
      assert.deepEqual([f.syntheticBold, f.syntheticItalic], [false, false]);
      assert.deepEqual([f.file!.isBold, f.file!.isItalic], [bold, italic]);
      faces.push(f.file!.faceIndex);
      const glyph = source.draw(
        {
          family,
          file: f.file!.bytes,
          faceIndex: f.file!.faceIndex,
          bold,
          italic,
          syntheticBold: false,
          syntheticItalic: false,
          ppem: f.ppem,
          ascent: f.metrics.ascent,
          descent: f.metrics.descent,
        },
        0x52,
      );
      drawn.add(glyph!.alpha.join());
    }
    assert.deepEqual(faces, [0, 1, 2, 3]);
    assert.equal(drawn.size, 4);
  });
}
