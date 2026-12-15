// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `SetOutputFont(FontName, PointSize)` (methods_output.cpp, which calls
// `ChangeFont` in doc.cpp). MUSHclient makes the output's fonts from the
// name and size given, at normal weight (FW_NORMAL, 400), with the world's
// charset, bold, italic and underline settings and line spacing kept; it
// does not store the name or size in the world's options, so `GetOption`
// and a saved world file keep the old ones, and the next `SetOption` or
// `SetAlphaOption` of an option that remakes the output font
// (`output_font_name`, `output_font_height`, `output_font_weight`,
// `output_font_charset`, `line_spacing`, `show_bold`, `show_italic`,
// `show_underline`) makes it from the options again. The character width
// and height (`GetInfo` 240 and 241, and 212 and 213) are the new font's;
// the window is sized again and the view redrawn. A size of 0 is taken as 10.
// It returns nothing.
//
// The page draws the output, so the font goes to it in the `outputFont`
// effect; the measured width and height come back in the page's state, so
// `GetInfo` 240 and 241 change once the page has drawn the new font, not
// within the calling script.
//
// Made per session (`createOutputFontRegistry`): the font leaves through the
// engine's worker.

import type { ByteString } from "../../api/storage.ts";
import { done, num, type Registry, str, toShort } from "./common.ts";

/** The functions of `createOutputFontRegistry`, by the name a script sees. */
export const OUTPUT_FONT_FUNCTIONS: readonly string[] = ["SetOutputFont"];

/** The options whose setting remakes the output font from the options. */
export const OUTPUT_FONT_OPTIONS: ReadonlySet<string> = new Set([
  "output_font_name",
  "output_font_height",
  "output_font_weight",
  "output_font_charset",
  "line_spacing",
  "show_bold",
  "show_italic",
  "show_underline",
]);

/** The font `SetOutputFont` asked for: drawn instead of the options' until one of them is set. */
export interface ScriptOutputFont {
  readonly name: ByteString;
  readonly points: number;
  readonly weight: number;
}

/** MUSHclient's FW_NORMAL. */
const NORMAL_WEIGHT = 400;

/** `SetOutputFont`, giving each font to `set` (the worker draws the output in it). */
export function createOutputFontRegistry(set: (font: ScriptOutputFont) => void): {
  readonly owner: string;
  readonly functions: Registry;
} {
  return {
    owner: "ui",
    functions: {
      "world.SetOutputFont": done((_c, a) => {
        // PointSize is a short; 0 means 10, as ChangeFont draws it.
        const size = toShort(num(a[1]));
        set({ name: str(a[0]), points: size === 0 ? 10 : size, weight: NORMAL_WEIGHT });
        return undefined;
      }),
    },
  };
}
