// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// MUSHclient's pixel arithmetic: hand-checked cases, including the
// reproduced bugs.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blendBuffers,
  blendPixel,
  bytesPerLine,
  filterBuffer,
  makeTexture,
  MersenneTwister,
} from "./pixelops.ts";

test("the Mersenne Twister matches the reference output for seed 5489", () => {
  // the first outputs of mt19937ar's genrand_int32 with the default seed
  const mt = new MersenneTwister();
  assert.deepEqual([mt.int32(), mt.int32(), mt.int32()], [3499211612, 581869302, 3890346734]);
});

test("Simple_Opacity's macro bug: mode 42 at opacity 0.5 (hand-checked)", () => {
  const rng = new MersenneTwister();
  // blend (r 10, g 200, b 0), base black: green is limited by red, so the
  // condition gA > rA is true and the expansion yields rA itself (10), with
  // no opacity applied; red and blue are blended normally
  const blend = 10 | (200 << 8);
  const got = blendPixel(blend, 0, 42, 0.5, rng);
  assert.equal(got & 0xff, Math.trunc(0.5 * 10 + 0.5));
  assert.equal((got >>> 8) & 0xff, 10);
});

test("colour burn wraps instead of clamping (blending.h line 33)", () => {
  const rng = new MersenneTwister();
  // A = 1, B = 0: 255 - (255 << 8) / 1 is negative as a signed value; as an
  // unsigned long it wraps, and the uint8 cast keeps the low byte
  const v = blendPixel(1, 0, 7, 1, rng) & 0xff;
  assert.equal(v, (255 - (255 << 8)) & 0xff);
});

test("blendBuffers: normal mode copies, unknown mode refuses", () => {
  const rng = new MersenneTwister();
  const a = Uint8Array.from([1, 2, 3, 0]),
    b = Uint8Array.from([9, 9, 9, 0]);
  assert.equal(blendBuffers(a, b, 1, 4, 1, 1, rng), true);
  assert.deepEqual([...b.subarray(0, 3)], [1, 2, 3]);
  assert.equal(blendBuffers(a, b, 1, 4, 99, 1, rng), false);
});

test("filterBuffer: brightness clamps; the horizontal blur leaves the last pixel", () => {
  const rng = new MersenneTwister();
  const per = bytesPerLine(3, 24);
  const buf = Uint8Array.from({ length: per }, (_, i) => (i < 9 ? 250 : 0));
  assert.equal(filterBuffer(buf, 3, 1, per, 7, 10, rng), true);
  assert.deepEqual([...buf.subarray(0, 9)], Array(9).fill(255));
  const row = Uint8Array.from([0, 0, 0, 0, 0, 0, 200, 200, 200, 0, 0, 0]);
  filterBuffer(row, 3, 1, per, 3, 1, rng); // blur, horizontal only
  assert.deepEqual([...row.subarray(6, 9)], [200, 200, 200]); // never written
  assert.equal(filterBuffer(row, 3, 1, per, 99, 1, rng), false);
});

test("makeTexture: (col ^ row) times each channel, low byte", () => {
  const per = bytesPerLine(2, 24),
    buf = new Uint8Array(per * 2);
  makeTexture(0x010203, buf, 2, 2); // r 3, g 2, b 1
  // col 1, DIB row 0: 1 ^ 0 = 1
  assert.deepEqual([...buf.subarray(3, 6)], [1, 2, 3]);
  // col 1, DIB row 1: 1 ^ 1 = 0
  assert.deepEqual([...buf.subarray(per + 3, per + 6)], [0, 0, 0]);
});
