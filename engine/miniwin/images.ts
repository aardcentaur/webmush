// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Images as MUSHclient's CBitmap holds them, and decoding them.
//
// PNG is decoded by the host's libpng (VmHost.decodePng), passed in as a
// function, synchronously, inside the call that asks for the image, because
// MUSHclient's WindowLoadImage returns only once the image is loaded. BMP
// is decoded here.

/** The host's PNG decoder (VmHost.decodePng's shape). */
export type PngDecoder = (png: Uint8Array) =>
  | {
      readonly ok: true;
      readonly width: number;
      readonly height: number;
      readonly rgba: Uint8Array;
    }
  | { readonly ok: false; readonly message: string };

/**
 * An image of a miniwindow. `rgb` holds COLORREF values (0x00BBGGRR), top
 * row first, for 24- and 32-bit images; `alpha` the alpha channel of 32-bit
 * images; `bits` the 0/1 pixels of a 1-bit image (WindowCreateImage).
 */
export interface Bitmap {
  readonly width: number;
  readonly height: number;
  readonly bpp: 1 | 24 | 32;
  readonly rgb: Uint32Array;
  readonly alpha: Uint8Array | null;
  readonly bits: Uint8Array | null;
  /** WindowImageInfo(4), bmWidthBytes. */
  readonly widthBytes: number;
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
 * (WindowImageInfo(4) is width x 4, recorded in image_from_window). */
export function deviceBitmap(width: number, height: number, rgb: Uint32Array): Bitmap {
  return { width, height, bpp: 32, rgb, alpha: null, bits: null, widthBytes: width * 4 };
}

/**
 * WindowCreateImage's 8x8 one-bit image. MUSHclient builds
 * `WORD wBits[8] = { Row8, ..., Row1 }` (miniwindow.cpp line 1974) and
 * CreateBitmap reads rows top-down, so Row8 is the TOP row (the recording
 * agrees, image_create_mono), whatever MUSHclient's comment says. Each row's
 * low byte is used, most significant bit on the left.
 */
export function monoImage(rowsTopDown: readonly number[]): Bitmap {
  const bits = new Uint8Array(64);
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) bits[y * 8 + x] = ((rowsTopDown[y]! & 0xff) >> (7 - x)) & 1;
  }
  // a device-dependent monochrome bitmap: rows padded to 16 bits
  return { width: 8, height: 8, bpp: 1, rgb: new Uint32Array(0), alpha: null, bits, widthBytes: 2 };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

/** eUnableToLoadImage */
const UNABLE = 30067;

/**
 * A PNG as MUSHclient's LoadPng / LoadPngMemory keep it: 32 bits when the
 * file has an alpha channel (colour types 4 and 6), else 24. Returns the
 * image or eUnableToLoadImage.
 *
 * `swapAlpha` is WindowLoadImageMemory's fourth argument: MUSHclient reads
 * with PNG_TRANSFORM_BGR | PNG_TRANSFORM_SWAP_ALPHA, so memory holds A, B, G,
 * R, which a DIB reads as blue = A, green = B, red = G, alpha = R (recorded:
 * image_memory).
 */
export function decodePngImage(
  decode: PngDecoder,
  bytes: Uint8Array,
  swapAlpha = false,
): Bitmap | number {
  if (!isPng(bytes) || bytes.length < 26) return UNABLE;
  const colourType = bytes[25]!;
  const r = decode(bytes);
  if (!r.ok) return UNABLE;
  const hasAlpha = (colourType & 4) !== 0;
  const bm = dibSection(r.width, r.height, hasAlpha ? 32 : 24);
  const px = r.rgba;
  for (let i = 0; i < r.width * r.height; i++) {
    let R = px[i * 4]!,
      G = px[i * 4 + 1]!,
      B = px[i * 4 + 2]!,
      A = px[i * 4 + 3]!;
    if (hasAlpha && swapAlpha) [B, G, R, A] = [A, B, G, R];
    bm.rgb[i] = R | (G << 8) | (B << 16);
    if (bm.alpha) bm.alpha[i] = A;
  }
  return bm;
}

/**
 * An uncompressed Windows bitmap file (BI_RGB, 24 or 32 bits, bottom-up or
 * top-down). Anything else is eUnableToLoadImage (MUSHclient loads BMPs with
 * LoadImage(LR_LOADFROMFILE | LR_CREATEDIBSECTION); the kit uses 24 bits).
 */
export function decodeBmp(bytes: Uint8Array): Bitmap | number {
  if (bytes.length < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return UNABLE;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const off = dv.getUint32(10, true);
  const w = dv.getInt32(18, true),
    hRaw = dv.getInt32(22, true);
  const bpp = dv.getUint16(28, true),
    compression = dv.getUint32(30, true);
  if (compression !== 0 || (bpp !== 24 && bpp !== 32) || w <= 0 || hRaw === 0) return UNABLE;
  const h = Math.abs(hRaw),
    stride = ((w * bpp + 31) & ~31) / 8;
  if (off + stride * h > bytes.length) return UNABLE;
  const bm = dibSection(w, h, bpp);
  const step = bpp / 8;
  for (let y = 0; y < h; y++) {
    const row = hRaw > 0 ? h - 1 - y : y;
    for (let x = 0; x < w; x++) {
      const p = off + row * stride + x * step;
      bm.rgb[y * w + x] = bytes[p + 2]! | (bytes[p + 1]! << 8) | (bytes[p]! << 16);
      if (bm.alpha) bm.alpha[y * w + x] = bytes[p + 3]!;
    }
  }
  return bm;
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
