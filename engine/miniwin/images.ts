// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Images as MUSHclient's CBitmap holds them, and turning decoded images
// into them.
//
// Images are decoded by the host (VmHost.decodeImage), passed in as a
// function, synchronously, inside the call that asks for the image, because
// MUSHclient's WindowLoadImage returns only once the image is loaded.

import type { ByteString } from "../api/model.ts";
import type { ImageResult } from "../api/vm.ts";

/** The host's image decoder (VmHost.decodeImage's shape). */
export type ImageDecoder = (image: Uint8Array, swapAlpha: boolean) => ImageResult;

/**
 * An image of a miniwindow. `rgb` holds COLORREF values (0x00BBGGRR), top
 * row first, for every image except a 1-bit image from WindowCreateImage,
 * whose 0/1 pixels are in `bits`. `alpha` is the alpha channel of 32-bit
 * images. `bpp` is what WindowImageInfo(6) reports. `captured` marks a copy of
 * a window, whose alpha counts only when WindowDrawImageAlpha draws it at its
 * own size. Scaled, it is opaque.
 */
export interface Bitmap {
  readonly width: number;
  readonly height: number;
  readonly bpp: 1 | 4 | 8 | 16 | 24 | 32;
  readonly rgb: Uint32Array;
  readonly alpha: Uint8Array | null;
  readonly bits: Uint8Array | null;
  /** WindowImageInfo(4), bmWidthBytes. */
  readonly widthBytes: number;
  readonly captured?: true;
}

/** A device-independent bitmap (a DIB section, from a file). */
export function dibSection(
  width: number,
  height: number,
  bpp: 24 | 32,
): Bitmap & { rgb: Uint32Array } {
  return {
    width,
    height,
    bpp,
    rgb: new Uint32Array(width * height),
    alpha: bpp === 32 ? new Uint8Array(width * height) : null,
    bits: null,
    widthBytes: ((width * bpp + 31) & ~31) / 8,
  };
}

/** A device-dependent 32-bit bitmap, as WindowImageFromWindow makes
 * (WindowImageInfo(4) is width x 4). `px` is a window's pixels, whose high
 * bytes become the alpha. */
export function deviceBitmap(width: number, height: number, px: Uint32Array): Bitmap {
  const rgb = new Uint32Array(px.length),
    alpha = new Uint8Array(px.length);
  for (let i = 0; i < px.length; i++) {
    rgb[i] = px[i]! & 0xffffff;
    alpha[i] = px[i]! >>> 24;
  }
  return { width, height, bpp: 32, rgb, alpha, bits: null, widthBytes: width * 4, captured: true };
}

/**
 * WindowCreateImage's 8x8 one-bit image. MUSHclient builds
 * `WORD wBits[8] = { Row8, ..., Row1 }` (CreateImage, miniwindow.cpp) and
 * CreateBitmap reads rows top-down, so Row8 is the TOP row, whatever
 * MUSHclient's comment says. Each row's low byte is used, most significant
 * bit on the left.
 */
export function monoImage(rowsTopDown: readonly number[]): Bitmap {
  const bits = new Uint8Array(64);
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) bits[y * 8 + x] = ((rowsTopDown[y]! & 0xff) >> (7 - x)) & 1;
  }
  // a device-dependent monochrome bitmap: rows padded to 16 bits
  return { width: 8, height: 8, bpp: 1, rgb: new Uint32Array(0), alpha: null, bits, widthBytes: 2 };
}

/** One of the depths a decoded image can have. */
function isDepth(depth: number): depth is Bitmap["bpp"] {
  return [1, 4, 8, 16, 24, 32].includes(depth);
}

/**
 * The bitmap for an image the host decoded. Pixels of up to 8 bits take
 * their colour from the palette, and an index past its end is black. A
 * 16-bit pixel's 5-bit channels are widened to 8 bits by repeating their
 * high bits below them. Only 32-bit images keep their alpha.
 */
export function bitmapFromImage(image: ImageResult & { ok: true }): Bitmap {
  const { width, height, stride, palette, pixels } = image;
  if (!isDepth(image.depth)) throw new RangeError(`no image has ${image.depth} bits per pixel`);
  const bpp = image.depth;
  const rgb = new Uint32Array(width * height);
  const alpha = bpp === 32 ? new Uint8Array(width * height) : null;
  const colors = palette.length / 4;
  const entry = (i: number): number =>
    i < colors ? palette[i * 4 + 2]! | (palette[i * 4 + 1]! << 8) | (palette[i * 4]! << 16) : 0;
  const wide = (v: number): number => (v << 3) | (v >> 2);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (bpp <= 8) {
        const perByte = 8 / bpp;
        const shift = 8 - bpp * ((x % perByte) + 1);
        rgb[i] = entry((pixels[row + Math.floor(x / perByte)]! >> shift) & ((1 << bpp) - 1));
      } else if (bpp === 16) {
        const p = pixels[row + x * 2]! | (pixels[row + x * 2 + 1]! << 8);
        rgb[i] = wide((p >> 10) & 31) | (wide((p >> 5) & 31) << 8) | (wide(p & 31) << 16);
      } else {
        const p = row + x * (bpp / 8);
        rgb[i] = pixels[p + 2]! | (pixels[p + 1]! << 8) | (pixels[p]! << 16);
        if (alpha) alpha[i] = pixels[p + 3]!;
      }
    }
  }
  return { width, height, bpp, rgb, alpha, bits: null, widthBytes: stride };
}

