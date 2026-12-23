// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// AdjustColour: the five methods with MUSHclient's amounts and limits, and
// the HLS conversion it rests on.

import assert from "node:assert/strict";
import { test } from "node:test";
import { testWorld } from "./world-testing.test.ts";
import { CColor } from "../miniwin/pixelops.ts";
import { adjustColour } from "./functions/colour-adjust.ts";

/** A colour in MUSHclient's converter. */
function converter(colour: number): CColor {
  const c = new CColor();
  c.setRgb(colour & 0xff, (colour >> 8) & 0xff, (colour >> 16) & 0xff);
  return c;
}

/** A colour's hue, luminance and saturation. */
function hls(colour: number): { h: number; l: number; s: number } {
  const c = converter(colour);
  return { h: c.hue(), l: c.luminance(), s: c.saturation() };
}

test("the HLS conversion gives back every colour it is given", () => {
  for (let r = 0; r < 256; r += 5) {
    for (let g = 0; g < 256; g += 7) {
      for (let b = 0; b < 256; b += 3) {
        const c = converter(r | (g << 8) | (b << 16));
        c.hue(); // converts to hue, luminance and saturation
        assert.deepEqual([c.red(), c.green(), c.blue()], [r, g, b]);
      }
    }
  }
});

test("the HLS conversion follows the published model", () => {
  assert.deepEqual(hls(0x0000ff), { h: 0, l: 0.5, s: 1 }); // red
  assert.deepEqual(hls(0x00ff00), { h: 120, l: 0.5, s: 1 }); // green
  assert.deepEqual(hls(0xff0000), { h: 240, l: 0.5, s: 1 }); // blue
  assert.deepEqual(hls(0xffffff), { h: 0, l: 1, s: 0 });
  assert.deepEqual(hls(0x000000), { h: 0, l: 0, s: 0 });
  const pink = hls(0x8080ff); // light red: l 0.75, s 1
  assert.equal(pink.h, 0);
  assert.ok(Math.abs(pink.l - 0.75098) < 1e-4);
  assert.equal(pink.s, 1);
});

test("invert, and an unknown method leaves the colour's low 24 bits", () => {
  assert.equal(adjustColour(0x123456, 1), 0xedcba9);
  assert.equal(adjustColour(0x7f123456, 1), 0xedcba9);
  assert.equal(adjustColour(0x7f123456, 0), 0x123456);
  assert.equal(adjustColour(0x123456, 6), 0x123456);
  assert.equal(adjustColour(-1, 99), 0xffffff);
});

test("lighter and darker move luminance by 0.02, within 0 and 1", () => {
  assert.equal(adjustColour(0x000000, 2), 0x050505); // 0.02 of 255 is 5.1
  assert.equal(adjustColour(0x000000, 3), 0x000000);
  assert.equal(adjustColour(0xffffff, 2), 0xffffff);
  assert.equal(adjustColour(0xffffff, 3), 0xfafafa); // 0.98 of 255 is 249.9
  // pure red: luminance 0.52 keeps red full and lifts green and blue to 10
  assert.equal(adjustColour(0x0000ff, 2), 0x0a0aff);
  assert.equal(adjustColour(0x0000ff, 3), 0x0000f5);
  // the hue is kept
  const c = adjustColour(0x206040, 2);
  const before = hls(0x206040);
  const after = hls(c);
  assert.ok(Math.abs(after.h - before.h) < 2);
  assert.ok(after.l > before.l);
});

test("less and more colour move saturation by 0.05, within 0 and 1", () => {
  assert.equal(adjustColour(0x0000ff, 5), 0x0000ff); // already saturated
  assert.equal(adjustColour(0x0000ff, 4), 0x0606f9);
  assert.equal(adjustColour(0x808080, 4), 0x808080); // grey stays grey
  // a grey has hue 0, so more colour turns it towards red
  assert.equal(adjustColour(0x808080, 5), 0x7a7a86);
});

test("a channel that comes out near a half rounds as MUSHclient's arithmetic rounds it", () => {
  for (const [colour, result] of [
    [0x021212, 0x021211],
    [0x240c6c, 0x250f69],
    [0x54ecd8, 0x59e7d4],
    [0x87630f, 0x836113],
  ] as const) {
    assert.equal(adjustColour(colour, 4), result, colour.toString(16));
  }
  for (const [colour, result] of [
    [0x01290b, 0x002a0a],
    [0x03929f, 0x0095a2],
    [0x0ddffd, 0x0be0ff],
    [0x1f02ea, 0x1e00ec],
  ] as const) {
    assert.equal(adjustColour(colour, 5), result, colour.toString(16));
  }
});

test("AdjustColour from Lua: numbers as C long and short", async () => {
  const w = await testWorld({});
  assert.deepEqual(
    w.lua(
      null,
      `return AdjustColour (0x123456, 1), AdjustColour (0, 2), AdjustColour (0x123456, 1.9),
              AdjustColour (0x123456, 65537), AdjustColour (0x0000FF, 4)`,
    ),
    [0xedcba9, 0x050505, 0xedcba9, 0xedcba9, 0x0606f9],
  );
  assert.match(
    String(w.lua(null, `local ok, e = pcall (AdjustColour, "x", 1) return e`)[0]),
    /bad argument #1 to '\?' \(number expected, got string\)/,
  );
});
