// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `SetInputFont(FontName, PointSize, Weight, Italic)` (methods_commands.cpp,
// which calls `ChangeInputFont` in doc.cpp). MUSHclient makes the command
// window's font from the name, size (0 taken as 10), weight and italic
// given, with the default character set; it does not store them in the
// world's options, so `GetOption` and a saved world file keep the old ones,
// and the next `SetOption` or `SetAlphaOption` of an option that remakes the
// input font (`input_font_name`, `input_font_height`, `input_font_weight`,
// `input_font_italic`, `input_font_charset`) makes it from the options
// again. The character height and width (`GetInfo` 214 and 215) are the new
// font's. It returns nothing.
//
// The page draws the input line, so the font goes to it in the `inputFont`
// effect; the measured height and width come back in the page's state, so
// `GetInfo` 214 and 215 change once the page has drawn the new font, not
// within the calling script.

import type { ByteString } from "../../api/storage.ts";
import { done, num, type Registry, str, toShort } from "./common.ts";

/** The functions of `createInputFontRegistry`, by the name a script sees. */
export const INPUT_FONT_FUNCTIONS: readonly string[] = ["SetInputFont"];

/** The options whose setting remakes the input font from the options. */
export const INPUT_FONT_OPTIONS: ReadonlySet<string> = new Set([
  "input_font_name",
  "input_font_height",
  "input_font_weight",
  "input_font_italic",
  "input_font_charset",
]);

/** The font `SetInputFont` asked for: drawn instead of the options' until one of them is set. */
export interface ScriptInputFont {
  readonly name: ByteString;
  readonly points: number;
  readonly weight: number;
  readonly italic: boolean;
}

/** `SetInputFont`, giving each font to `set` (the worker draws the input line in it). */
export function createInputFontRegistry(set: (font: ScriptInputFont) => void): {
  readonly owner: string;
  readonly functions: Registry;
} {
  return {
    owner: "ui",
    functions: {
      "world.SetInputFont": done((_c, a) => {
        // PointSize and Weight are shorts; a size of 0 is drawn at 10.
        const size = toShort(num(a[1]));
        set({
          name: str(a[0]),
          points: size === 0 ? 10 : size,
          weight: toShort(num(a[2])),
          italic: num(a[3]) !== 0,
        });
        return undefined;
      }),
    },
  };
}