/** True when the bytes start with the 8-byte PNG signature. */
export function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

/** True when the bytes start as a bitmap file does ("BM"). */
function isBmp(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d;
}

/** True when the bytes start as an uncompressed true-colour TGA does. */
function isTga(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 2;
}

/**
 * Reads the image file `name` as Fiendish's MUSHclient finds it. The file is
 * read by the name as given. Fiendish's MUSHclient also searches beside its
 * program for a relative name ending in ".bmp", and here that search looks
 * in `installFolder`. It is made when the name, ignoring trailing white
 * space, ends in ".bmp" (any case), is not a full path, and the file read by
 * the name as given is not a PNG or a TGA. A bitmap found by the search is
 * the file returned. Otherwise `read`'s answer for the name as given is
 * returned, a failure included. A null `installFolder` makes no search.
 */
export function readImageFile<F>(
  name: ByteString,
  installFolder: ByteString | null,
  read: (path: ByteString) => Uint8Array | F,
): Uint8Array | F {
  const local = read(name);
  if (installFolder === null) return local;
  if (!/\.bmp$/i.test(name.replace(/[ \t\n\v\f\r]+$/, ""))) return local;
  // A name with a drive letter, or one starting with a separator, is not searched for.
  if (/^([A-Za-z]:|[\\/])/.test(name)) return local;
  if (local instanceof Uint8Array && (isPng(local) || isTga(local))) return local;
  const found = read(installFolder + name);
  return found instanceof Uint8Array && isBmp(found) ? found : local;
}

/** A 24-bit BMP file of COLORREF pixels (top row first), for WindowWrite. */
export function encodeBmp(width: number, height: number, px: Uint32Array): Uint8Array {
  const stride = ((width * 24 + 31) & ~31) / 8;
  const size = 54 + stride * height;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = 0x4d;
  dv.setUint32(2, size, true);
  dv.setUint32(10, 54, true);
  dv.setUint32(14, 40, true);
  dv.setInt32(18, width, true);
  dv.setInt32(22, height, true);
  dv.setUint16(26, 1, true);
  dv.setUint16(28, 24, true);
  dv.setUint32(34, stride * height, true);
  for (let y = 0; y < height; y++) {
    const row = 54 + (height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      const c = px[y * width + x]!;
      out[row + x * 3] = (c >>> 16) & 0xff;
      out[row + x * 3 + 1] = (c >>> 8) & 0xff;
      out[row + x * 3 + 2] = c & 0xff;
    }
  }
  return out;
}

// --- a PNG writer (WindowWrite to .png): stored (uncompressed) deflate blocks

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A valid 24-bit PNG of COLORREF pixels. The pixels are stored without
 * compression: WindowWrite's file is not compared with Windows' bytes. */
export function encodePng(width: number, height: number, px: Uint32Array): Uint8Array {
  const raw = new Uint8Array((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const o = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      const c = px[y * width + x]!;
      raw[o + 1 + x * 3] = c & 0xff;
      raw[o + 2 + x * 3] = (c >>> 8) & 0xff;
      raw[o + 3 + x * 3] = (c >>> 16) & 0xff;
    }
  }
  // zlib stream: header, stored blocks of at most 65535 bytes, Adler-32
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const z = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  z[0] = 0x78;
  z[1] = 0x01;
  let p = 2;
  for (let i = 0; i < blocks; i++) {
    const chunk = raw.subarray(i * 65535, Math.min(raw.length, (i + 1) * 65535));
    z[p++] = i === blocks - 1 ? 1 : 0;
    z[p++] = chunk.length & 0xff;
    z[p++] = chunk.length >>> 8;
    z[p++] = ~chunk.length & 0xff;
    z[p++] = (~chunk.length >>> 8) & 0xff;
    z.set(chunk, p);
    p += chunk.length;
  }
  let a = 1,
    b = 0;
  for (const v of raw) {
    a = (a + v) % 65521;
    b = (b + a) % 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  z[p++] = adler >>> 24;
  z[p++] = (adler >>> 16) & 0xff;
  z[p++] = (adler >>> 8) & 0xff;
  z[p++] = adler & 0xff;
  const chunks: [string, Uint8Array][] = [];
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  chunks.push(["IHDR", ihdr], ["IDAT", z.subarray(0, p)], ["IEND", new Uint8Array(0)]);
  const total = 8 + chunks.reduce((s, [, d]) => s + 12 + d.length, 0);
  const out = new Uint8Array(total);
  out.set(PNG_SIGNATURE, 0);
  const ov = new DataView(out.buffer);
  let q = 8;
  for (const [type, data] of chunks) {
    ov.setUint32(q, data.length);
    for (let i = 0; i < 4; i++) out[q + 4 + i] = type.charCodeAt(i);
    out.set(data, q + 8);
    ov.setUint32(q + 8 + data.length, crc32(out, q + 4, q + 8 + data.length));
    q += 12 + data.length;
  }
  return out;
}
