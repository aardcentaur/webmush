// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// WindowDrawImageAlpha: what it accepts with the source rectangle given
// whole, and the pixels it draws, at another size and at the image's own, on
// cases small enough to work out by hand. The pixels are blended by the VM module, as in the
// worker. Also WindowBlendImage at opacity 0.
//
// The colours used are 0, 128 and 255 in each channel: an average of black
// and white in equal parts is linear 0.5, which encodes to 188, and 128
// decodes and encodes back to 128.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadVmHost } from "../vm-host/host.ts";
import { E, fitsLong, Miniwindows } from "./engine.ts";
import { encodeBmp } from "./images.ts";

const host = await loadVmHost();

const BLACK = 0x000000,
  WHITE = 0xffffff,
  RED = 0x0000ff,
  GREEN = 0x00ff00,
  BLUE = 0xff0000;
/** Half black, half white, averaged in linear light. */
const HALF = 0xbcbcbc;

/** A 32-bit bitmap file of [COLORREF, alpha] pixels, top row first. */
function bmp32(width: number, height: number, px: readonly (readonly [number, number])[]) {
  const out = new Uint8Array(54 + width * height * 4);
  const dv = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = 0x4d;
  dv.setUint32(2, out.length, true);
  dv.setUint32(10, 54, true);
  dv.setUint32(14, 40, true);
  dv.setInt32(18, width, true);
  dv.setInt32(22, height, true);
  dv.setUint16(26, 1, true);
  dv.setUint16(28, 32, true);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [c, a] = px[y * width + x]!;
      const p = 54 + ((height - 1 - y) * width + x) * 4;
      out[p] = (c >>> 16) & 0xff;
      out[p + 1] = (c >>> 8) & 0xff;
      out[p + 2] = c & 0xff;
      out[p + 3] = a;
    }
  }
  return out;
}

/** A window `width` x `height` of one colour with the files as images. */
function windowWith(
  width: number,
  height: number,
  background: number,
  images: Record<string, Uint8Array>,
  random?: () => number,
): Miniwindows {
  const files = new Map(Object.entries(images).map(([id, bytes]) => [`${id}.bmp`, bytes]));
  const m = new Miniwindows({
    files: { read: (p) => files.get(p) ?? null, write: () => 0 },
    decodeImage: (image, swapAlpha) => host.decodeImage(image, swapAlpha),
    blendScaled: (blend) => host.blendScaled(blend),
    blendPixels: (...args) => host.blendPixels(...args),
    ...(random ? { random: { real: random } } : {}),
  });
  assert.equal(m.WindowCreate("w", 0, 0, width, height, 12, 0, background), E.eOK);
  for (const id of Object.keys(images)) {
    assert.equal(m.WindowLoadImage("w", id, `${id}.bmp`), E.eOK);
  }
  return m;
}

/** The window's pixels, row by row. */
function pixels(m: Miniwindows): number[][] {
  const s = m.surface("w")!;
  const rows: number[][] = [];
  for (let y = 0; y < s.height; y++) {
    const row: number[] = [];
    for (let x = 0; x < s.width; x++) row.push(s.get(x, y));
    rows.push(row);
  }
  return rows;
}

const opaque = (...colours: number[]): [number, number][] => colours.map((c) => [c, 255]);

test("a coordinate must fit a long", () => {
  assert.ok(fitsLong(0));
  assert.ok(fitsLong(-2147483648.9));
  assert.ok(fitsLong(2147483647.9));
  assert.ok(!fitsLong(2147483648));
  assert.ok(!fitsLong(-2147483649));
  assert.ok(!fitsLong(Number.NaN));
  assert.ok(!fitsLong(Number.POSITIVE_INFINITY));
  assert.ok(!fitsLong(Number.NEGATIVE_INFINITY));
});

