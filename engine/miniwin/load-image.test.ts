// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// WindowLoadImage and WindowLoadImageMemory with the module's copy of
// Fiendish's MUSHclient image loader. The image format (BMP, PNG or TGA) is
// determined by the file's first few bytes, whereas Nick Gammon's MUSHclient uses
// the file extension. Each case reads the loaded image back through
// WindowImageInfo, WindowDrawImage and WindowGetImageAlpha.

import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { loadVmHost } from "../vm-host/host.ts";
import { E, Miniwindows } from "./engine.ts";

const host = await loadVmHost();

/** A window of `width` x `height` with the files as its store. */
function windowWith(width: number, height: number, files: Record<string, Uint8Array>): Miniwindows {
  const m = new Miniwindows({
    files: { read: (p) => files[p] ?? null, write: () => true },
    decodeImage: (image, swapAlpha) => host.decodeImage(image, swapAlpha),
  });
  assert.equal(m.WindowCreate("w", 0, 0, width, height, 12, 0, 0x123456), E.eOK);
  return m;
}

/** The image's colours as COLORREF values, row by row, drawn at its own size. */
function colours(m: Miniwindows, id: string): number[][] {
  const width = m.WindowImageInfo("w", id, 2) as number;
  const height = m.WindowImageInfo("w", id, 3) as number;
  assert.equal(m.WindowDrawImage("w", id, 0, 0, 0, 0, 1), E.eOK);
  return Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => m.WindowGetPixel("w", x, y)),
  );
}

/** The image's alpha values, row by row. */
function alphas(m: Miniwindows, id: string): number[][] {
  const width = m.WindowImageInfo("w", id, 2) as number;
  const height = m.WindowImageInfo("w", id, 3) as number;
  assert.equal(m.WindowGetImageAlpha("w", id, 0, 0, 0, 0), E.eOK);
  return Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => m.WindowGetPixel("w", x, y) & 0xff),
  );
}

/** Bits per pixel and bytes per row, as WindowImageInfo reports them. */
function depth(m: Miniwindows, id: string): [unknown, unknown] {
  return [m.WindowImageInfo("w", id, 6), m.WindowImageInfo("w", id, 4)];
}

/** A BMP file with a 40-byte header, or a longer one ending in bit masks. */
function bmp(options: {
  width: number;
  height: number;
  bits: number;
  compression?: number;
  palette?: number[];
  masks?: number[];
  headerSize?: number;
  rows: number[][];
}): Uint8Array {
  const { width, height, bits, compression = 0, palette = [], masks = [] } = options;
  const headerSize = options.headerSize ?? 40;
  const stride = Math.floor((width * bits + 31) / 32) * 4;
  const separateMasks = headerSize === 40 ? masks.length * 4 : 0;
  const offset = 14 + headerSize + separateMasks + palette.length * 4;
  const pixelBytes = options.rows.length * stride;
  const out = new Uint8Array(offset + (compression === 1 ? options.rows[0]!.length : pixelBytes));
  const v = new DataView(out.buffer);
  out.set([0x42, 0x4d]);
  v.setUint32(2, out.length, true);
  v.setUint32(10, offset, true);
  v.setUint32(14, headerSize, true);
  v.setInt32(18, width, true);
  v.setInt32(22, height, true);
  v.setUint16(26, 1, true);
  v.setUint16(28, bits, true);
  v.setUint32(30, compression, true);
  v.setUint32(46, palette.length, true);
  masks.forEach((m, i) => {
    v.setUint32(14 + 40 + i * 4, m, true);
  });
  palette.forEach((c, i) => {
    v.setUint32(14 + headerSize + separateMasks + i * 4, c, true);
  });
  if (compression === 1) out.set(options.rows[0]!, offset);
  else options.rows.forEach((r, y) => out.set(r, offset + y * stride));
  return out;
}

/** A 32-bit TGA of blue, green, red and alpha bytes, top row first. */
function tga(width: number, height: number, pixels: number[]): Uint8Array {
  const header = [0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, width, 0, height, 0, 32, 40];
  return Uint8Array.from([...header, ...pixels]);
}

