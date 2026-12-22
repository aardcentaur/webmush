// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Colour and style codes into runs, and the default colour tables.
//
// The default tables come from MUSHclient's source: the ANSI colours from
// `SetDefaultAnsiColours` and the custom colours from `SetDefaultCustomColours`
// (both in Utilities.cpp), the 256-colour table from `Generate256colours`
// (MUSHclient.cpp). The expected runs follow `InterpretANSIcode` and
// `Interpret256ANSIcode` (ansi.cpp) and `GetStyleRGB` (doc.cpp), including
// their oddities, which are named where a test depends on one.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecoderSettings } from "../api/net.ts";
import { defaultColourTables } from "./colours.ts";
import { decodeEveryWay } from "./decoder-recorder.ts";

const b = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** The runs of each finished line, checked to be the same however the input is chunked. */
function runs(input: string, settings: Partial<DecoderSettings> = {}): string[] {
  const { log, mismatch } = decodeEveryWay(b(input), settings);
  assert.equal(mismatch, null);
  return log.map((l) => l.replace(/^line newline /, ""));
}

const E = "\x1b[";

test("default colour tables", () => {
  const t = defaultColourTables();
  assert.deepEqual(
    t.normal,
    [0x000000, 0x000080, 0x008000, 0x008080, 0x800000, 0x800080, 0x808000, 0xc0c0c0],
  );
  assert.deepEqual(
    t.bold,
    [0x808080, 0x0000ff, 0x00ff00, 0x00ffff, 0xff0000, 0xff00ff, 0xffff00, 0xffffff],
  );
  assert.deepEqual(
    t.customText,
    [
      0x8080ff, 0x80ffff, 0x80ff80, 0xffff80, 0xff8000, 0xc080ff, 0x0000ff, 0xc08000, 0xff00ff,
      0x404080, 0x4080ff, 0x808000, 0x804000, 0x8000ff, 0x008000, 0xff0000,
    ],
  );
  assert.deepEqual(t.customBack, new Array(16).fill(0));
  assert.equal(t.xterm.length, 256);
  assert.deepEqual(t.xterm.slice(0, 16), [...t.normal, ...t.bold]);
  assert.equal(t.xterm[16], 0x000000);
  assert.equal(t.xterm[21], 0xff0000);
  assert.equal(t.xterm[59], 0x5f5f5f);
  assert.equal(t.xterm[196], 0x0000ff);
  assert.equal(t.xterm[231], 0xffffff);
  assert.equal(t.xterm[232], 0x080808);
  assert.equal(t.xterm[255], 0xeeeeee);
});

test("the 16 colours, bold as bright, reset", () => {
  assert.deepEqual(runs(`${E}31mred${E}0m\n${E}1;31mx${E}1m${E}34my${E}22my\n`), [
    `"red" [3:000080/000000/000 0:c0c0c0/000000/000]`,
    `"xyy" [1:0000ff/000000/001 1:ff0000/000000/001 1:800000/000000/000]`,
  ]);
});

test("a style that does not change starts no run; a colour carries over to the next line", () => {
  assert.deepEqual(runs(`${E}31mx${E}31;31mx\nnext\n${E}31;41m${E}39;49mz\n`), [
    `"xx" [2:000080/000000/000]`,
    `"next" [4:000080/000000/000]`,
    `"z" [1:c0c0c0/000000/000]`,
  ]);
});

test("underline, italic and blink, strike-out, and their cancels", () => {
  assert.deepEqual(runs(`${E}4;3;5;9mx${E}22;23;24;27my${E}6mz\n`), [
    `"xyz" [1:c0c0c0/000000/026 1:c0c0c0/000000/020 1:c0c0c0/000000/024]`,
  ]);
});

test("SGR 29 keeps only the strike-out bit, as MUSHclient's code does", () => {
  assert.deepEqual(runs(`${E}1;4;9;29mx\n`), [`"x" [1:c0c0c0/000000/020]`]);
});

test("inverse: the colours arrive swapped; alternative_inverse keeps bold on the background", () => {
  assert.deepEqual(runs(`${E}7;31mx\n${E}0;1;7;31;42my\n`), [
    `"x" [1:000000/000080/008]`,
    `"y" [1:00ff00/000080/009]`,
  ]);
  assert.deepEqual(runs(`${E}1;7;31;42my\n`, { alternativeInverse: true }), [
    `"y" [1:008000/0000ff/009]`,
  ]);
});

test("256 colours: an index is kept in ANSI mode and looked up when drawn", () => {
  assert.deepEqual(runs(`${E}38;5;196mx${E}48;5;21my${E}38;5;1mz${E}38:5:196m${E}1mw\n`), [
    `"xyzw" [1:0000ff/000000/000 1:0000ff/ff0000/000 1:000080/ff0000/000 1:0000ff/ff0000/001]`,
  ]);
});

test("24-bit colours switch the style to RGB", () => {
  assert.deepEqual(runs(`${E}38;2;10;20;30mx${E}32my${E}1;32mz\n`), [
    `"xyz" [1:1e140a/000000/200 1:008000/000000/200 1:00ff00/000000/201]`,
  ]);
  // The other colour is kept as a number, now read as RGB: the default
  // foreground (ANSI white, 7) becomes the colour 7, as in MUSHclient.
  assert.deepEqual(runs(`${E}48;2;1;2;3mx\n`), [`"x" [1:000007/030201/200]`]);
  // In RGB mode with inverse set, an ANSI foreground goes into the background slot.
  assert.deepEqual(runs(`${E}38;2;1;2;3m${E}7m${E}31mx\n`), [`"x" [1:000080/030201/208]`]);
});

test("malformed colour sequences fail as MUSHclient's do", () => {
  assert.deepEqual(runs(`${E}38;5;300;1mx\n${E}38;1;31mx\n`), [
    // out of range: the colour is ignored and the sequence goes on
    `"x" [1:ffffff/000000/001]`,
    // neither 5 nor 2 after 38: the sequence ends there and the rest is text
    `"31mx" [4:ffffff/000000/001]`,
  ]);
});

test("custom_16_is_default_colour: reset and the default colours use custom colour 16", () => {
  const set = { custom16IsDefaultColour: true };
  assert.deepEqual(runs(`x\n${E}31mx${E}0my${E}39mz\n`, set), [
    `"x" [1:ff0000/000000/100]`,
    // 39 from a custom colour converts it to RGB first: the same colour, another style.
    `"xyz" [1:000080/000000/200 1:ff0000/000000/100 1:ff0000/000000/200]`,
  ]);
});

test("colours come from the tables in the settings", () => {
  const t = defaultColourTables();
  const colours = { ...t, normal: t.normal.map((c, i) => (i === 1 ? 0x123456 : c)) };
  assert.deepEqual(runs(`${E}31mx\n`, { colours }), [`"x" [1:123456/000000/000]`]);
});