test("the source's right and bottom come together, and close a rectangle inside the image", () => {
  const m = windowWith(4, 4, BLACK, { i: bmp32(2, 2, opaque(WHITE, WHITE, WHITE, WHITE)) });
  const draw = (sl: number, st: number, sr: number | null, sb: number | null) =>
    m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1, sl, st, sr, sb);
  assert.equal(draw(0, 0, 2, null), E.eBadParameter);
  assert.equal(draw(0, 0, null, 2), E.eBadParameter);
  assert.equal(draw(0, 0, 3, 2), E.eBadParameter); // past the image's right
  assert.equal(draw(0, 0, 2, 3), E.eBadParameter);
  assert.equal(draw(-1, 0, 2, 2), E.eBadParameter);
  assert.equal(draw(0, -1, 2, 2), E.eBadParameter);
  assert.equal(draw(2, 0, 2, 2), E.eBadParameter); // empty
  assert.equal(draw(0, 1, 2, 1), E.eBadParameter);
  assert.equal(draw(0, 0, -2, 2), E.eBadParameter); // 2 - 2: empty
  assert.equal(draw(0, 0, Number.NaN, 2), E.eBadParameter);
  assert.equal(draw(0, 0, 2, 2147483648), E.eBadParameter);
  assert.deepEqual(pixels(m).flat(), new Array(16).fill(BLACK));
  assert.equal(draw(0, 0, 2, 2), E.eOK);
  assert.equal(draw(0, 0, 0, 0), E.eOK); // zero: the image's own edge
  assert.equal(draw(1, 1, 0, 0), E.eOK);
  assert.equal(draw(0, 0, -1, -1), E.eOK); // one in from the edge
});

test("opacity is 0 to 1; at 0 nothing is drawn; an image or window must exist", () => {
  const m = windowWith(2, 2, BLACK, { i: bmp32(1, 1, opaque(WHITE)) });
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1.5, 0, 0, 1, 1), E.eBadParameter);
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, -0.1, 0, 0, 1, 1), E.eBadParameter);
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 0, 0, 0, 1, 1), E.eOK);
  assert.deepEqual(pixels(m).flat(), [BLACK, BLACK, BLACK, BLACK]);
  assert.equal(
    m.WindowDrawImageAlpha("w", "none", 0, 0, 0, 0, 1, 0, 0, 1, 1),
    E.eImageNotInstalled,
  );
  assert.equal(m.WindowDrawImageAlpha("none", "i", 0, 0, 0, 0, 1, 0, 0, 1, 1), E.eNoSuchWindow);
  // an empty destination, or one wholly outside the window, draws nothing
  assert.equal(m.WindowDrawImageAlpha("w", "i", 1, 1, 1, 2, 1, 0, 0, 1, 1), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "i", 5, 5, 9, 9, 1, 0, 0, 1, 1), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "i", -9, -9, -5, -5, 1, 0, 0, 1, 1), E.eOK);
  assert.deepEqual(pixels(m).flat(), [BLACK, BLACK, BLACK, BLACK]);
});

test("one pixel stretched fills the destination with its colour", () => {
  const colour = 0x0080ff; // red 255, green 128, blue 0
  const m = windowWith(4, 3, BLACK, { i: bmp32(1, 1, opaque(colour)) });
  assert.equal(m.WindowDrawImageAlpha("w", "i", 1, 0, 4, 2, 1, 0, 0, 1, 1), E.eOK);
  assert.deepEqual(pixels(m), [
    [BLACK, colour, colour, colour],
    [BLACK, colour, colour, colour],
    [BLACK, BLACK, BLACK, BLACK],
  ]);
});

test("shrinking averages the covered pixels in linear light", () => {
  const m = windowWith(2, 1, RED, { i: bmp32(2, 2, opaque(BLACK, WHITE, WHITE, BLACK)) });
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 1, 1, 1, 0, 0, 2, 2), E.eOK);
  assert.deepEqual(pixels(m), [[HALF, RED]]);
});

test("a destination pixel covers source pixels in proportion", () => {
  // three pixels drawn two wide: each destination pixel covers one source
  // pixel and half of the middle one
  const m = windowWith(2, 1, RED, { i: bmp32(3, 1, opaque(WHITE, BLACK, WHITE)) });
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 2, 1, 1, 0, 0, 3, 1), E.eOK);
  // two thirds white, one third black: linear 2/3, which encodes to 213
  assert.deepEqual(pixels(m), [[0xd5d5d5, 0xd5d5d5]]);
});

test("transparent source pixels let the window through; all transparent leaves it alone", () => {
  const m = windowWith(2, 1, BLACK, {
    half: bmp32(2, 1, [
      [WHITE, 255],
      [WHITE, 0],
    ]),
    none: bmp32(2, 2, [
      [WHITE, 0],
      [WHITE, 0],
      [WHITE, 0],
      [WHITE, 0],
    ]),
  });
  assert.equal(m.WindowDrawImageAlpha("w", "none", 0, 0, 2, 1, 1, 0, 0, 2, 2), E.eOK);
  assert.deepEqual(pixels(m), [[BLACK, BLACK]]);
  // half the pixel is white, half is the black window
  assert.equal(m.WindowDrawImageAlpha("w", "half", 0, 0, 1, 1, 1, 0, 0, 2, 1), E.eOK);
  assert.deepEqual(pixels(m), [[HALF, BLACK]]);
});

