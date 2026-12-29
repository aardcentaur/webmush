// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's default colour tables, and how it turns a style's colour
// numbers into the colours drawn. A style holds its colours in one of three
// forms, told apart by the colour-type bits of its flags: ANSI (an index
// into the ANSI tables, or into the 256-colour table from 8 up), custom (an
// index into the custom colours) or RGB (the colour itself).

import type { Rgb } from "../../protocol/envelope.ts";
import type { ColourTables, DecoderSettings } from "../api/net.ts";

/** Windows' `RGB(r, g, b)`: `0x00BBGGRR`. */
export function rgb(r: number, g: number, b: number): Rgb {
  return ((r & 0xff) | ((g & 0xff) << 8) | ((b & 0xff) << 16)) >>> 0;
}

/** ANSI colour indexes. */
export const BLACK = 0;
export const WHITE = 7;

/** Style flag bits (the same values as protocol/lines.ts `STYLE`). */
export const HILITE = 0x0001;
export const UNDERLINE = 0x0002;
export const BLINK = 0x0004;
export const INVERSE = 0x0008;
export const STRIKEOUT = 0x0020;
export const COLOURTYPE = 0x0300;
export const COLOUR_ANSI = 0x0000;
export const COLOUR_CUSTOM = 0x0100;
export const COLOUR_RGB = 0x0200;
export const ACTIONTYPE = 0x0c00;
export const STYLE_BITS = 0x0fff;

/** The xterm cube's steps. */
const XTERM_STEPS = [0, 95, 135, 175, 215, 255];

/**
 * The 256-colour table, one for the whole program as MUSHclient's
 * `xterm_256_colours` is: every world's decoder reads this array (its colour
 * tables share it), so a change of the cube (`setColourCube`) reaches every
 * world from its next colour code.
 */
const XTERM_COLOURS: Rgb[] = xterm256();

/**
 * `utils.colourcube`: the 6x6x6 cube at 16 to 231 of the 256-colour table,
 * 1 for xterm's (0, 95, 135, 175, 215, 255: the default) or 2 for evenly
 * spaced steps of 51 (the "Netscape" cube). False for any other number.
 */
export function setColourCube(which: number): boolean {
  if (which !== 1 && which !== 2) return false;
  const values = which === 1 ? XTERM_STEPS : [0, 51, 102, 153, 204, 255];
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        XTERM_COLOURS[16 + r * 36 + g * 6 + b] = rgb(values[r]!, values[g]!, values[b]!);
      }
    }
  }
  return true;
}

/** MUSHclient's `Generate256colours`: 16 ANSI-like colours, a 6x6x6 cube, 24 greys. */
export function xterm256(): Rgb[] {
  const t: Rgb[] = [
    rgb(0, 0, 0),
    rgb(128, 0, 0),
    rgb(0, 128, 0),
    rgb(128, 128, 0),
    rgb(0, 0, 128),
    rgb(128, 0, 128),
    rgb(0, 128, 128),
    rgb(192, 192, 192),
    rgb(128, 128, 128),
    rgb(255, 0, 0),
    rgb(0, 255, 0),
    rgb(255, 255, 0),
    rgb(0, 0, 255),
    rgb(255, 0, 255),
    rgb(0, 255, 255),
    rgb(255, 255, 255),
  ];
  const values = XTERM_STEPS;
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) t.push(rgb(values[r]!, values[g]!, values[b]!));
    }
  }
  for (let grey = 0; grey < 24; grey++) {
    const v = 8 + grey * 10;
    t.push(rgb(v, v, v));
  }
  return t;
}

/** The colours a new MUSHclient world starts with (`SetDefaultAnsiColours`, `SetDefaultCustomColours`). */
export function defaultColourTables(): ColourTables {
  const custom: Rgb[] = [
    rgb(255, 128, 128),
    rgb(255, 255, 128),
    rgb(128, 255, 128),
    rgb(128, 255, 255),
    rgb(0, 128, 255),
    rgb(255, 128, 192),
    rgb(255, 0, 0),
    rgb(0, 128, 192),
    rgb(255, 0, 255),
    rgb(128, 64, 64),
    rgb(255, 128, 64),
    rgb(0, 128, 128),
    rgb(0, 64, 128),
    rgb(255, 0, 128),
    rgb(0, 128, 0),
    rgb(0, 0, 255),
  ];
  return {
    normal: [
      rgb(0, 0, 0),
      rgb(128, 0, 0),
      rgb(0, 128, 0),
      rgb(128, 128, 0),
      rgb(0, 0, 128),
      rgb(128, 0, 128),
      rgb(0, 128, 128),
      rgb(192, 192, 192),
    ],
    bold: [
      rgb(128, 128, 128),
      rgb(255, 0, 0),
      rgb(0, 255, 0),
      rgb(255, 255, 0),
      rgb(0, 0, 255),
      rgb(255, 0, 255),
      rgb(0, 255, 255),
      rgb(255, 255, 255),
    ],
    customText: custom,
    customBack: new Array<Rgb>(16).fill(rgb(0, 0, 0)),
    xterm: XTERM_COLOURS,
  };
}

/** The decoder's settings as a new MUSHclient world has them. */
export function defaultDecoderSettings(): DecoderSettings {
  return {
    convertGaToNewline: false,
    carriageReturnClearsLine: false,
    utf8: false,
    naws: false,
    noEchoOff: false,
    disableCompression: false,
    terminalIdentification: new Uint8Array([109, 117, 115, 104, 99, 108, 105, 101, 110, 116]), // "mushclient"
    wrapColumn: 80,
    windowRows: 24,
    tls: false,
    alternativeInverse: false,
    custom16IsDefaultColour: false,
    colours: defaultColourTables(),
    tabs: "expand",
  };
}

// An index from a style whose colour type was changed under it (MUSHclient
// can do that, see the decoder's handling of SGR 29) may be out of range;
// MUSHclient would read past its table. Keep it in range instead.
const at = (t: readonly Rgb[], i: number): Rgb => t[i & (t.length - 1)] ?? 0;

/**
 * The colours a style is drawn in, text then background: MUSHclient's
 * `GetStyleRGB`. Inverse is applied here.
 */
export function styleColours(
  flags: number,
  fore: number,
  back: number,
  s: Pick<DecoderSettings, "alternativeInverse" | "colours">,
): [Rgb, Rgb] {
  const c = s.colours;
  const type = flags & COLOURTYPE;
  if (type === COLOUR_CUSTOM) {
    return flags & INVERSE
      ? [at(c.customBack, fore), at(c.customText, fore)]
      : [at(c.customText, fore), at(c.customBack, fore)];
  }
  if (type === COLOUR_RGB) {
    return flags & INVERSE ? [back >>> 0, fore >>> 0] : [fore >>> 0, back >>> 0];
  }
  const ansi = (i: number, bold: boolean): Rgb =>
    (i & 0xff) >= 8 ? at(c.xterm, i) : bold ? at(c.bold, i) : at(c.normal, i);
  const bold = (flags & HILITE) !== 0;
  if (s.alternativeInverse) {
    return flags & INVERSE
      ? [ansi(back, false), ansi(fore, bold)]
      : [ansi(fore, bold), ansi(back, false)];
  }
  const [f, b] = flags & INVERSE ? [back, fore] : [fore, back];
  return [ansi(f, bold), ansi(b, false)];
}
