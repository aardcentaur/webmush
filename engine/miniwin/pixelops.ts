// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.
// The Mersenne Twister is ported from mt19937ar.c, Copyright (C) 1997 - 2002,
// Makoto Matsumoto and Takuji Nishimura, BSD licence.

// MUSHclient's own pixel arithmetic: the blend modes, the filters, the
// texture gradient, the Mersenne Twister its random modes use, and the
// world functions BlendPixel and FilterPixel.
//
// Ported from MUSHclient (external/mushclient; its notice is in
// external/mushclient/licences):
//   blending.h                                  the blend macros
//   miniwindow.cpp                              BlendImage, Filter, GeneralFilter,
//                                               MakeTexture
//   Color.cpp                                   CColor (HSL conversions)
//   scripting/mt19937ar.c                       the Mersenne Twister and genrand()
//   scripting/methods/methods_miniwindows.cpp   BlendPixel, FilterPixel
//
// Every buffer here is a Windows device-independent bitmap as MUSHclient's
// CreateDIBSection makes it: bytes B, G, R (and A at 32 bits) per pixel, rows
// padded to four bytes, row 0 at the BOTTOM. The order matters: the random
// modes consume the generator in buffer order and the filters are not
// symmetric. dib.ts converts between this layout and a window's pixels.
//
// MUSHclient's bugs are reproduced where the Windows recording shows them;
// each is marked "MUSHclient bug" with the source line.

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

// ---------------------------------------------------------------------------
// The Mersenne Twister (scripting/mt19937ar.c, Matsumoto and Nishimura's
// reference code, BSD licence, as MUSHclient ships it).
// ---------------------------------------------------------------------------
const MT_N = 624;
const MT_M = 397;

/** One generator. MUSHclient has a single global one, shared by `MtSrand`,
 * `MtRand`, the dissolve blend mode and the noise filters. */
export class MersenneTwister {
  readonly #mt = new Uint32Array(MT_N);
  #mti = MT_N + 1;

  /** init_genrand (mt19937ar.c line 57). */
  seed(s: number): void {
    const mt = this.#mt;
    mt[0] = s >>> 0;
    for (let i = 1; i < MT_N; i++) {
      const p = mt[i - 1]! ^ (mt[i - 1]! >>> 30);
      // 1812433253 * p + i, modulo 2^32, without losing precision
      mt[i] = ((((p & 0xffff0000) >>> 16) * 1812433253) << 16) + (p & 0x0000ffff) * 1812433253 + i;
    }
    this.#mti = MT_N;
  }