test("partly transparent pixels and opacity are applied before averaging", () => {
  const soft: [number, number][] = [
    [WHITE, 128],
    [WHITE, 128],
    [WHITE, 128],
    [WHITE, 128],
  ];
  const m = windowWith(2, 1, BLACK, {
    soft: bmp32(2, 2, soft),
    solid: bmp32(2, 2, opaque(WHITE, WHITE, WHITE, WHITE)),
  });
  // white at alpha 128 over black is 128 in each covered pixel
  assert.equal(m.WindowDrawImageAlpha("w", "soft", 0, 0, 1, 1, 1, 0, 0, 2, 2), E.eOK);
  // opaque white at half opacity over black is 128 as well
  assert.equal(m.WindowDrawImageAlpha("w", "solid", 1, 0, 2, 1, 0.5, 0, 0, 2, 2), E.eOK);
  assert.deepEqual(pixels(m), [[0x808080, 0x808080]]);
});

test("only the part of the destination inside the window is drawn", () => {
  // four pixels drawn eight wide starting three left of the window: window
  // column 0 is destination column 3, the second half of source pixel 1
  const m = windowWith(4, 1, BLACK, { i: bmp32(4, 1, opaque(RED, GREEN, BLUE, WHITE)) });
  assert.equal(m.WindowDrawImageAlpha("w", "i", -3, 0, 5, 1, 1, 0, 0, 4, 1), E.eOK);
  assert.deepEqual(pixels(m), [[GREEN, BLUE, BLUE, WHITE]]);
});

test("at the image's own size the pixels are copied, from where the destination starts", () => {
  const m = windowWith(2, 1, BLACK, {
    i: bmp32(3, 1, [
      [RED, 255],
      [GREEN, 255],
      [WHITE, 128],
    ]),
  });
  // with the rectangle given, a destination left of the window is not moved
  assert.equal(m.WindowDrawImageAlpha("w", "i", -1, 0, 2, 1, 1, 0, 0, 3, 1), E.eOK);
  assert.deepEqual(pixels(m), [[GREEN, 0x808080]]);
  // without it, the destination starts at the window's edge
  assert.equal(m.WindowDrawImageAlpha("w", "i", -1, 0, 2, 1, 1), E.eOK);
  assert.deepEqual(pixels(m), [[RED, GREEN]]);
});

test("an image with no alpha channel is drawn opaque when the rectangle is given", () => {
  const m = windowWith(2, 2, BLACK, { i: encodeBmp(1, 1, Uint32Array.from([GREEN])) });
  // a 24-bit image, a copy of a window, a one-bit image
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1), E.eImageNotInstalled);
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 2, 1, 1, 0, 0, 1, 1), E.eOK);
  assert.deepEqual(pixels(m), [
    [GREEN, GREEN],
    [BLACK, BLACK],
  ]);
  m.WindowCreate("other", 0, 0, 1, 1, 12, 0, BLUE);
  assert.equal(m.WindowImageFromWindow("w", "copy", "other"), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "copy", 0, 1, 2, 2, 1, 0, 0, 1, 1), E.eOK);
  assert.deepEqual(pixels(m)[1], [BLUE, BLUE]);
  // all eight rows 0xff: every bit set, white
  assert.equal(m.WindowCreateImage("w", "m", 255, 255, 255, 255, 255, 255, 255, 255), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "m", 0, 0, 1, 1, 1, 0, 0, 8, 8), E.eOK);
  assert.equal(pixels(m)[0]![0], WHITE);
});

test("an image of very many separate pixels is averaged the same way", () => {
  // 600 x 600, opaque white and transparent pixels alternating along every
  // row: more separate runs of pixels than the blending indexes
  const side = 600;
  const px: [number, number][] = [];
  for (let i = 0; i < side * side; i++) px.push([WHITE, i % 2 === 0 ? 255 : 0]);
  const m = windowWith(2, 1, BLACK, { i: bmp32(side, side, px) });
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 1, 1, 1, 0, 0, side, side), E.eOK);
  assert.deepEqual(pixels(m), [[HALF, BLACK]]);
  // the same image at its own size: every other pixel of the top row
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, side, side, 1, 0, 0, side, side), E.eOK);
  assert.deepEqual(pixels(m), [[WHITE, BLACK]]);
});