/** A PNG of one IDAT chunk, its rows unfiltered. */
function png(options: {
  width: number;
  height: number;
  bitDepth: number;
  colourType: number;
  rows: number[][];
  palette?: number[];
  transparency?: number[];
}): Uint8Array {
  const chunk = (type: string, body: number[] | Uint8Array): number[] => {
    const data = Uint8Array.from([...Buffer.from(type, "latin1"), ...body]);
    const length = body.length;
    const crc = crc32(data);
    return [
      length >>> 24,
      (length >>> 16) & 255,
      (length >>> 8) & 255,
      length & 255,
      ...data,
      crc >>> 24,
      (crc >>> 16) & 255,
      (crc >>> 8) & 255,
      crc & 255,
    ];
  };
  const { width, height } = options;
  const ihdr = [0, 0, 0, width, 0, 0, 0, height, options.bitDepth, options.colourType, 0, 0, 0];
  const raw = Uint8Array.from(options.rows.flatMap((r) => [0, ...r]));
  return Uint8Array.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", ihdr),
    ...(options.palette ? chunk("PLTE", options.palette) : []),
    ...(options.transparency ? chunk("tRNS", options.transparency) : []),
    ...chunk("IDAT", deflateSync(raw)),
    ...chunk("IEND", []),
  ]);
}

test("a 24-bit bottom-up BMP loads with its rows the right way up", () => {
  const file = bmp({
    width: 2,
    height: 2,
    bits: 24,
    rows: [
      [0, 0, 255, 0, 255, 0, 0, 0],
      [255, 0, 0, 255, 255, 255, 0, 0],
    ],
  });
  const m = windowWith(4, 4, { "a.bmp": file });
  assert.equal(m.WindowLoadImage("w", "i", "a.bmp"), E.eOK);
  assert.deepEqual(depth(m, "i"), [24, 8]);
  assert.deepEqual(colours(m, "i"), [
    [0xff0000, 0xffffff],
    [0x0000ff, 0x00ff00],
  ]);
});

test("palette BMPs of 8, 4 and 1 bits keep their depth and take colours from the palette", () => {
  const palette = [0x00ff0000, 0x0000ff00, 0x000000ff];
  const files = {
    "8.bmp": bmp({ width: 3, height: 1, bits: 8, palette, rows: [[2, 1, 0, 0]] }),
    "4.bmp": bmp({ width: 3, height: 1, bits: 4, palette, rows: [[0x21, 0x00, 0, 0]] }),
    "1.bmp": bmp({
      width: 3,
      height: 1,
      bits: 1,
      palette: palette.slice(0, 2),
      rows: [[0b10100000, 0, 0, 0]],
    }),
  };
  const m = windowWith(4, 4, files);
  for (const [name, bits] of [
    ["8.bmp", 8],
    ["4.bmp", 4],
  ] as const) {
    assert.equal(m.WindowLoadImage("w", name, name), E.eOK);
    assert.deepEqual(depth(m, name), [bits, 4]);
    assert.deepEqual(colours(m, name), [[0xff0000, 0x00ff00, 0x0000ff]]);
  }
  assert.equal(m.WindowLoadImage("w", "1", "1.bmp"), E.eOK);
  assert.deepEqual(depth(m, "1"), [1, 4]);
  assert.deepEqual(colours(m, "1"), [[0x00ff00, 0x0000ff, 0x00ff00]]);
});

test("an RLE8 BMP decodes its runs and literal pixels", () => {
  // A run of two pixels of colour 1, three literal pixels 0, 1 and 0 padded
  // to an even length, the end of the line and the end of the bitmap.
  const stream = [2, 1, 0, 3, 0, 1, 0, 0, 0, 0, 0, 1];
  const file = bmp({
    width: 5,
    height: 1,
    bits: 8,
    compression: 1,
    palette: [0x000000ff, 0x00ffffff],
    rows: [stream],
  });
  const m = windowWith(5, 5, { "r.bmp": file });
  assert.equal(m.WindowLoadImage("w", "r", "r.bmp"), E.eOK);
  assert.deepEqual(colours(m, "r"), [[0xffffff, 0xffffff, 0xff0000, 0xffffff, 0xff0000]]);
});

