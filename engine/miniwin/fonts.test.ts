// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The font reader: MUSHclient's point-to-pixel rule, text decoding and font
// substitution. A font this machine lacks is skipped, with its name in the
// skip reason.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ansiUnits, FontLibrary, lfHeightFor, utf8Units, wantsFixedPitch } from "./fonts.ts";
import { fontFilesOf, fs } from "./node-support.test.ts";

test("point sizes: cut to whole points, then 96 dpi, MulDiv rounding", () => {
  assert.equal(lfHeightFor(10), -13);
  assert.equal(lfHeightFor(7.5), -9); // 7 pt
  assert.equal(lfHeightFor(9.75), -12); // 9 pt
  assert.equal(lfHeightFor(0), -13); // 0 means 10
  assert.equal(lfHeightFor(0.5), 0);
  assert.equal(lfHeightFor(-10), 13);
  assert.equal(lfHeightFor(72), -96);
});

test("text: Windows-1252 for ANSI; MUSHclient's UTF-8 check", () => {
  assert.deepEqual(
    ansiUnits(Uint8Array.from([0x41, 0x80, 0x98, 0xe9])),
    [0x41, 0x20ac, 0x02dc, 0xe9],
  );
  assert.deepEqual(utf8Units(Uint8Array.from([0x63, 0xc3, 0xa9])), [0x63, 0xe9]);
  assert.deepEqual(utf8Units(Uint8Array.from([0xf0, 0x9f, 0x98, 0x80])), [0xd83d, 0xde00]);
  assert.equal(utf8Units(Uint8Array.from([0x61, 0xff, 0x62])), null);
  assert.equal(utf8Units(Uint8Array.from([0xc0, 0x80])), null); // overlong
  assert.equal(utf8Units(Uint8Array.from([0xed, 0xa0, 0x80])), null); // surrogate
  assert.equal(utf8Units(Uint8Array.from([0xe2, 0x94])), null); // cut short
});

test("a library with no files still makes a font (built-in fallback font)", () => {
  const f = new FontLibrary().create({
    name: "Nothing",
    size: 10,
    bold: false,
    italic: false,
    underline: false,
    strikeout: false,
    charset: 1,
    pitchAndFamily: 0,
  });
  assert.equal(f.substitute, true);
  assert.equal(f.ppem, 13);
});

test("a request is fixed pitch by its pitch bits, or by the modern family when they are 0", () => {
  const wants = [16, 17, 18, 48, 49, 50].map((v) => [v, wantsFixedPitch(v)]);
  assert.deepEqual(wants, [
    [16, false],
    [17, true],
    [18, false],
    [48, true],
    [49, true],
    [50, false],
  ]);
});

const courierFiles = fontFilesOf("Courier New");
test("substitution: a missing family gets Arial, fixed pitch gets Courier New", {
  skip:
    fontFilesOf("Arial").length && courierFiles.length
      ? false
      : "Arial or Courier New is not installed here",
}, () => {
  const lib = new FontLibrary();
  for (const p of [...fontFilesOf("Arial"), ...courierFiles]) lib.add(fs.readFileSync(p));
  const req = {
    size: 10,
    bold: false,
    italic: false,
    underline: false,
    strikeout: false,
    charset: 1,
  };
  assert.equal(
    lib.create({ ...req, name: "No Such Font WebMUSH", pitchAndFamily: 0 }).face,
    "Arial",
  );
  assert.equal(
    lib.create({ ...req, name: "No Such Font WebMUSH", pitchAndFamily: 49 }).face,
    "Courier New",
  );
  assert.equal(lib.create({ ...req, name: "", pitchAndFamily: 34 }).face, "Arial");
});