test("a large image is drawn, and the module's memory grows for it", () => {
  const side = 1600; // 10 MB of pixels
  const m = windowWith(3, 3, BLACK, {
    i: encodeBmp(side, side, new Uint32Array(side * side).fill(GREEN)),
  });
  const before = host.memory().moduleBytes;
  assert.equal(m.WindowDrawImageAlpha("w", "i", 1, 1, 3, 3, 1, 0, 0, side, side), E.eOK);
  assert.deepEqual(pixels(m), [
    [BLACK, BLACK, BLACK],
    [BLACK, GREEN, GREEN],
    [BLACK, GREEN, GREEN],
  ]);
  assert.ok(host.memory().moduleBytes >= before);
});

test("without the rectangle a 32-bit image is blended at its own size", () => {
  const image = bmp32(2, 2, [
    [RED, 255],
    [WHITE, 128],
    [GREEN, 0],
    [BLUE, 255],
  ]);
  const m = windowWith(3, 3, BLACK, { i: image });
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0), E.eOK);
  // white at alpha 128 over black is 128; alpha 0 leaves the window; the
  // window beyond the image is not touched
  assert.deepEqual(pixels(m), [
    [RED, 0x808080, BLACK],
    [BLACK, BLUE, BLACK],
    [BLACK, BLACK, BLACK],
  ]);
  // at half opacity over black: 255 becomes 128, and the 128 becomes 64
  const half = windowWith(2, 1, BLACK, { i: image });
  assert.equal(half.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 0.5), E.eOK);
  assert.deepEqual(pixels(half), [[0x000080, 0x404040]]);
  // opacity that is not a number is full opacity; opacity 0 draws nothing
  const full = windowWith(2, 1, BLACK, { i: image });
  assert.equal(full.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 0), E.eOK);
  assert.deepEqual(pixels(full), [[BLACK, BLACK]]);
  assert.equal(full.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, Number.NaN), E.eOK);
  assert.deepEqual(pixels(full), [[RED, 0x808080]]);
  assert.equal(full.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1.5), E.eBadParameter);
});

test("without the rectangle the image is drawn from a source corner into the destination", () => {
  const image = bmp32(3, 2, opaque(RED, GREEN, BLUE, WHITE, RED, GREEN));
  const m = windowWith(4, 2, BLACK, { i: image });
  // from (1, 0) of the image, into a destination one pixel in and two wide
  assert.equal(m.WindowDrawImageAlpha("w", "i", 1, 0, 3, 2, 1, 1, 0), E.eOK);
  assert.deepEqual(pixels(m), [
    [BLACK, GREEN, BLUE, BLACK],
    [BLACK, RED, GREEN, BLACK],
  ]);
  // a source corner below zero is the image's corner; one past the image
  // draws nothing; so does an empty destination
  const n = windowWith(2, 1, BLACK, { i: image });
  assert.equal(n.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1, -5, -5), E.eOK);
  assert.deepEqual(pixels(n), [[RED, GREEN]]);
  assert.equal(n.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1, 3, 0), E.eOK);
  assert.equal(n.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1, 0, 2), E.eOK);
  assert.equal(n.WindowDrawImageAlpha("w", "i", 1, 0, 1, 1, 1, 2, 0), E.eOK);
  assert.deepEqual(pixels(n), [[RED, GREEN]]);
  assert.equal(n.WindowDrawImageAlpha("w", "i", 1, 0, 0, 0, 1, 2, 1), E.eOK);
  assert.deepEqual(pixels(n), [[RED, GREEN]]);
  assert.equal(n.WindowDrawImageAlpha("w", "i", 1, 0, 0, 0, 1, 2, 0), E.eOK);
  assert.deepEqual(pixels(n), [[RED, BLUE]]);
});

test("without the rectangle a copy of a window with nothing but a background draws nothing", () => {
  const m = windowWith(2, 1, BLACK, { i: bmp32(1, 1, opaque(WHITE)) });
  m.WindowCreate("other", 0, 0, 2, 1, 12, 0, BLUE);
  assert.equal(m.WindowImageFromWindow("w", "copy", "other"), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "copy", 0, 0, 0, 0), E.eOK);
  assert.deepEqual(pixels(m), [[BLACK, BLACK]]);
});