  /** genrand_int32: the next 32-bit value. */
  int32(): number {
    const mt = this.#mt;
    let y: number;
    if (this.#mti >= MT_N) {
      // init_genrand not called: the default seed (mt19937ar.c line 112)
      if (this.#mti === MT_N + 1) this.seed(5489);
      let kk = 0;
      for (; kk < MT_N - MT_M; kk++) {
        y = (mt[kk]! & 0x80000000) | (mt[kk + 1]! & 0x7fffffff);
        mt[kk] = mt[kk + MT_M]! ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      for (; kk < MT_N - 1; kk++) {
        y = (mt[kk]! & 0x80000000) | (mt[kk + 1]! & 0x7fffffff);
        mt[kk] = mt[kk + (MT_M - MT_N)]! ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      y = (mt[MT_N - 1]! & 0x80000000) | (mt[0]! & 0x7fffffff);
      mt[MT_N - 1] = mt[MT_M - 1]! ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      this.#mti = 0;
    }
    y = mt[this.#mti++]!;
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  /** MUSHclient's genrand() (mt19937ar.c line 177): a 53-bit double in [0, 1)
   * from a = int32 >> 5 and b = int32 >> 6, as a | b << 27. */
  real(): number {
    const a = this.int32() >>> 5;
    const b = this.int32() >>> 6;
    return (a + b * 134217728) * (1.0 / 9007199254740992.0);
  }
}

/** What the random modes need of a generator: MUSHclient's genrand(). */
export interface RandomSource {
  real(): number;
}

// ---------------------------------------------------------------------------
// Blend macros (blending.h). A = blend, B = base; both 0..255.
// ---------------------------------------------------------------------------
const cosTable = new Uint8Array(256);
{
  // biome-ignore lint/suspicious/noApproximativeNumericConstant: MUSHclient's own constant, not Math.PI
  const piDiv255 = 3.1415926535898 / 255.0;
  for (let i = 0; i < 256; i++) cosTable[i] = u8(64.0 - Math.cos(i * piDiv255) * 64.0 + 0.5);
}
type Blend = (a: number, b: number) => number;
const normal: Blend = (a) => a;
const lighten: Blend = (a, b) => (b > a ? b : a);
const darken: Blend = (a, b) => (b > a ? a : b);
const multiply: Blend = (a, b) => u8(idiv(a * b, 255));
const average: Blend = (a, b) => u8(idiv(a + b, 2));
const add: Blend = (a, b) => u8(a + b > 255 ? 255 : a + b);
const subtract: Blend = (a, b) => u8(a + b < 255 ? 0 : a + b - 255);
const difference: Blend = (a, b) => u8(Math.abs(a - b));
const negation: Blend = (a, b) => u8(255 - Math.abs(255 - a - b));
const screen: Blend = (a, b) => u8(255 - (((255 - a) * (255 - b)) >> 8));
const exclusion: Blend = (a, b) => u8(a + b - idiv(2 * a * b, 255));
const overlay: Blend = (a, b) =>
  u8(b < 128 ? idiv(2 * a * b, 255) : 255 - idiv(2 * (255 - a) * (255 - b), 255));
// blending.h line 30: only the first term is cast to uint8; the sum is an int.
const softLight: Blend = (a, b) =>
  u8((a * b) >> 8) + ((b * (255 - (((255 - b) * (255 - a)) >> 8) - ((a * b) >> 8))) >> 8);
const hardLight: Blend = (a, b) => overlay(b, a);
// blending.h line 32: unsigned long arithmetic.
const colorDodge: Blend = (a, b) =>
  u8(
    a === 255 ? a : Math.floor((b << 8) / (255 - a)) > 255 ? 255 : Math.floor((b << 8) / (255 - a)),
  );
// MUSHclient bug (blending.h line 33): 255 minus an unsigned long is unsigned,
// so the "< 0" test is never true; the value wraps and is cast to uint8.
const colorBurn: Blend = (a, b) => u8(a === 0 ? 0 : (255 - Math.floor(((255 - b) << 8) / a)) >>> 0);
const linearLight: Blend = (a, b) => (a < 128 ? subtract(2 * a, b) : add(2 * (a - 128), b));
const vividLight: Blend = (a, b) => (a < 128 ? colorBurn(2 * a, b) : colorDodge(2 * (a - 128), b));
const pinLight: Blend = (a, b) => (a < 128 ? darken(2 * a, b) : lighten(2 * (a - 128), b));
const hardMix: Blend = (a, b) => (a < 255 - b ? 0 : 255);
const reflect: Blend = (a, b) =>
  u8(b === 255 ? b : idiv(a * a, 255 - b) > 255 ? 255 : idiv(a * a, 255 - b));
const glow: Blend = (a, b) => reflect(b, a);
const phoenix: Blend = (a, b) => u8(Math.min(a, b) - Math.max(a, b) + 255);
const sqr = (x: number): number => x * x;
const freeze: Blend = (a, b) =>
  u8(a === 0 ? a : 255 - idiv(sqr(255 - b), a) < 0 ? 0 : 255 - idiv(sqr(255 - b), a));
const heat: Blend = (a, b) => freeze(b, a);
const stamp: Blend = (a, b) =>
  u8(b + 2 * a - 256 < 0 ? 0 : b + 2 * a - 256 > 255 ? 255 : b + 2 * a - 256);
const interpolate: Blend = (a, b) =>
  u8(cosTable[a]! + cosTable[b]! > 255 ? 255 : cosTable[a]! + cosTable[b]!);
const xor: Blend = (a, b) => (a ^ b) & 0xff;
const and: Blend = (a, b) => a & b & 0xff;
const or: Blend = (a, b) => (a | b) & 0xff;

/** Blend_Opacity (blending.h line 43). */
const blendOpacity = (a: number, b: number, f: Blend, o: number): number =>
  u8(o * f(a, b) + (1 - o) * b + 0.5);
/** Simple_Opacity (blending.h line 45). */
export const simpleOpacity = (b: number, x: number, o: number): number =>
  u8(o * x + (1 - o) * b + 0.5);

/** The per-channel modes 1..35 (4, dissolve, is per pixel). */
const CHANNEL_MODES: ReadonlyMap<number, Blend> = new Map([
  [1, normal],
  [2, average],
  [3, interpolate],
  [5, darken],
  [6, multiply],
  [7, colorBurn],
  [8, subtract],
  [9, (a: number, b: number) => colorBurn(b, a)],
  [10, subtract],
  [11, lighten],
  [12, screen],
  [13, colorDodge],
  [14, add],
  [15, (a: number, b: number) => colorDodge(b, a)],
  [16, add],
  [17, overlay],
  [18, softLight],
  [19, hardLight],
  [20, vividLight],
  [21, linearLight],
  [22, pinLight],
  [23, hardMix],
  [24, difference],
  [25, exclusion],
  [26, reflect],
  [27, glow],
  [28, freeze],
  [29, heat],
  [30, negation],
  [31, phoenix],
  [32, stamp],
  [33, xor],
  [34, and],
  [35, or],
]);

/** One channel of a "Colour_Op" mode: a plain value, or a conditional
 * expression passed as a macro argument (modes 42..50). */
type Channel = number | { readonly c: boolean; readonly x: number; readonly y: number };
type ColourOp = (
  rA: number,
  gA: number,
  bA: number,
  rB: number,
  gB: number,
  bB: number,
) => readonly [Channel, Channel, Channel];
const avg2 = (a: number, b: number): number => idiv(a + b, 2);
const cond = (c: boolean, x: number, y: number): Channel => ({ c, x, y });

/** Modes 36..59 (miniwindow.cpp lines 2250..2300). */
const COLOUR_MODES: ReadonlyMap<number, ColourOp> = new Map<number, ColourOp>([
  [36, (rA, _gA, _bA, _rB, gB, bB) => [rA, gB, bB]],
  [37, (_rA, gA, _bA, rB, _gB, bB) => [rB, gA, bB]],
  [38, (_rA, _gA, bA, rB, gB) => [rB, gB, bA]],
  [39, (rA, gA, _bA, _rB, _gB, bB) => [rA, gA, bB]],
  [40, (_rA, gA, bA, rB) => [rB, gA, bA]],
  [41, (rA, _gA, bA, _rB, gB) => [rA, gB, bA]],
  [42, (rA, gA, bA) => [rA, cond(gA > rA, rA, gA), bA]],
  [43, (rA, gA, bA) => [rA, cond(gA > bA, bA, gA), bA]],
  [44, (rA, gA, bA) => [rA, cond(gA > avg2(rA, bA), avg2(rA, bA), gA), bA]],
  [45, (rA, gA, bA) => [rA, gA, cond(bA > rA, rA, bA)]],
  [46, (rA, gA, bA) => [rA, gA, cond(bA > gA, gA, bA)]],
  [47, (rA, gA, bA) => [rA, gA, cond(bA > avg2(rA, gA), avg2(rA, gA), bA)]],
  [48, (rA, gA, bA) => [cond(rA > gA, gA, rA), gA, bA]],
  [49, (rA, gA, bA) => [cond(rA > bA, bA, rA), gA, bA]],
  [50, (rA, gA, bA) => [cond(rA > avg2(gA, bA), avg2(gA, bA), rA), gA, bA]],
  [51, (rA) => [rA, 0, 0]],
  [52, (_rA, gA) => [0, gA, 0]],
  [53, (_rA, _gA, bA) => [0, 0, bA]],
  [54, (_rA, gA, bA) => [0, gA, bA]],
  [55, (rA, _gA, bA) => [rA, 0, bA]],
  [56, (rA, gA) => [rA, gA, 0]],
  [57, (rA) => [rA, rA, rA]],
  [58, (_rA, gA) => [gA, gA, gA]],
  [59, (_rA, _gA, bA) => [bA, bA, bA]],
]);

/**
 * One channel of a Colour_Op result.
 *
 * MUSHclient bug (blending.h line 45 with miniwindow.cpp lines 2266..2278):
 * modes 42..50 pass a conditional as the macro argument X of
 * `Simple_Opacity(B, X, O)`, so `O * (c) ? x : y + (1 - O) * B + 0.5` parses
 * as `(O * (c)) ? x : (y + (1 - O) * B + 0.5)`. The Windows recording shows
 * exactly that.
 */
function colourChannel(f: Channel, b: number, o: number, withOpacity: boolean): number {
  if (typeof f === "number") return withOpacity ? simpleOpacity(b, f, o) : f & 0xff;
  if (!withOpacity) return (f.c ? f.x : f.y) & 0xff;
  return o * (f.c ? 1 : 0) ? u8(f.x) : u8(f.y + (1 - o) * b + 0.5);
}

// ---------------------------------------------------------------------------
// CColor (Color.cpp): RGB <-> HLS, as MUSHclient converts.
// ---------------------------------------------------------------------------
class CColor {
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

/** Modes 60..63 for one pixel: the base colour with the blend's hue,
 * saturation, both, or luminance. */
function hslMode(mode: number, rA: number, gA: number, bA: number, cB: CColor): void {
  const cA = new CColor();
  cA.setRgb(rA, gA, bA);
  if (mode === 60) cB.setHue(cA.hue());
  else if (mode === 61) cB.setSaturation(cA.saturation());
  else if (mode === 62) {
    cB.setHue(cA.hue());
    cB.setSaturation(cA.saturation());
  } else if (mode === 63) cB.setLuminance(cA.luminance());
}

// ---------------------------------------------------------------------------
// BlendImage (miniwindow.cpp BlendImage, lines 2046..2520)
// ---------------------------------------------------------------------------

/**
 * Blends DIB `a` (the image) into DIB `b` (the window), 24 bits, same
 * geometry. Returns false for an unknown mode (eUnknownOption).
 */
export function blendBuffers(
  a: Uint8Array,
  b: Uint8Array,
  height: number,
  perLine: number,
  mode: number,
  opacity: number,
  rng: RandomSource,
): boolean {
  const count = height * perLine;
  const op = CHANNEL_MODES.get(mode);
  if (op) {
    if (opacity < 1.0) {
      for (let i = 0; i < count; i++) b[i] = blendOpacity(a[i]!, b[i]!, op, opacity);
    } else for (let i = 0; i < count; i++) b[i] = op(a[i]!, b[i]!) & 0xff;
    return true;
  }
  // Per pixel, a row at a time, because a row may end in padding.
  const perPixel = (
    fn: (
      rA: number,
      gA: number,
      bA: number,
      rB: number,
      gB: number,
      bB: number,
    ) => readonly [number, number, number],
  ): void => {
    for (let row = 0; row < height; row++) {
      const base = row * perLine;
      for (let i = 0; i < perLine - 2; i += 3) {
        const [r, g, bl] = fn(
          a[base + i + 2]!,
          a[base + i + 1]!,
          a[base + i]!,
          b[base + i + 2]!,
          b[base + i + 1]!,
          b[base + i]!,
        );
        b[base + i] = bl;
        b[base + i + 1] = g;
        b[base + i + 2] = r;
      }
    }
  };
  if (mode === 4) {
    // dissolve
    perPixel((rA, gA, bA, rB, gB, bB) => {
      const rnd = rng.real();
      return rnd < opacity ? [rA, gA, bA] : [rB, gB, bB];
    });
    return true;
  }
  const cop = COLOUR_MODES.get(mode);
  if (cop) {
    const withOpacity = opacity < 1.0;
    perPixel((rA, gA, bA, rB, gB, bB) => {
      const [fR, fG, fB] = cop(rA, gA, bA, rB, gB, bB);
      return [
        colourChannel(fR, rB, opacity, withOpacity),
        colourChannel(fG, gB, opacity, withOpacity),
        colourChannel(fB, bB, opacity, withOpacity),
      ];
    });
    return true;
  }
  if (mode >= 60 && mode <= 64) {
    perPixel((rA, gA, bA, rB, gB, bB) => {
      if (mode === 64) {
        // hue to red, saturation to green, luminance to blue; the C code
        // computes them in the order blue, green, red
        const cA = new CColor();
        cA.setRgb(rA, gA, bA);
        const bl = simpleOpacity(bB, cA.luminance() * 255, opacity);
        const g = simpleOpacity(gB, cA.saturation() * 255, opacity);
        const r = simpleOpacity(rB, (cA.hue() / 360.0) * 255, opacity);
        return [r, g, bl];
      }
      const cB = new CColor();
      cB.setRgb(rB, gB, bB);
      hslMode(mode, rA, gA, bA, cB);
      return [
        simpleOpacity(rB, cB.red(), opacity),
        simpleOpacity(gB, cB.green(), opacity),
        simpleOpacity(bB, cB.blue(), opacity),
      ];
    });
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Filter (miniwindow.cpp lines 2748..3290)
// ---------------------------------------------------------------------------

/**
 * GeneralFilter (miniwindow.cpp line 2748): a 5-tap filter run horizontally
 * (Options != 2), then vertically (Options != 1), in place.
 *
 * MUSHclient bugs, reproduced because Windows shows them:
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
  opacity: number,
  rng: RandomSource,
): number {
  const rA = getR(blend),
    gA = getG(blend),
    bA = getB(blend);
  const rB = getR(base),
    gB = getG(base),
    bB = getB(base);
  if (opacity < 0.0 || opacity > 1.0) return -2;
  // Not in the source: at opacity 0 the Windows recording returns the base
  // colour even for modes 42..50, where the source's macro expansion (see
  // colourChannel) would not. Inferred from the recorded pixel_math table only.
  if (opacity === 0 && mode >= 1 && mode <= 64) return base & 0xffffff;
  let r: number, g: number, b: number;
  const op = CHANNEL_MODES.get(mode);
  const cop = COLOUR_MODES.get(mode);
  if (op) {
    if (opacity < 1.0) {
      r = blendOpacity(rA, rB, op, opacity);
      g = blendOpacity(gA, gB, op, opacity);
      b = blendOpacity(bA, bB, op, opacity);
    } else {
      r = op(rA, rB);
      g = op(gA, gB);
      b = op(bA, bB);
    }
  } else if (mode === 4) {
    const rnd = rng.real();
    r = rnd < opacity ? rA : rB;
    g = rnd < opacity ? gA : gB;
    b = rnd < opacity ? bA : bB;
  } else if (cop) {
    const [fR, fG, fB] = cop(rA, gA, bA, rB, gB, bB);
    // BlendPixel's Colour_Op assigns to long r, g, b: no uint8 cast at opacity 1
    const plain = (f: Channel): number => (typeof f === "number" ? f : f.c ? f.x : f.y);
    if (opacity < 1.0) {
      r = colourChannel(fR, rB, opacity, true);
      g = colourChannel(fG, gB, opacity, true);
      b = colourChannel(fB, bB, opacity, true);
    } else {
      r = plain(fR);
      g = plain(fG);
      b = plain(fB);
    }
  } else if (mode >= 60 && mode <= 64) {
    const cB = new CColor();
    // MUSHclient bug (methods_miniwindows.cpp line 1262): mode 64 never sets
    // cB, so it reads a default-constructed (black) colour.
    if (mode !== 64) {
      cB.setRgb(rB, gB, bB);
      hslMode(mode, rA, gA, bA, cB);
    }
    r = simpleOpacity(rB, cB.red(), opacity);
    g = simpleOpacity(gB, cB.green(), opacity);
    b = simpleOpacity(bB, cB.blue(), opacity);
  } else return -1;
  return rgb(clamp(r), clamp(g), clamp(b));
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

/** MakeTexture (miniwindow.cpp line 2555), gradient mode 3: columns in the
 * outer loop, each byte `(col ^ row) * channel` cast to a byte; rows are DIB
 * rows (bottom-up). */
export function makeTexture(
  multiplier: number,
  buf: Uint8Array,
  width: number,
  height: number,
): void {
  const rv = getR(multiplier),
    gv = getG(multiplier),
    bv = getB(multiplier);
  const inc = bytesPerLine(width, 24);
  for (let col = 0; col < width; col++) {
    let p = col * 3;
    for (let row = 0; row < height; row++, p += inc) {
      const c = col ^ row;
      buf[p] = (c * bv) & 0xff;
      buf[p + 1] = (c * gv) & 0xff;
      buf[p + 2] = (c * rv) & 0xff;
    }
  }
}
