// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `AdjustColour (Colour, Method)`: a colour made lighter, darker, more or
// less colourful, or inverted.
//
// The methods, the amounts and the limits are MUSHclient's (Utilities.cpp):
//   1  invert each of red, green and blue (255 minus the value)
//   2  luminance + 0.02, at most 1
//   3  luminance - 0.02, at least 0
//   4  saturation - 0.05, at least 0
//   5  saturation + 0.05, at most 1
//   anything else: the colour unchanged (its low 24 bits)
// For 2 to 5 the colour is taken to hue, luminance and saturation, the one
// value is changed, and the colour is taken back; MUSHclient does the
// arithmetic on the changed value in single precision (`0.02f`).
//
// The conversion between red, green, blue and hue, luminance, saturation is
// written here from the published HLS model: Foley, van Dam, Feiner and
// Hughes, "Computer Graphics: Principles and Practice", the RGB_To_HLS and
// HLS_To_RGB procedures (the same model as Windows' ColorRGBToHLS, which
// scales it to 0..240). It is done in double precision with each channel
// rounded to the nearest whole value at the end. MUSHclient's own conversion
// may round differently, so a result can differ from MUSHclient's by one in a
// channel; exact agreement on every input has not been checked.
//
// Colours are packed as Windows' COLORREF: 0x00BBGGRR.

import { done, num, type Registry, toLong, toShort } from "./common.ts";

/** A colour's hue (0 up to 360 degrees), luminance and saturation (0 to 1). */
export interface Hls {
  h: number;
  l: number;
  s: number;
}

/** RGB to HLS, after Foley and van Dam; an achromatic colour has hue 0. */
export function rgbToHls(colour: number): Hls {
  const r = (colour & 0xff) / 255;
  const g = ((colour >> 8) & 0xff) / 255;
  const b = ((colour >> 16) & 0xff) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, l, s: 0 };
  const delta = max - min;
  const s = l <= 0.5 ? delta / (max + min) : delta / (2 - max - min);
  let h: number;
  if (r === max)
    h = (g - b) / delta; // between yellow and magenta
  else if (g === max)
    h = 2 + (b - r) / delta; // between cyan and yellow
  else h = 4 + (r - g) / delta; // between magenta and cyan
  h *= 60;
  if (h < 0) h += 360;
  return { h, l, s };
}

/** One channel from the two intermediate values and a hue, after Foley and van Dam. */
function channel(n1: number, n2: number, hue: number): number {
  let h = hue;
  if (h >= 360) h -= 360;
  if (h < 0) h += 360;
  if (h < 60) return n1 + ((n2 - n1) * h) / 60;
  if (h < 180) return n2;
  if (h < 240) return n1 + ((n2 - n1) * (240 - h)) / 60;
  return n1;
}

/** A value from 0 to 1 as a byte, rounded to the nearest. */
function toByte(v: number): number {
  return Math.min(255, Math.max(0, Math.round(v * 255)));
}

/** HLS to RGB, after Foley and van Dam, packed as 0x00BBGGRR. */
export function hlsToRgb({ h, l, s }: Hls): number {
  if (s === 0) {
    const v = toByte(l);
    return v | (v << 8) | (v << 16);
  }
  const m2 = l <= 0.5 ? l * (1 + s) : l + s - l * s;
  const m1 = 2 * l - m2;
  const r = toByte(channel(m1, m2, h + 120));
  const g = toByte(channel(m1, m2, h));
  const b = toByte(channel(m1, m2, h - 120));
  return r | (g << 8) | (b << 16);
}

/** Single-precision `x + step`, kept between 0 and 1, as MUSHclient's `float` arithmetic does it. */
function stepFloat(x: number, step: number): number {
  const v = Math.fround(Math.fround(x) + Math.fround(step));
  return v > 1 ? 1 : v < 0 ? 0 : v;
}

export const ADJUST_INVERT = 1;
export const ADJUST_LIGHTER = 2;
export const ADJUST_DARKER = 3;
export const ADJUST_LESS_COLOUR = 4;
export const ADJUST_MORE_COLOUR = 5;

/** `AdjustColour`: `colour` (a C long) changed by `method` (a C short). */
export function adjustColour(colour: number, method: number): number {
  const c = colour & 0xffffff;
  if (method === ADJUST_INVERT) {
    return (
      (255 - (c & 0xff)) | ((255 - ((c >> 8) & 0xff)) << 8) | ((255 - ((c >> 16) & 0xff)) << 16)
    );
  }
  const hls = rgbToHls(c);
  switch (method) {
    case ADJUST_LIGHTER:
      return hlsToRgb({ ...hls, l: stepFloat(hls.l, 0.02) });
    case ADJUST_DARKER:
      return hlsToRgb({ ...hls, l: stepFloat(hls.l, -0.02) });
    case ADJUST_LESS_COLOUR:
      return hlsToRgb({ ...hls, s: stepFloat(hls.s, -0.05) });
    case ADJUST_MORE_COLOUR:
      return hlsToRgb({ ...hls, s: stepFloat(hls.s, 0.05) });
    default:
      return c;
  }
}

export const COLOUR_ADJUST_FUNCTIONS: Registry = {
  "world.AdjustColour": done((_c, a) => adjustColour(toLong(num(a[0])), toShort(num(a[1])))),
};