test("a copy of a window keeps the alpha of the 32-bit images copied to it", () => {
  const image: [number, number][] = [
    [WHITE, 255],
    [WHITE, 0],
    [RED, 128],
  ];
  /** The alpha that a copy of the 4 x 1 window has after `draw`, as grey levels. */
  const alphaAfter = (draw: (m: Miniwindows) => void): number[] => {
    const m = windowWith(4, 1, BLACK, {
      i: bmp32(3, 1, image),
      plain: encodeBmp(3, 1, Uint32Array.from([GREEN, GREEN, GREEN])),
    });
    draw(m);
    m.WindowImageFromWindow("w", "copy", "w");
    assert.equal(m.WindowGetImageAlpha("w", "copy", 0, 0, 0, 0), E.eOK);
    return pixels(m)[0]!.map((c) => c & 0xff);
  };
  const copy = (m: Miniwindows): number => m.WindowDrawImage("w", "i", 0, 0, 0, 0, 1);
  const after = (draw: (m: Miniwindows) => void) => alphaAfter((m) => (copy(m), draw(m)));
  assert.deepEqual(alphaAfter(copy), [255, 0, 128, 0]);
  // The size of the window changes, and what was drawn stays.
  assert.deepEqual(
    after((m) => (m.WindowResize("w", 5, 1, BLACK), m.WindowResize("w", 4, 1, BLACK))),
    [255, 0, 128, 0],
  );
  // Blending an image leaves the alpha alone.
  assert.deepEqual(
    after((m) => m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 0.5)),
    [255, 0, 128, 0],
  );
  assert.deepEqual(
    alphaAfter((m) => m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1)),
    [0, 0, 0, 0],
  );
  // Every other drawing clears it.
  assert.deepEqual(
    after((m) => m.WindowDrawImage("w", "plain", 0, 0, 0, 0, 1)),
    [0, 0, 0, 0],
  );
  assert.deepEqual(
    after((m) => m.WindowRectOp("w", 2, 0, 0, 1, 1, BLUE)),
    [0, 0, 128, 0],
  );
  assert.deepEqual(
    after((m) => m.WindowSetPixel("w", 2, 0, BLUE)),
    [255, 0, 0, 0],
  );
  assert.deepEqual(
    after((m) => m.WindowFilter("w", 0, 0, 0, 0, 7, 40)),
    [0, 0, 0, 0],
  );
});

test("a copy of a window is drawn by its alpha at its own size and opaque when scaled", () => {
  const m = windowWith(4, 1, BLACK, { i: bmp32(1, 1, opaque(WHITE)) });
  m.WindowCreate("other", 0, 0, 2, 1, 12, 0, BLUE);
  m.WindowLoadImage("other", "i", "i.bmp");
  assert.equal(m.WindowDrawImage("other", "i", 0, 0, 0, 0, 1), E.eOK);
  assert.equal(m.WindowGetPixel("other", 0, 0), WHITE);
  assert.equal(m.WindowImageFromWindow("w", "copy", "other"), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "copy", 0, 0, 0, 0), E.eOK);
  assert.deepEqual(pixels(m), [[WHITE, BLACK, BLACK, BLACK]]);
  assert.equal(m.WindowDrawImageAlpha("w", "copy", 0, 0, 4, 1, 1, 0, 0, 2, 1), E.eOK);
  assert.deepEqual(pixels(m), [[WHITE, WHITE, BLUE, BLUE]]);
});

test("a flood fill compares the colors of pixels, not their alpha", () => {
  const m = windowWith(3, 1, BLACK, { i: bmp32(2, 1, opaque(BLACK, RED)) });
  assert.equal(m.WindowDrawImage("w", "i", 0, 0, 0, 0, 1), E.eOK);
  assert.equal(m.WindowRectOp("w", 7, 0, 0, 0, 0, BLACK, GREEN), E.eOK);
  assert.deepEqual(pixels(m), [[GREEN, RED, BLACK]]);
});

test("without the module's blending nothing that needs blending is drawn", () => {
  const files = new Map([["i.bmp", bmp32(1, 1, opaque(WHITE))]]);
  const m = new Miniwindows({
    files: { read: (p) => files.get(p) ?? null, write: () => 0 },
    decodeImage: (image, swapAlpha) => host.decodeImage(image, swapAlpha),
  });
  m.WindowCreate("w", 0, 0, 2, 2, 12, 0, BLACK);
  assert.equal(m.WindowLoadImage("w", "i", "i.bmp"), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1, 0, 0, 1, 1), E.eUnableToLoadImage);
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1), E.eUnableToLoadImage);
  assert.deepEqual(pixels(m).flat(), [BLACK, BLACK, BLACK, BLACK]);
  // what needs no blending answers as with it
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 0, 0, 0, 1, 1), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1, 0, 0, 2, 1), E.eBadParameter);
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 0), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "i", 0, 0, 0, 0, 1, 1, 0), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "i", 1, 1, 1, 1, 1), E.eOK);
  assert.equal(m.WindowDrawImageAlpha("w", "none", 0, 0, 0, 0, 1), E.eImageNotInstalled);
});