test("a 16-bit BMP stays 16-bit and its 5-bit channels widen to 8 bits", () => {
  // Two 5-5-5 words, red 31 and then green 16.
  const file = bmp({ width: 2, height: 1, bits: 16, rows: [[0x00, 0x7c, 0x00, 0x02]] });
  const m = windowWith(4, 4, { "s.bmp": file });
  assert.equal(m.WindowLoadImage("w", "s", "s.bmp"), E.eOK);
  assert.deepEqual(depth(m, "s"), [16, 4]);
  assert.deepEqual(colours(m, "s"), [[0x0000ff, 0x008400]]);
});

test("a 5-6-5 bit-field BMP becomes a 5-5-5 bitmap", () => {
  // White, then green 32 of 63.
  const file = bmp({
    width: 2,
    height: 1,
    bits: 16,
    compression: 3,
    masks: [0xf800, 0x07e0, 0x001f],
    rows: [[0xff, 0xff, 0x00, 0x04]],
  });
  const m = windowWith(4, 4, { "f.bmp": file });
  assert.equal(m.WindowLoadImage("w", "f", "f.bmp"), E.eOK);
  assert.deepEqual(depth(m, "f"), [16, 4]);
  assert.deepEqual(colours(m, "f"), [[0xffffff, 0x008400]]);
});

test("a 32-bit bit-field BMP keeps its alpha only with the standard masks", () => {
  const pixel = [0x10, 0x20, 0x30, 0x80];
  const standard = bmp({
    width: 1,
    height: 1,
    bits: 32,
    compression: 3,
    headerSize: 124,
    masks: [0xff0000, 0xff00, 0xff, 0xff000000],
    rows: [pixel],
  });
  const swapped = bmp({
    width: 1,
    height: 1,
    bits: 32,
    compression: 3,
    masks: [0xff, 0xff00, 0xff0000],
    rows: [pixel],
  });
  const m = windowWith(2, 2, { "a.bmp": standard, "b.bmp": swapped });
  assert.equal(m.WindowLoadImage("w", "a", "a.bmp"), E.eOK);
  assert.equal(m.WindowLoadImage("w", "b", "b.bmp"), E.eOK);
  assert.deepEqual(colours(m, "a"), [[0x102030]]);
  assert.deepEqual(alphas(m, "a"), [[0x80]]);
  assert.deepEqual(colours(m, "b"), [[0x302010]]);
  assert.deepEqual(alphas(m, "b"), [[0]]);
});

test("a 32-bit TGA loads with its alpha, from a file and from memory", () => {
  const file = tga(2, 1, [0, 0, 255, 255, 255, 0, 0, 64]);
  const m = windowWith(4, 4, { "t.tga": file });
  assert.equal(m.WindowLoadImage("w", "t", "t.tga"), E.eOK);
  assert.deepEqual(depth(m, "t"), [32, 8]);
  assert.deepEqual(colours(m, "t"), [[0x0000ff, 0xff0000]]);
  assert.deepEqual(alphas(m, "t"), [[255, 64]]);
  assert.equal(m.WindowLoadImageMemory("w", "u", file), E.eOK);
  assert.deepEqual(alphas(m, "u"), [[255, 64]]);
});

test("the alpha option moves the fourth byte of each 32-bit pixel to the front", () => {
  // Stored as blue 1, green 2, red 3, alpha 4, read as blue 4, green 1, red 2, alpha 3.
  const file = tga(1, 1, [1, 2, 3, 4]);
  const m = windowWith(2, 2, {});
  assert.equal(m.WindowLoadImageMemory("w", "t", file, true), E.eOK);
  assert.deepEqual(colours(m, "t"), [[0x040102]]);
  assert.deepEqual(alphas(m, "t"), [[3]]);
});

