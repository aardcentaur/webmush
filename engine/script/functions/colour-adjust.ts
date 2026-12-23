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
// value is changed, and the colour is taken back, by MUSHclient's own
// conversion (CColor in engine/miniwin/pixelops.ts). The conversion is in double
// precision, and the changed value is held in single precision (`0.02f`).
//
// Colours are packed as Windows' COLORREF: 0x00BBGGRR.

import { CColor } from "../../miniwin/pixelops.ts";
import { done, num, type Registry, toLong, toShort } from "./common.ts";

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
  const clr = new CColor();
  clr.setRgb(c & 0xff, (c >> 8) & 0xff, (c >> 16) & 0xff);
  switch (method) {
    case ADJUST_LIGHTER:
      clr.setLuminance(stepFloat(clr.luminance(), 0.02));
      break;
    case ADJUST_DARKER:
      clr.setLuminance(stepFloat(clr.luminance(), -0.02));
      break;
    case ADJUST_LESS_COLOUR:
      clr.setSaturation(stepFloat(clr.saturation(), -0.05));
      break;
    case ADJUST_MORE_COLOUR:
      clr.setSaturation(stepFloat(clr.saturation(), 0.05));
      break;
    default:
      return c;
  }
  return clr.red() | (clr.green() << 8) | (clr.blue() << 16);
}

export const COLOUR_ADJUST_FUNCTIONS: Registry = {
  "world.AdjustColour": done((_c, a) => adjustColour(toLong(num(a[0])), toShort(num(a[1])))),
};