test("the host refuses a blend whose rectangles do not fit", () => {
  const blend = {
    image: Uint32Array.from([WHITE, BLACK]),
    imageWidth: 2,
    alpha: null,
    sourceLeft: 0,
    sourceTop: 0,
    sourceWidth: 2,
    sourceHeight: 1,
    scaledWidth: 4,
    scaledHeight: 2,
    offsetX: 0,
    offsetY: 0,
    width: 4,
    height: 2,
    target: new Uint32Array(8).fill(RED),
    targetStride: 4,
    targetLeft: 0,
    targetTop: 0,
    opacity: 1,
  };
  assert.equal(host.blendScaled(blend), true);
  assert.deepEqual([...blend.target], [WHITE, WHITE, BLACK, BLACK, WHITE, WHITE, BLACK, BLACK]);
  const bad = (change: Partial<typeof blend> | { alpha: Uint8Array }) =>
    assert.throws(() => host.blendScaled({ ...blend, ...change }), RangeError);
  bad({ sourceWidth: 3 });
  bad({ sourceLeft: -1 });
  bad({ sourceHeight: 2 });
  bad({ sourceHeight: 0 });
  bad({ imageWidth: 0 });
  bad({ offsetX: 1 });
  bad({ height: 3 });
  bad({ targetLeft: 1 });
  bad({ targetTop: 1 });
  bad({ targetStride: 3 });
  bad({ scaledWidth: 4.5 });
  bad({ opacity: 1.5 });
  bad({ opacity: Number.NaN });
  bad({ alpha: new Uint8Array(1) });
  assert.equal(host.death, null);
});

test("WindowBlendImage at opacity 0 leaves the window as it is, in every mode", () => {
  const image = 0x1ec80a; // red 10, green 200, blue 30
  const window = 0x646464;
  const m = windowWith(2, 1, window, { i: encodeBmp(2, 1, Uint32Array.from([image, image])) });
  for (let mode = 1; mode <= 64; mode++) {
    assert.equal(m.WindowBlendImage("w", "i", 0, 0, 0, 0, mode, 0), E.eOK, `mode ${mode}`);
    assert.deepEqual(pixels(m), [[window, window]], `mode ${mode}`);
  }
  assert.equal(m.WindowBlendImage("w", "i", 0, 0, 0, 0, 65, 0), E.eUnknownOption);
  assert.equal(m.WindowBlendImage("w", "i", 0, 0, 0, 0, 0, 0), E.eUnknownOption);
  assert.equal(m.WindowBlendImage("w", "i", 0, 0, 0, 0, 1, 1), E.eOK);
  assert.deepEqual(pixels(m), [[image, image]]);
});

test("the random numbers dissolve draws are the same at opacity 0", () => {
  const image = encodeBmp(3, 2, new Uint32Array(6).fill(WHITE));
  const draws = (opacity: number): number => {
    let calls = 0;
    const m = windowWith(3, 2, BLACK, { i: image }, () => {
      calls++;
      return 0.5;
    });
    m.WindowBlendImage("w", "i", 0, 0, 0, 0, 4, opacity);
    return calls;
  };
  assert.equal(draws(1), 8);
  assert.equal(draws(0), 8);
});

test("an opacity that is not a number draws as opacity 1", () => {
  const image = encodeBmp(2, 1, Uint32Array.from([0x102030, WHITE]));
  for (let mode = 1; mode <= 64; mode++) {
    const drawn = (opacity: number): number[][] => {
      const m = windowWith(2, 1, 0x405060, { i: image }, () => 0.5);
      assert.equal(m.WindowBlendImage("w", "i", 0, 0, 0, 0, mode, opacity), E.eOK);
      return pixels(m);
    };
    assert.deepEqual(drawn(Number.NaN), drawn(1), `mode ${mode}`);
  }
  const merged = (opacity: number): number[][] => {
    const m = windowWith(2, 1, 0x405060, { i: image });
    assert.equal(m.WindowMergeImageAlpha("w", "i", "i", 0, 0, 0, 0, 0, opacity), E.eOK);
    return pixels(m);
  };
  assert.deepEqual(merged(Number.NaN), merged(1));
});