test("a palette PNG with transparency loads as 32 bits with alpha", () => {
  const file = png({
    width: 2,
    height: 1,
    bitDepth: 8,
    colourType: 3,
    palette: [255, 0, 0, 0, 0, 255],
    transparency: [0],
    rows: [[0, 1]],
  });
  const m = windowWith(4, 4, { "p.png": file });
  assert.equal(m.WindowLoadImage("w", "p", "p.png"), E.eOK);
  assert.deepEqual(depth(m, "p"), [32, 8]);
  assert.deepEqual(colours(m, "p"), [[0x0000ff, 0xff0000]]);
  assert.deepEqual(alphas(m, "p"), [[0, 255]]);
});

test("a grey 16-bit PNG loads as 24 bits from the high byte of each sample", () => {
  const file = png({
    width: 2,
    height: 1,
    bitDepth: 16,
    colourType: 0,
    rows: [[0x80, 0xff, 0x12, 0x34]],
  });
  const m = windowWith(4, 4, { "g.png": file });
  assert.equal(m.WindowLoadImage("w", "g", "g.png"), E.eOK);
  assert.deepEqual(depth(m, "g"), [24, 8]);
  assert.deepEqual(colours(m, "g"), [[0x808080, 0x121212]]);
});

test("the format is determined by the first bytes, whatever the name says", () => {
  const picture = bmp({ width: 1, height: 1, bits: 24, rows: [[0, 0, 255, 0]] });
  const m = windowWith(2, 2, { "misnamed.png": picture, "text.bmp": Buffer.from("not an image") });
  assert.equal(m.WindowLoadImage("w", "a", "misnamed.png"), E.eOK);
  assert.deepEqual(colours(m, "a"), [[0x0000ff]]);
  assert.equal(m.WindowLoadImage("w", "b", "text.bmp"), E.eUnableToLoadImage);
  assert.equal(m.WindowLoadImageMemory("w", "c", picture), E.eOK);
  assert.equal(m.WindowLoadImageMemory("w", "d", Buffer.from("BM")), E.eUnableToLoadImage);
  assert.equal(m.WindowLoadImageMemory("w", "e", new Uint8Array(0)), E.eUnableToLoadImage);
});

test("a PNG cut short, or a BMP cut off in its header, cannot be loaded and leaves no image", () => {
  const whole = png({
    width: 2,
    height: 2,
    bitDepth: 8,
    colourType: 2,
    rows: [Array(6).fill(9), Array(6).fill(9)],
  });
  const picture = bmp({
    width: 2,
    height: 2,
    bits: 24,
    rows: [Array(8).fill(1), Array(8).fill(2)],
  });
  const m = windowWith(2, 2, { "p.png": whole.subarray(0, 40), "b.bmp": picture.subarray(0, 18) });
  assert.equal(m.WindowLoadImage("w", "p", "p.png"), E.eUnableToLoadImage);
  assert.equal(m.WindowLoadImage("w", "b", "b.bmp"), E.eUnableToLoadImage);
  assert.equal(m.WindowImageList("w"), null);
});

test("a BMP cut short after its header loads with the missing pixels black", () => {
  const picture = bmp({
    width: 2,
    height: 2,
    bits: 24,
    rows: [Array(8).fill(1), Array(8).fill(2)],
  });
  const m = windowWith(2, 2, { "b.bmp": picture.subarray(0, 54) });
  assert.equal(m.WindowLoadImage("w", "b", "b.bmp"), E.eOK);
  assert.deepEqual(colours(m, "b"), [
    [0, 0],
    [0, 0],
  ]);
});

test("a BMP that declares more pixels than a bitmap may hold cannot be loaded", () => {
  // 8000 x 8000 at 32 bits is 256 MB of pixels, in a file that holds none
  const picture = bmp({ width: 8000, height: 8000, bits: 32, rows: [] });
  const m = windowWith(2, 2, { "b.bmp": picture });
  const before = host.memory().moduleBytes;
  assert.equal(m.WindowLoadImage("w", "b", "b.bmp"), E.eUnableToLoadImage);
  assert.equal(m.WindowLoadImageMemory("w", "b", picture), E.eUnableToLoadImage);
  assert.equal(host.memory().moduleBytes, before);
});

