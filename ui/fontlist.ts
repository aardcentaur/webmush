// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The fonts the Output and Commands pages offer for the output and input
// fonts: fixed-pitch fonts only, since the output lays text out in columns.
// Two sources: the families the engine holds (the store's font folder and
// fonts scripts added), each with its pitch as the engine reads the file;
// and the fixed-pitch fonts this browser has, found by measuring a fixed list
// of well-known monospace names, since a page cannot list the fonts
// installed (and the API that could asks the player for permission). The
// world's own font is always offered, whatever either source says, so the
// list never claims the world holds another.

import { cssFamily, fontAvailable } from "./outputfont.ts";

/**
 * Well-known fixed-pitch fonts, from Windows, macOS, Linux and those players
 * often install, tried in this browser by measuring.
 */
export const MONOSPACE_CANDIDATES: readonly string[] = [
  "Andale Mono",
  "Anonymous Pro",
  "Cascadia Code",
  "Cascadia Mono",
  "Consolas",
  "Courier",
  "Courier New",
  "DejaVu Sans Mono",
  "Dina",
  "Droid Sans Mono",
  "Fira Code",
  "Fira Mono",
  "FixedSys",
  "IBM Plex Mono",
  "Inconsolata",
  "JetBrains Mono",
  "Liberation Mono",
  "Lucida Console",
  "Lucida Sans Typewriter",
  "Menlo",
  "Monaco",
  "Noto Mono",
  "Noto Sans Mono",
  "Roboto Mono",
  "SF Mono",
  "Source Code Pro",
  "Terminal",
  "Ubuntu Mono",
];

/** Strings of the narrowest and widest letters: equal in width only in a fixed-pitch font. */
const NARROW = "iiiiiiiiiillllllllll";
const WIDE = "WWWWWWWWWWMMMMMMMMMM";

/**
 * Whether this browser has `name` and it is fixed pitch: the font is there
 * (`fontAvailable`'s rule) and its narrowest and widest letters measure the
 * same. `measure` gives a CSS font's width of a string.
 */
export function browserMonospace(
  name: string,
  measure: (font: string, text: string) => number,
): boolean {
  if (!fontAvailable(name, measure)) return false;
  // Measured with a proportional fallback, so a missing glyph does not pass as fixed.
  const font = `72px ${cssFamily(name)}, serif`;
  return Math.abs(measure(font, NARROW) - measure(font, WIDE)) < 0.5;
}

/**
 * The names the font list offers: the engine's fixed-pitch families, the
 * browser's, and the world's current font, each once (names compared
 * without regard to case, the first spelling kept: the current font's, then
 * the engine's, then the browser's), sorted by name without regard to case.
 * A blank current font is not added.
 */
export function fontChoices(
  engine: readonly { readonly name: string; readonly fixedPitch: boolean }[],
  browser: readonly string[],
  current: string,
): string[] {
  const seen = new Map<string, string>();
  const add = (name: string): void => {
    const n = name.trim();
    if (n !== "" && !seen.has(n.toLowerCase())) seen.set(n.toLowerCase(), n);
  };
  add(current);
  for (const f of engine) if (f.fixedPitch) add(f.name);
  for (const name of browser) add(name);
  return [...seen.entries()]
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([, v]) => v);
}
