// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's own pixel arithmetic: the filters, the texture gradient, and
// the world functions BlendPixel and FilterPixel. The blend modes themselves
// are MUSHclient's C++ in the module (vm/src/blend.cpp).
//
// Ported from MUSHclient (external/mushclient; its notice is in
// external/mushclient/licences):
//   blending.h                                  the opacity check of Fiendish's
//                                               MUSHclient
//   miniwindow.cpp                              BlendImage's dissolve, Filter,
//                                               GeneralFilter, MakeTexture
//   Color.cpp                                   CColor (HSL conversions)
//   scripting/methods/methods_miniwindows.cpp   BlendPixel, FilterPixel
//
// Every buffer here is a Windows device-independent bitmap as MUSHclient's
// CreateDIBSection makes it: bytes B, G, R (and A at 32 bits) per pixel, rows
// padded to four bytes, row 0 at the BOTTOM. The order matters: the random
// modes consume the generator in buffer order and the filters are not
// symmetric. dib.ts converts between this layout and a window's pixels.
//
// MUSHclient's bugs are reproduced, and each is marked "MUSHclient bug" with
// the source line.

import type { VmHost } from "../api/vm.ts";

/** `(unsigned char) x` as MSVC compiles it: truncate towards zero, keep the low byte. */
export const u8 = (x: number): number => Math.trunc(x) & 0xff;
/** double to long: truncation towards zero. */
const ltrunc = (x: number): number => Math.trunc(x);
/** C integer division. */
const idiv = (a: number, b: number): number => Math.trunc(a / b);
const clamp = (x: number): number => (x < 0 ? 0 : x > 255 ? 255 : x);

/** `((nWidth * nBitsPerPixel + 31) & ~31) / 8` (miniwindow.cpp BytesPerLine). */
export function bytesPerLine(width: number, bitsPerPixel: number): number {
  return ((width * bitsPerPixel + 31) & ~31) / 8;
}

/** What the random modes need of a generator: MUSHclient's genrand(). */
export interface RandomSource {
  real(): number;
}

// ---------------------------------------------------------------------------
// Blending
// ---------------------------------------------------------------------------

/** The host's blend modes. */
export type BlendPixels = VmHost["blendPixels"];

/** The blend modes are 1 to this (blending.h BlendModeCount). */
export const BLEND_MODES = 64;

/** NormalizeBlendOpacity (blending.h in Fiendish's MUSHclient). An opacity that
 * is not a number is 1. One below 0 or above 1 is null, which the functions
 * refuse. */
export function normalizeOpacity(opacity: number): number | null {
  if (opacity < 0.0 || opacity > 1.0) return null;
  return opacity >= 0.0 ? opacity : 1.0;
}
/** Simple_Opacity (blending.h line 45). */
export const simpleOpacity = (b: number, x: number, o: number): number =>
  u8(o * x + (1 - o) * b + 0.5);

// ---------------------------------------------------------------------------
// CColor (Color.cpp): RGB <-> HLS, as MUSHclient converts.
// ---------------------------------------------------------------------------
export class CColor {
  #isRgb = true;
  #isHls = false;
  #r = 0;
  #g = 0;
  #b = 0;
  #h = 0;
  #s = 0;
  #l = 0;

  setRgb(r: number, g: number, b: number): void {
    this.#r = r;
    this.#g = g;
    this.#b = b;
    this.#isHls = false;
    this.#isRgb = true;
  }