test("a BMP too wide for its row size to fit in 32 bits cannot be loaded", () => {
  for (const [width, height, bits] of [
    [0x10000000, 1, 32],
    [0x10000000, 2, 16],
    [0x0c000000, 1, 24],
  ] as const) {
    const picture = bmp({ width, height, bits, rows: [] });
    const m = windowWith(2, 2, { "b.bmp": picture });
    assert.equal(m.WindowLoadImage("w", "b", "b.bmp"), E.eUnableToLoadImage);
    assert.equal(m.WindowLoadImageMemory("w", "b", picture), E.eUnableToLoadImage);
  }
  assert.equal(host.death, null);
});

test("a load that fails keeps the old image, and an empty name deletes it", () => {
  const picture = bmp({ width: 1, height: 1, bits: 24, rows: [[0, 0, 255, 0]] });
  const m = windowWith(2, 2, { "a.bmp": picture, "text.bmp": Buffer.from("not an image") });
  assert.equal(m.WindowLoadImage("w", "a", "a.bmp"), E.eOK);
  assert.equal(m.WindowLoadImage("w", "a", "gone.bmp"), E.eFileNotFound);
  assert.equal(m.WindowLoadImage("w", "a", "text.bmp"), E.eUnableToLoadImage);
  assert.equal(
    m.WindowLoadImageMemory("w", "a", Buffer.from("not an image")),
    E.eUnableToLoadImage,
  );
  assert.deepEqual(colours(m, "a"), [[0x0000ff]]);
  assert.equal(m.WindowLoadImage("w", "a", "  "), E.eOK);
  assert.equal(m.WindowImageList("w"), null);
});

test("a relative .bmp name is also looked for in the install folder", () => {
  const red = bmp({ width: 1, height: 1, bits: 24, rows: [[0, 0, 255, 0]] });
  const blue = bmp({ width: 1, height: 1, bits: 24, rows: [[255, 0, 0, 0]] });
  const green = png({ width: 1, height: 1, bitDepth: 8, colourType: 2, rows: [[0, 255, 0]] });
  const files: Record<string, Uint8Array> = {
    "pic.bmp": blue,
    "C:\\MUSHclient\\pic.bmp": red,
    "C:\\pic.bmp": blue,
    "png.bmp": green,
    "C:\\MUSHclient\\png.bmp": red,
    "other.bmp": blue,
    "C:\\MUSHclient\\other.bmp": green,
    "C:\\MUSHclient\\solo.bmp": red,
  };
  const m = new Miniwindows({
    files: { read: (p) => files[p] ?? null, write: () => true, installFolder: "C:\\MUSHclient\\" },
    decodeImage: (image, swapAlpha) => host.decodeImage(image, swapAlpha),
  });
  assert.equal(m.WindowCreate("w", 0, 0, 1, 1, 12, 0, 0), E.eOK);
  const load = (fileName: string): number | number[][] => {
    const rc = m.WindowLoadImage("w", "i", fileName);
    return rc === E.eOK ? colours(m, "i") : rc;
  };
  // A bitmap in the install folder wins over the file read by the name as given.
  assert.deepEqual(load("pic.bmp"), [[0x0000ff]]);
  assert.deepEqual(load("solo.bmp"), [[0x0000ff]]);
  // A full path, a PNG at the name as given and a PNG in the install folder are passed over.
  assert.deepEqual(load("C:\\pic.bmp"), [[0xff0000]]);
  assert.deepEqual(load("png.bmp"), [[0x00ff00]]);
  assert.deepEqual(load("other.bmp"), [[0xff0000]]);
  assert.equal(load("gone.bmp"), E.eFileNotFound);
});

test("without the host's decoder every image is eUnableToLoadImage", () => {
  const picture = bmp({ width: 1, height: 1, bits: 24, rows: [[0, 0, 255, 0]] });
  const m = new Miniwindows({ files: { read: () => picture, write: () => true } });
  m.WindowCreate("w", 0, 0, 2, 2, 12, 0, 0);
  assert.equal(m.WindowLoadImage("w", "a", "a.bmp"), E.eUnableToLoadImage);
  assert.equal(m.WindowLoadImageMemory("w", "b", picture), E.eUnableToLoadImage);
});
