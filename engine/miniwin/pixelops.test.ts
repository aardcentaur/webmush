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
  filterPixel,
  normalizeOpacity,
  textureColour,
} from "./pixelops.ts";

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

test("colour burn wraps instead of clamping (blending.h line 33)", () => {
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
