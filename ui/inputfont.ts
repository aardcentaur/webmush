// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The input line drawn in the world's input font, as MUSHclient draws its
// command window (`ChangeInputFont`, doc.cpp), without the DOM: the world's
// `input_font_name` at `input_font_height` points (10 when 0; a character
// height of points * 96 / 72 pixels at Windows' 96 pixels an inch), at
// `input_font_weight` (0: the font's own) and italic when
// `input_font_italic` is set; or the font `SetInputFont` set, until a script
// next sets one of those options (the engine decides which and sends it).
// The world's font comes first and the page's own monospace list after it.
//
// When measuring shows the browser lacks the font, the engine is asked for
// the world's file of that family, as for the output font, in the style the
// line is drawn in only (the line is never bold or italic in parts); a file
// that comes is given to the browser under the font's name. The line's
// height and character width are measured from the font drawn and reported
// in the page state (`GetInfo` 214 and 215), and the input bar's wrapping
// (inputwrap.ts) is measured in it.

import type { FontFileMessage } from "../protocol/fonts.ts";
import type { InputFontEffect } from "../protocol/input.ts";
import type { FontToRegister } from "./outputfontfile.ts";
import { cssFamily, fontPixels } from "./outputfont.ts";
import { decodeBytes } from "./text.ts";

/** The world's input font, as the engine named it. */
export interface InputFont {
  readonly name: string;
  readonly points: number;
  readonly weight: number;
  readonly italic: boolean;
}

/** The effect as the page keeps it (names are the world file's bytes, Windows-1252). */
export function inputFontFrom(e: InputFontEffect): InputFont {
  return {
    name: decodeBytes(e.name, "windows-1252").trim(),
    points: e.points,
    weight: e.weight,
    italic: e.italic,
  };
}

/** How the input line is drawn: CSS font family, size, weight and style; null for the page's own. */
export interface InputStyle {
  readonly family: string;
  readonly sizePx: number;
  readonly weight: string;
  readonly style: "italic" | "normal";
}

export function inputStyle(f: InputFont | null, fallback: string): InputStyle | null {
  if (f === null || f.name === "") return null;
  return {
    family: `${cssFamily(f.name)}, ${fallback}`,
    sizePx: fontPixels(f.points),
    weight: f.weight > 0 ? String(Math.min(1000, f.weight)) : "normal",
    style: f.italic ? "italic" : "normal",
  };
}

const BOLD_WEIGHT = 600;

/** The font files asked for the input font and the answers, one style per family. */
export class InputFontFiles {
  readonly #asked = new Set<string>();
  #pending: FontToRegister[] = [];

  reset(): void {
    this.#asked.clear();
    this.#pending = [];
  }

  /** The style to ask for now: none when the browser has the font or it was asked before. */
  wants(font: InputFont | null, available: boolean): { bold: boolean; italic: boolean }[] {
    if (font === null || font.name === "" || available) return [];
    const style = { bold: font.weight >= BOLD_WEIGHT, italic: false };
    const key = `${font.name.toLowerCase()}|${style.bold}`;
    if (this.#asked.has(key)) return [];
    this.#asked.add(key);
    return [style];
  }

  /** The engine's answer for the input font now drawn: a file kept for `take`, and the log's line. */
  received(
    m: FontFileMessage,
    font: InputFont | null,
  ): { readonly register: FontToRegister | null; readonly log: string | null } {
    const family = decodeBytes(m.family, "windows-1252").trim();
    if (font === null || family.toLowerCase() !== font.name.toLowerCase()) {
      return { register: null, log: null };
    }
    if (m.bold !== font.weight >= BOLD_WEIGHT || m.italic) return { register: null, log: null };
    const a = m.answer;
    const fallback = "the input line uses the page's own monospace font at that size";
    switch (a.kind) {
      case "file": {
        const path = decodeBytes(a.path, "windows-1252");
        const register: FontToRegister = {
          family: font.name,
          weight: m.bold ? "700" : "400",
          data: a.data,
          path,
        };
        this.#pending.push(register);
        return {
          register,
          log:
            `the world asks for the input font "${font.name}", which this browser does not ` +
            `have: using the font file ${path} from your files`,
        };
      }
      case "bitmap":
        return {
          register: null,
          log: `the world's input font "${font.name}" is a bitmap font (${decodeBytes(
            a.path,
            "windows-1252",
          )}), which a browser cannot draw as text: ${fallback}`,
        };
      case "collection":
      case "tooLarge":
        return {
          register: null,
          log: `the world's input font "${font.name}" is in ${decodeBytes(
            a.path,
            "windows-1252",
          )}, which is not given to the browser: ${fallback}`,
        };
      case "none":
        return {
          register: null,
          log:
            `the world asks for the input font "${font.name}" at ${font.points} points; this ` +
            `browser does not have it, so ${fallback}`,
        };
    }
  }

  take(): FontToRegister[] {
    const out = this.#pending;
    this.#pending = [];
    return out;
  }
}
