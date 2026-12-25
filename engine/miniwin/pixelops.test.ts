// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// MUSHclient's pixel arithmetic: hand-checked cases, including the
// reproduced bugs.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blendBuffers as blendBuffersWith,
  blendPixel as blendPixelWith,
  type BlendPixels,
  bytesPerLine,
  filterBuffer,
  filterPixel,
  normalizeOpacity,
  textureColour,
  type RandomSource,
} from "./pixelops.ts";
import { loadVmHost } from "../vm-host/host.ts";

const host = await loadVmHost();
const blendPixels: BlendPixels = (...args) => host.blendPixels(...args);
const blendBuffers = (
  a: Uint8Array,
  b: Uint8Array,
  height: number,
  perLine: number,
  mode: number,
  opacity: number,
  rng: RandomSource,
): boolean => blendBuffersWith(a, b, height, perLine, mode, opacity, rng, blendPixels);
const blendPixel = (
  blend: number,
  base: number,
  mode: number,
  opacity: number,
  rng: RandomSource,
): number => blendPixelWith(blend, base, mode, opacity, rng, blendPixels);

/** A generator that gives the same number each time and counts its calls. */
function counted(value = 0.25): { real(): number; calls: number } {
  return {
    calls: 0,
    real() {
      this.calls++;
      return value;
    },
  };
}

test("Simple_Opacity's macro bug: mode 42 at opacity 0.5 (hand-checked)", () => {
  const rng = counted();
  // blend (r 10, g 200, b 0), base black: green is limited by red, so the
  // condition gA > rA is true and the expansion yields rA itself (10), with
  // no opacity applied; red and blue are blended normally
  const blend = 10 | (200 << 8);
  const got = blendPixel(blend, 0, 42, 0.5, rng);
  assert.equal(got & 0xff, Math.trunc(0.5 * 10 + 0.5));
  assert.equal((got >>> 8) & 0xff, 10);
});

test("colour burn wraps instead of clamping (Blend_ColorBurn, blending.h)", () => {
  const rng = counted();
  // A = 1, B = 0: 255 - (255 << 8) / 1 is negative as a signed value; as an
  // unsigned long it wraps, and the uint8 cast keeps the low byte
  const v = blendPixel(1, 0, 7, 1, rng) & 0xff;
  assert.equal(v, (255 - (255 << 8)) & 0xff);
});

test("blendBuffers: normal mode copies, unknown mode refuses", () => {
  const rng = counted();
  const a = Uint8Array.from([1, 2, 3, 0]),
    b = Uint8Array.from([9, 9, 9, 0]);
  assert.equal(blendBuffers(a, b, 1, 4, 1, 1, rng), true);
  assert.deepEqual([...b.subarray(0, 3)], [1, 2, 3]);
  assert.equal(blendBuffers(a, b, 1, 4, 99, 1, rng), false);
});

test("filterBuffer: brightness clamps; the horizontal blur leaves the last pixel", () => {
  const rng = counted();
  const per = bytesPerLine(3, 24);
  const buf = Uint8Array.from({ length: per }, (_, i) => (i < 9 ? 250 : 0));
  assert.equal(filterBuffer(buf, 3, 1, per, 7, 10, rng), true);
  assert.deepEqual([...buf.subarray(0, 9)], Array(9).fill(255));
  const row = Uint8Array.from([0, 0, 0, 0, 0, 0, 200, 200, 200, 0, 0, 0]);
  filterBuffer(row, 3, 1, per, 3, 1, rng); // blur, horizontal only
  assert.deepEqual([...row.subarray(6, 9)], [200, 200, 200]); // never written
  assert.equal(filterBuffer(row, 3, 1, per, 99, 1, rng), false);
});

test("textureColour: (col ^ row) times each channel, low byte", () => {
  const colour = 0x010203; // r 3, g 2, b 1
  assert.equal(textureColour(colour, 1, 0), 0x010203);
  assert.equal(textureColour(colour, 1, 1), 0);
  assert.equal(textureColour(0x0000ff, 5, 1), 0xfc); // 4 * 255, low byte
});

test("the random numbers each operation draws", () => {
  const draws = (run: (rng: ReturnType<typeof counted>) => unknown): number => {
    const rng = counted();
    run(rng);
    return rng.calls;
  };
  // Noise draws for every byte of the buffer, padding included, and
  // monochrome noise for every pixel.
  const filter = (width: number, height: number, operation: number) =>
    draws((rng) => {
      const per = bytesPerLine(width, 24);
      filterBuffer(new Uint8Array(per * height), width, height, per, operation, 50, rng);
    });
  assert.equal(filter(1, 2, 1), 8);
  assert.equal(filter(3, 2, 1), 24);
  assert.equal(filter(3, 2, 2), 6);
  // Dissolve draws once more on a row whose width leaves three bytes of padding.
  const dissolve = (width: number) =>
    draws((rng) => {
      const per = bytesPerLine(width, 24);
      blendBuffers(new Uint8Array(per * 2), new Uint8Array(per * 2), 2, per, 4, 0.5, rng);
    });
  assert.deepEqual([1, 2, 3, 4, 7].map(dissolve), [2, 4, 8, 8, 16]);
  assert.equal(
    draws((rng) => filterPixel(0x808080, 1, 50, rng)),
    3,
  );
  assert.equal(
    draws((rng) => filterPixel(0x808080, 2, 50, rng)),
    1,
  );
  assert.equal(
    draws((rng) => blendPixel(1, 2, 4, 0.5, rng)),
    1,
  );
});

