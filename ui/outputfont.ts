// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The output drawn in the world's own font, as MUSHclient draws it, without
// the DOM. MUSHclient makes the output font from the world's
// `output_font_name`, `output_font_height` in points (a character height of
// points * 96 / 72 pixels, rounded, at Windows' 96 pixels an inch) and
// `output_font_weight`; bold text uses the same font made bold, and the
// font's metrics are taken from the bold one. The text starts
// `pixel_offset` pixels from the output's left edge, with nothing on the
// right, and when the wrap column follows the window its width in
// characters is (the width available - `pixel_offset`) / the font's average
// character width, whole characters only.
//
// A browser has the fonts installed on the system and those a page loads;
// the world's font comes first and the page's own monospace list after it,
// for when the browser does not have it. Whether it does is told by
// measuring: a font the browser lacks measures as the fallback after it,
// whichever fallback that is.

import type { Effect } from "../protocol/session.ts";
import { decodeBytes } from "./text.ts";

/** The world's output font, as the engine named it. */
export interface OutputFont {
  readonly name: string;
  readonly points: number;
  readonly weight: number;
  readonly pixelOffset: number;
  readonly lineSpacing: number;
}

/** The effect as the page keeps it (names are the world file's bytes, Windows-1252). */
export function outputFontFrom(e: Extract<Effect, { effect: "outputFont" }>): OutputFont {
  return {
    name: decodeBytes(e.name, "windows-1252").trim(),
    points: e.points,
    weight: e.weight,
    pixelOffset: Math.max(0, e.pixelOffset),
    lineSpacing: Math.max(0, e.lineSpacing),
  };
}

/** The character height in CSS pixels MUSHclient gives a size in points (10 when none). */
export function fontPixels(points: number): number {
  return Math.round(((points > 0 ? points : 10) * 96) / 72);
}

/** A font family name as CSS writes it, quoted. */
export function cssFamily(name: string): string {
  return `"${name.replace(/["\\]/g, (c) => `\\${c}`)}"`;
}

/** How the output is drawn: the CSS font family, size, weight and the left padding. */
export interface OutputStyle {
  readonly family: string;
  readonly sizePx: number;
  readonly weight: string;
  readonly paddingLeft: number;
  readonly paddingRight: number;
  /** A line's height in pixels, or null for the font's own. */
  readonly lineHeight: number | null;
}

/** The page's own padding when no world font is in use: 2 pixels each side. */
export const PAGE_PADDING = 2;

/**
 * How to draw the output for a world font (`fallback` is the page's own
 * family list, which follows the world's font); null for the page's own
 * style (no world open, or a world naming no font).
 */
export function outputStyle(f: OutputFont | null, fallback: string): OutputStyle | null {
  if (f === null || f.name === "") return null;
  return {
    family: `${cssFamily(f.name)}, ${fallback}`,
    sizePx: fontPixels(f.points),
    weight: f.weight > 0 ? String(Math.min(1000, f.weight)) : "normal",
    paddingLeft: f.pixelOffset,
    paddingRight: 0,
    lineHeight: f.lineSpacing > 0 ? f.lineSpacing : null,
  };
}

/**
 * The columns that fit, as MUSHclient counts them: (the width available -
 * the left offset) / the character width, whole characters only. `available`
 * is the text rectangle's inside width when one is set, else the output's
 * client width (without its scroll bar).
 */
export function outputColumns(available: number, offset: number, charWidth: number): number {
  if (!(charWidth > 0)) return 0;
  return Math.max(0, Math.floor((available - offset) / charWidth));
}

/** A sample of text for telling fonts apart by their width. */
const SAMPLE = "mmmmmmmmmmlliiWW@@0O";

/**
 * Whether the browser has the font `name`: measured at a large size with
 * two different generic fallbacks after it, it differs from the fallback
 * alone in at least one. `measure` gives a CSS font's width of a string.
 */
export function fontAvailable(
  name: string,
  measure: (font: string, text: string) => number,
): boolean {
  for (const generic of ["monospace", "serif"]) {
    const alone = measure(`72px ${generic}`, SAMPLE);
    const withName = measure(`72px ${cssFamily(name)}, ${generic}`, SAMPLE);
    if (Math.abs(alone - withName) > 0.01) return true;
  }
  return false;
}

/** The log line when the browser does not have the world's font. */
export function missingFontLine(f: OutputFont): string {
  return (
    `the world asks for the output font "${f.name}" at ${f.points} points; this browser ` +
    "does not have it, so the output uses the page's own monospace font at that size"
  );
}