  #toHls(): void {
    if (this.#isHls) return;
    this.#isHls = true;
    this.#isRgb = false;
    const r = this.#r / 255.0,
      g = this.#g / 255.0,
      b = this.#b / 255.0;
    const min = Math.min(r, Math.min(g, b));
    const max = Math.max(r, Math.max(g, b));
    const diff = max - min;
    if (diff === 0.0) {
      this.#h = this.#s = 0.0;
      this.#l = min;
      return;
    }
    this.#l = (max + min) / 2.0;
    this.#s = this.#l < 0.5 ? diff / (max + min) : diff / (2.0 - (max + min));
    if (r === max) this.#h = (60.0 * (g - b)) / diff + 0.0;
    else if (g === max) this.#h = (60.0 * (b - r)) / diff + 120.0;
    else this.#h = (60.0 * (r - g)) / diff + 240.0;
    if (this.#h < 0.0) this.#h += 360.0;
    else if (this.#h > 360.0) this.#h -= 360.0;
    if (this.#s > 1.0) this.#s = 1.0;
    else if (this.#s < 0.0) this.#s = 0.0;
  }

  static #toRgb1(t: number, p: number, q: number): number {
    if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
    if (t < 0.5) return q;
    if (t < 2.0 / 3.0) return p + (q - p) * 6.0 * (2.0 / 3.0 - t);
    return p;
  }

  #toRgb(): void {
    if (this.#isRgb) return;
    this.#isRgb = true;
    this.#isHls = false;
    if (this.#s <= 0.0) {
      const v = u8(this.#l * 255 + 0.5);
      this.#r = this.#g = this.#b = v;
      return;
    }
    const q = this.#l < 0.5 ? this.#l * (1.0 + this.#s) : this.#l + this.#s - this.#l * this.#s;
    const p = 2.0 * this.#l - q;
    const hk = this.#h / 360.0;
    let tr = hk + 1.0 / 3.0,
      tg = hk,
      tb = hk - 1.0 / 3.0;
    tr = tr < 0.0 ? tr + 1.0 : tr;
    tg = tg < 0.0 ? tg + 1.0 : tg;
    tb = tb < 0.0 ? tb + 1.0 : tb;
    tr = tr > 1.0 ? tr - 1.0 : tr;
    tg = tg > 1.0 ? tg - 1.0 : tg;
    tb = tb > 1.0 ? tb - 1.0 : tb;
    this.#r = u8(CColor.#toRgb1(tr, p, q) * 255 + 0.5);
    this.#g = u8(CColor.#toRgb1(tg, p, q) * 255 + 0.5);
    this.#b = u8(CColor.#toRgb1(tb, p, q) * 255 + 0.5);
  }

  hue(): number {
    this.#toHls();
    return this.#h;
  }
  saturation(): number {
    this.#toHls();
    return this.#s;
  }
  luminance(): number {
    this.#toHls();
    return this.#l;
  }
  setHue(v: number): void {
    this.#toHls();
    this.#h = v;
  }
  setSaturation(v: number): void {
    this.#toHls();
    this.#s = v;
  }
  setLuminance(v: number): void {
    this.#toHls();
    this.#l = v;
  }
  red(): number {
    this.#toRgb();
    return this.#r;
  }
  green(): number {
    this.#toRgb();
    return this.#g;
  }
  blue(): number {
    this.#toRgb();
    return this.#b;
  }
}

/**
 * Blends DIB `a` (the image) into DIB `b` (the window), 24 bits, same
 * geometry. The host does every mode but dissolve, which draws from `rng`.
 * Returns false for an unknown mode, or if the host could not blend.
 */
export function blendBuffers(
  a: Uint8Array,
  b: Uint8Array,
  height: number,
  perLine: number,
  mode: number,
  opacity: number,
  rng: RandomSource,
  blendPixels: BlendPixels,
): boolean {
  if (mode !== 4) return blendPixels(a, b, perLine, mode, opacity);
  // Per pixel, a row at a time, because a row may end in padding.
  for (let row = 0; row < height; row++) {
    const base = row * perLine;
    for (let i = base; i < base + perLine - 2; i += 3) {
      if (rng.real() >= opacity) continue;
      b[i] = a[i]!;
      b[i + 1] = a[i + 1]!;
      b[i + 2] = a[i + 2]!;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Filter (miniwindow.cpp lines 2748..3290)
// ---------------------------------------------------------------------------

/**
 * GeneralFilter (miniwindow.cpp line 2748): a 5-tap filter run horizontally
 * (Options != 2), then vertically (Options != 1), in place.
 *
 * MUSHclient bugs, reproduced here:
 * - the horizontal pass stops at `col < iLastByte - 4` (line 2780), so the
 *   last pixel of each row is never written;
 * - the vertical window is primed with rows -2..1 and then reads `row + 3`
 *   (line 2823), one row further on than a centred filter, so it skips a row;
 * - edge bytes are clamped byte-wise across channels (`rgb + col*3 - 6`
 *   clamped to the row), so the first pixels read other channels' bytes.
 */
function generalFilter(
  buf: Uint8Array,
  width: number,
  height: number,
  perLine: number,
  options: number,
  matrix: readonly number[],
  divisor: number,
): void {
  const lastByte = width * 3;
  const win = [0, 0, 0, 0, 0];
  if (options !== 2) {
    for (let row = 0; row < height; row++) {
      const p = perLine * row;
      for (let rgb = 0; rgb < 3; rgb++) {
        for (let col = 0; col < 4; col++) {
          win[col + 1] = buf[p + Math.min(Math.max(rgb + col * 3 - 6, 0), lastByte - 1)]!;
        }
        for (let col = 0; col < lastByte - 4; col += 3) {
          win[0] = win[1]!;
          win[1] = win[2]!;
          win[2] = win[3]!;
          win[3] = win[4]!;
          win[4] = buf[p + Math.min(Math.max(col + rgb + 6, 0), lastByte - 1)]!;
          let total = 0;
          for (let i = 0; i < 5; i++) total = ltrunc(total + win[i]! * matrix[i]!);
          buf[p + col + rgb] = u8(Math.min(Math.max(total / divisor, 0), 255));
        }
      }
    }
  }
  if (options !== 1) {
    for (let col = 0; col < lastByte; col++) {
      for (let row = 0; row < 4; row++) {
        win[row + 1] = buf[col + Math.min(Math.max(row - 2, 0), height - 1) * perLine]!;
      }
      for (let row = 0; row < height; row++) {
        win[0] = win[1]!;
        win[1] = win[2]!;
        win[2] = win[3]!;
        win[3] = win[4]!;
        win[4] = buf[col + Math.min(Math.max(row + 3, 0), height - 1) * perLine]!;
        let total = 0;
        for (let i = 0; i < 5; i++) total = ltrunc(total + win[i]! * matrix[i]!);
        buf[col + row * perLine] = u8(Math.min(Math.max(total / divisor, 0), 255));
      }
    }
  }
}

function lookupTable(fn: (i: number) => number): Uint8Array {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) t[i] = u8(clamp(fn(i)));
  return t;
}

/** Filters a 24-bit DIB in place. Returns false for an unknown operation. */
export function filterBuffer(
  buf: Uint8Array,
  width: number,
  height: number,
  perLine: number,
  operation: number,
  options: number,
  rng: RandomSource,
): boolean {
  const count = perLine * height;
  const channel = (offset: number, f: (v: number) => number): void => {
    for (let row = 0; row < height; row++) {
      let p = row * perLine + offset;
      for (let i = 0; i < width; i++, p += 3) buf[p] = f(buf[p]!);
    }
  };
  const contrast = (i: number): number => (i - 128) * options + 128;
  const gamma = (i: number): number => Math.pow(i / 255.0, options < 0 ? 0 : options) * 255;
  const table =
    (t: Uint8Array) =>
    (v: number): number =>
      t[v]!;
  switch (operation) {
    case 1: {
      // noise
      const threshold = options / 100.0;
      for (let i = 0; i < count; i++) {
        buf[i] = clamp(ltrunc(buf[i]! + (128 - rng.real() * 256) * threshold));
      }
      break;
    }
    case 2: {
      // monochrome noise
      const threshold = options / 100.0;
      for (let row = 0; row < height; row++) {
        let p = row * perLine;
        for (let i = 0; i < width; i++) {
          const j = ltrunc((128 - rng.real() * 256) * threshold);
          buf[p] = clamp(buf[p]! + j);
          p++;
          buf[p] = clamp(buf[p]! + j);
          p++;
          buf[p] = clamp(buf[p]! + j);
          p++;
        }
      }
      break;
    }
    case 3:
      generalFilter(buf, width, height, perLine, options, [1, 1, 1, 1, 1], 5);
      break;
    case 4:
      generalFilter(buf, width, height, perLine, options, [-1, -1, 7, -1, -1], 3);
      break;
    case 5:
      generalFilter(buf, width, height, perLine, options, [0, 2.5, -6, 2.5, 0], 1);
      break;
    case 6:
      generalFilter(buf, width, height, perLine, options, [1, 2, 1, -1, -2], 1);
      break;
    case 7:
      for (let i = 0; i < count; i++) buf[i] = clamp(ltrunc(buf[i]! + options));
      break;
    case 8: {
      const t = lookupTable(contrast);
      for (let i = 0; i < count; i++) buf[i] = t[buf[i]!]!;
      break;
    }
    case 9: {
      const t = lookupTable(gamma);
      for (let i = 0; i < count; i++) buf[i] = t[buf[i]!]!;
      break;
    }
    case 10:
      channel(2, (v) => clamp(ltrunc(v + options)));
      break;
    case 11:
      channel(2, table(lookupTable(contrast)));
      break;
    case 12:
      channel(2, table(lookupTable(gamma)));
      break;
    case 13:
      channel(1, (v) => clamp(ltrunc(v + options)));
      break;
    case 14:
      channel(1, table(lookupTable(contrast)));
      break;
    case 15:
      channel(1, table(lookupTable(gamma)));
      break;
    case 16:
      channel(0, (v) => clamp(ltrunc(v + options)));
      break;
    case 17:
      channel(0, table(lookupTable(contrast)));
      break;
    case 18:
      channel(0, table(lookupTable(gamma)));
      break;
    case 19:
    case 20:
      for (let row = 0; row < height; row++) {
        let p = row * perLine;
        for (let i = 0; i < width; i++) {
          const c =
            operation === 19
              ? (buf[p]! + buf[p + 1]! + buf[p + 2]!) / 3
              : buf[p]! * 0.11 + buf[p + 1]! * 0.59 + buf[p + 2]! * 0.3;
          const v = u8(clamp(c));
          buf[p++] = v;
          buf[p++] = v;
          buf[p++] = v;
        }
      }
      break;
    case 21:
      for (let i = 0; i < count; i++) buf[i] = clamp(ltrunc(buf[i]! * options));
      break;
    case 22:
      channel(2, (v) => clamp(ltrunc(v * options)));
      break;
    case 23:
      channel(1, (v) => clamp(ltrunc(v * options)));
      break;
    case 24:
      channel(0, (v) => clamp(ltrunc(v * options)));
      break;
    case 25:
      generalFilter(buf, width, height, perLine, options, [0, 1, 1, 1, 0], 3);
      break;
    case 26:
      generalFilter(buf, width, height, perLine, options, [0, 0.5, 1, 0.5, 0], 2);
      break;
    case 27: {
      // average: columns in the outer loop; integer division of the sums
      let r = 0,
        g = 0,
        b = 0,
        n = 0;
      for (let col = 0; col < width; col++) {
        let p = col * 3;
        for (let row = 0; row < height; row++, p += perLine) {
          b += buf[p]!;
          g += buf[p + 1]!;
          r += buf[p + 2]!;
          n++;
        }
      }
      r = idiv(r, n);
      g = idiv(g, n);
      b = idiv(b, n);
      for (let col = 0; col < width; col++) {
        let p = col * 3;
        for (let row = 0; row < height; row++, p += perLine) {
          buf[p] = clamp(b);
          buf[p + 1] = clamp(g);
          buf[p + 2] = clamp(r);
        }
      }
      break;
    }
    default:
      return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// World functions BlendPixel and FilterPixel (methods_miniwindows.cpp)
// ---------------------------------------------------------------------------
const getR = (c: number): number => c & 0xff;
const getG = (c: number): number => (c >>> 8) & 0xff;
const getB = (c: number): number => (c >>> 16) & 0xff;
const rgb = (r: number, g: number, b: number): number => u8(r) | (u8(g) << 8) | (u8(b) << 16);

/** BlendPixel (methods_miniwindows.cpp line 1077): -2 for a bad opacity, -1
 * for an unknown mode, otherwise the blended COLORREF. */
export function blendPixel(
  blend: number,
  base: number,
  mode: number,
  givenOpacity: number,
  rng: RandomSource,
  blendPixels: BlendPixels,
): number {
  const opacity = normalizeOpacity(givenOpacity);
  if (opacity === null) return -2;
  if (mode < 1 || mode > BLEND_MODES) return -1;
  // At opacity 0 Fiendish's MUSHclient returns the base colour for every mode,
  // modes 42..50 included, where the macro expansion (see vm/src/blend.cpp)
  // would not. Dissolve still uses its random number.
  if (opacity === 0) {
    if (mode === 4) rng.real();
    return base & 0xffffff;
  }
  const a = Uint8Array.of(getB(blend), getG(blend), getR(blend), 0);
  const b = Uint8Array.of(getB(base), getG(base), getR(base), 0);
  // BlendPixel's mode 64 blends the base color toward black, whatever the
  // blend color is (methods_miniwindows.cpp).
  if (mode === 64) b.set(b.map((v) => simpleOpacity(v, 0, opacity)));
  else if (!blendBuffers(a, b, 1, 4, mode, opacity, rng, blendPixels)) return -1;
  return rgb(b[2]!, b[1]!, b[0]!);
}

/** FilterPixel (methods_miniwindows.cpp line 805): -1 for an unknown
 * operation, otherwise the filtered COLORREF. */
export function filterPixel(
  pixel: number,
  operation: number,
  options: number,
  rng: RandomSource,
): number {
  let r = getR(pixel),
    g = getG(pixel),
    b = getB(pixel);
  const gam = (v: number): number => ltrunc(Math.pow(v / 255.0, options < 0 ? 0 : options) * 255.0);
  const con = (v: number): number => ltrunc((v - 128) * options + 128);
  switch (operation) {
    case 1: {
      const t = options / 100.0;
      r = ltrunc(r + (128 - rng.real() * 256) * t);
      g = ltrunc(g + (128 - rng.real() * 256) * t);
      b = ltrunc(b + (128 - rng.real() * 256) * t);
      break;
    }
    case 2: {
      const t = options / 100.0;
      const j = ltrunc((128 - rng.real() * 256) * t);
      r += j;
      g += j;
      b += j;
      break;
    }
    case 7:
      r = ltrunc(r + options);
      g = ltrunc(g + options);
      b = ltrunc(b + options);
      break;
    case 8:
      r = con(r);
      g = con(g);
      b = con(b);
      break;
    case 9:
      r = gam(r);
      g = gam(g);
      b = gam(b);
      break;
    case 10:
      r = ltrunc(r + options);
      break;
    case 11:
      r = con(r);
      break;
    case 12:
      r = gam(r);
      break;
    case 13:
      g = ltrunc(g + options);
      break;
    case 14:
      g = con(g);
      break;
    case 15:
      g = gam(g);
      break;
    case 16:
      b = ltrunc(b + options);
      break;
    case 17:
      b = con(b);
      break;
    case 18:
      b = gam(b);
      break;
    case 19:
      r = g = b = ltrunc((r + g + b) / 3);
      break;
    case 20:
      // methods_miniwindows.cpp line 988: unlike the window filter, the
      // perceptual sum is divided by 3 again
      r = g = b = ltrunc((b * 0.11 + g * 0.59 + r * 0.3) / 3);
      break;
    case 21:
      r = ltrunc(r * options);
      g = ltrunc(g * options);
      b = ltrunc(b * options);
      break;
    case 22:
      r = ltrunc(r * options);
      break;
    case 23:
      g = ltrunc(g * options);
      break;
    case 24:
      b = ltrunc(b * options);
      break;
    case 27:
      break;
    default:
      return -1;
  }
  return rgb(clamp(r), clamp(g), clamp(b));
}

/** The colour of one pixel of gradient mode 3 (MakeTexture, miniwindow.cpp line
 * 2555). Each channel is `(col ^ row) * channel` cast to a byte. Row 0 is the
 * bottom row of the rectangle. */
export function textureColour(multiplier: number, col: number, row: number): number {
  const c = col ^ row;
  return (
    ((c * getR(multiplier)) & 0xff) |
    (((c * getG(multiplier)) & 0xff) << 8) |
    (((c * getB(multiplier)) & 0xff) << 16)
  );
}