test("blendPixel at opacity 0 is the base colour, and dissolve still draws one number", () => {
  for (let mode = 1; mode <= 64; mode++) {
    const rng = counted(0);
    assert.equal(blendPixel(0x102030, 0x405060, mode, 0, rng), 0x405060, `mode ${mode}`);
    assert.equal(rng.calls, mode === 4 ? 1 : 0, `mode ${mode}`);
  }
  const rng = counted(0);
  assert.equal(blendPixel(1, 2, 65, 0, rng), -1);
  assert.equal(blendPixel(1, 2, 4, -0.5, rng), -2);
  assert.equal(rng.calls, 0);
});

test("an opacity that is not a number counts as 1", () => {
  assert.equal(normalizeOpacity(Number.NaN), 1);
  assert.equal(normalizeOpacity(0), 0);
  assert.equal(normalizeOpacity(0.5), 0.5);
  assert.equal(normalizeOpacity(1), 1);
  assert.equal(normalizeOpacity(-0.001), null);
  assert.equal(normalizeOpacity(1.001), null);
  for (let mode = 1; mode <= 64; mode++) {
    assert.equal(
      blendPixel(0x102030, 0x405060, mode, Number.NaN, counted()),
      blendPixel(0x102030, 0x405060, mode, 1, counted()),
      `mode ${mode}`,
    );
  }
  assert.equal(blendPixel(0x102030, 0x405060, 4, Number.NaN, counted()), 0x102030);
});

/** Modes 1 to 64, in order, at opacity 1 and 0.5. */
const FULL = [
  0x7828c8, 0x7d7d91, 0x7c7e95, 0x7828c8, 0x78285a, 0x3d2046, 0xf5df2c, 0x000023, 0xf6f963,
  0x000023, 0x82d2c8, 0xbedadc, 0xf6faff, 0xfafaff, 0xf5e3ff, 0xfafaff, 0x7bb48d, 0x7eb87a,
  0x7a41b8, 0x7a6fcf, 0x7323ea, 0x825090, 0x0000ff, 0x0aaa6e, 0x80b995, 0x7323f2, 0x7dcd93,
  0x7dcd77, 0x7323de, 0xfafadc, 0xf55591, 0x7222ea, 0xfafa92, 0x000048, 0xfafada, 0x82d2c8,
  0x82285a, 0x78d25a, 0x8228c8, 0x78285a, 0x78d2c8, 0x7828c8, 0x7828c8, 0x7828c8, 0x7828c8,
  0x2828c8, 0x7828c8, 0x782828, 0x782878, 0x782850, 0x0000c8, 0x002800, 0x780000, 0x782800,
  0x7800c8, 0x0028c8, 0xc8c8c8, 0x282828, 0x787878, 0x965ad2, 0x7fdc50, 0x9650dc, 0x61bd33,
  0x000000,
];
const HALF = [
  0x7d7d91, 0x80a876, 0x7fa878, 0x7828c8, 0x7d7d5a, 0x607950, 0xbcd943, 0x41693f, 0xbce65f,
  0x41693f, 0x82d291, 0xa0d69b, 0xbce6ad, 0xbee6ad, 0xbcdbad, 0xbee6ad, 0x7fc374, 0x80c56a,
  0x7e8a89, 0x7ea195, 0x7b7ba2, 0x829175, 0x4169ad, 0x46be64, 0x81c678, 0x7b7ba6, 0x80d077,
  0x80d069, 0x7b7b9c, 0xbee69b, 0xbc9476, 0x7a7aa2, 0xbee676, 0x416951, 0xbee69a, 0x82d291,
  0x827d5a, 0x7dd25a, 0x827d91, 0x7d7d5a, 0x7dd291, 0x7d9191, 0x7d9191, 0x7d9191, 0xb97d91,
  0x287d91, 0xb97d91, 0x7d7d28, 0x7d7d78, 0x7d7d50, 0x416991, 0x417d2d, 0x7d692d, 0x7d7d2d,
  0x7d6991, 0x417d91, 0xa5cd91, 0x557d41, 0x7da569, 0x8c9696, 0x81d755, 0x8c919b, 0x72c847,
  0x41692d,
];

test("every blend mode of one color onto another, at full and half opacity", () => {
  // red, green and blue of 200, 40, 120 onto 90, 210, 130
  const blend = 0x7828c8;
  const base = 0x82d25a;
  const at = (opacity: number): number[] =>
    Array.from({ length: 64 }, (_, i) => blendPixel(blend, base, i + 1, opacity, counted()));
  assert.deepEqual(at(1), FULL);
  assert.deepEqual(at(0.5), HALF);
});

test("the host refuses dissolve, unknown modes and buffers of different shapes", () => {
  const a = new Uint8Array(8);
  for (const mode of [0, 4, 65]) assert.equal(host.blendPixels(a, a.slice(), 4, mode, 1), false);
  assert.equal(host.blendPixels(a, a.slice(), 4, 1, 1), true);
  assert.throws(() => host.blendPixels(a, new Uint8Array(4), 4, 1, 1), RangeError);
  assert.throws(() => host.blendPixels(a, a.slice(), 3, 1, 1), RangeError);
  assert.throws(() => host.blendPixels(a, a.slice(), 0, 1, 1), RangeError);
  assert.equal(host.death, null);
});
