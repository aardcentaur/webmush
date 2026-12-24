// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// AdjustColour: the five methods with MUSHclient's amounts and limits.

import assert from "node:assert/strict";
import { test } from "node:test";
import { testWorld } from "./world-testing.test.ts";
import { loadVmHost } from "../vm-host/host.ts";

const host = await loadVmHost();
const adjustColour = (color: number, method: number): number => host.adjustColour(color, method);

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
  assert.equal(adjustColour(0x206040, 2), 0x236845);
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
    [0x1b0703, 0x1a0704],
  ] as const) {
    assert.equal(adjustColour(colour, 4), result, colour.toString(16));
  }
  for (const [colour, result] of [
    [0x01290b, 0x002a0a],
    [0x03929f, 0x0095a2],
    [0x0ddffd, 0x0be0ff],
    [0x1f02ea, 0x1d00ec],
    [0x291f01, 0x2a1f00],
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
