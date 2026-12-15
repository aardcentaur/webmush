// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A font file for the output when the browser lacks the world's output font
// and the world has a file for it (the engine's choice; protocol/fonts.ts):
// what the page asks for, and what it does with the answer, without the DOM.
//
// The page asks only for the world's output font, only when measuring shows
// the browser lacks it, and for two styles at most: the face the text is
// drawn in (bold when the world's weight is 600 or more) and the bold face
// for bold text; italic is left to the browser to slant. Each family and
// style is asked once while a world is open. A file that comes is registered
// with the browser under the world's font name, so the CSS that names the
// font picks it up, at the weight it was asked for; once the browser has
// loaded it, the output is measured again and its columns reported.

import type { FontFileMessage } from "../protocol/fonts.ts";
import { FONT_FILE_LIMIT } from "../protocol/fonts.ts";
import { missingFontLine, type OutputFont } from "./outputfont.ts";
import { decodeBytes } from "./text.ts";

/** A style the page asks for. */
export interface WantedStyle {
  readonly bold: boolean;
  readonly italic: boolean;
}

/** A font file to give the browser. */
export interface FontToRegister {
  /** The CSS family: the world's font name. */
  readonly family: string;
  readonly weight: "400" | "700";
  readonly data: Uint8Array;
  /** The file's path in the player's files, for the log. */
  readonly path: string;
}

/** What to do with an answer. */
export interface FontFileStep {
  readonly register: FontToRegister | null;
  readonly log: string | null;
}

const BOLD_WEIGHT = 600;

export class OutputFontFiles {
  readonly #asked = new Set<string>();
  #pending: FontToRegister[] = [];

  /** The world closed: nothing is asked or waiting any more. */
  reset(): void {
    this.#asked.clear();
    this.#pending = [];
  }

  /**
   * The styles to ask the engine for now: none when the font is the page's
   * own or the browser has it, and none asked before.
   */
  wants(font: OutputFont | null, available: boolean): WantedStyle[] {
    if (font === null || font.name === "" || available) return [];
    const body = { bold: font.weight >= BOLD_WEIGHT, italic: false };
    const styles = body.bold ? [body] : [body, { bold: true, italic: false }];
    const out: WantedStyle[] = [];
    for (const s of styles) {
      const key = `${font.name.toLowerCase()}|${s.bold}|${s.italic}`;
      if (this.#asked.has(key)) continue;
      this.#asked.add(key);
      out.push(s);
    }
    return out;
  }

  /**
   * The engine's answer, for the output font now drawn (`font`): a file to
   * register, kept until `take`, and the log's one line (for the style the
   * text is drawn in; the bold face's answer is logged only when a file
   * comes). An answer for a font no longer drawn is dropped.
   */
  received(m: FontFileMessage, font: OutputFont | null): FontFileStep {
    const family = decodeBytes(m.family, "windows-1252").trim();
    if (font === null || family.toLowerCase() !== font.name.toLowerCase()) {
      return { register: null, log: null };
    }
    const body = m.bold === font.weight >= BOLD_WEIGHT && !m.italic;
    const a = m.answer;
    const name = font.name;
    const fallback = "the output uses the page's own monospace font at that size";
    switch (a.kind) {
      case "file": {
        const path = decodeBytes(a.path, "windows-1252");
        const register: FontToRegister = {
          family: name,
          weight: m.bold ? "700" : "400",
          data: a.data,
          path,
        };
        this.#pending.push(register);
        return {
          register,
          log:
            `the world asks for the output font "${name}", which this browser does not have: ` +
            `using the font file ${path}${m.bold ? " for bold text" : ""} from your files`,
        };
      }
      case "bitmap":
        return {
          register: null,
          log: body
            ? `the world's output font "${name}" is a bitmap font (${decodeBytes(
                a.path,
                "windows-1252",
              )}), which a browser cannot draw as text: ${fallback}`
            : null,
        };
      case "collection":
        return {
          register: null,
          log: body
            ? `the world's output font "${name}" is in a TrueType collection (${decodeBytes(
                a.path,
                "windows-1252",
              )}), which is not given to the browser: ${fallback}`
            : null,
        };
      case "tooLarge":
        return {
          register: null,
          log: body
            ? `the world's output font "${name}" is in ${decodeBytes(
                a.path,
                "windows-1252",
              )}, ${a.size} bytes, more than the ${FONT_FILE_LIMIT} bytes the page takes: ${fallback}`
            : null,
        };
      case "none":
        return { register: null, log: body ? missingFontLine(font) : null };
    }
  }

  /** The files waiting to be given to the browser, once each. */
  take(): FontToRegister[] {
    const out = this.#pending;
    this.#pending = [];
    return out;
  }
}
