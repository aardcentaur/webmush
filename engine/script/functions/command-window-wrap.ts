// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.
// Portions ported from Fiendish's MUSHclient.

// Six command-window functions of Fiendish's MUSHclient
// (methods_commands.cpp, sendvw.cpp): `GetCommandCursorPosition`,
// `GetCommandCursorLine`, `GetCommandLineStarts`, `SetCommandWindowWidth`,
// `GetCommandWindowDesiredHeight` and `SetCommandWindowAutoResizeSuppressed`.
// A layout plugin draws its own input bar over the output with them, from
// the hidden command window's text, caret and wrap points.
//
// Positions are bytes of `GetCommand ()` counted from 1, and lines are
// counted from 1. The caret is the selection's active end.
//
// The engine wraps the command itself, as a multi-line edit control wraps
// it. A line breaks after the last space or tab that lets the text before it
// fit the width. Spaces and tabs at the end of a line hang past the edge. A
// word wider than the whole width breaks between characters, and every line
// has at least one character. Text is measured as `WindowTextWidth`
// measures it in the font `WindowFont` makes from the world's input-font
// options, as the Aardwolf layout plugin makes the font it draws its bar
// in. So the bar's lines fit the bar, on every machine. While the MUD has
// echo off the engine holds the command as empty, so its wrap is one line.
//
// The width a script sets is capped as `CSendView::UpdateWrap` caps it while
// the world wraps input (`commandWidthInForce`). With no width set the
// command wraps at the input line's own text width, as the page reports it.
// Plugins hear of a key that moved the caret or the selection while a width
// is set (`OnPluginCommandSelectionChanged`, worker-engine.ts).

import type { ByteString } from "../../api/model.ts";
import { utf8Units } from "../../miniwin/fonts.ts";
import type { Miniwindows } from "../../miniwin/engine.ts";
import { bool, ctx, done, E, num, type Registry, toLong } from "./common.ts";
import { caretOf, type PageMirror } from "./page-view.ts";

/** What these functions need from the worker. */
export interface CommandWrapDeps {
  readonly mirror: PageMirror;
  /**
   * The input line's font in whole pixels, its height and average character
   * width (`GetInfo` 214 and 215). Null before the page says.
   */
  inputFont(): { readonly lineHeight: number; readonly charWidth: number } | null;
  /** The input line's own text width in whole pixels. Null before the page says. */
  boxWidth(): number | null;
  /** The miniwindow engine that measures the command. */
  readonly miniwin: Miniwindows;
}

/** The functions of `createCommandWrapRegistry`, by the name a script sees. */
export const COMMAND_WRAP_FUNCTIONS: readonly string[] = [
  "GetCommandCursorPosition",
  "GetCommandCursorLine",
  "GetCommandLineStarts",
  "SetCommandWindowWidth",
  "GetCommandWindowDesiredHeight",
  "SetCommandWindowAutoResizeSuppressed",
];

/** The most columns MUSHclient wraps at (`MAX_LINE_WIDTH`). */
const MAX_LINE_WIDTH = 500;

/** The world options the wrap depends on. */
export interface WrapOptions {
  getNumber(name: string): number | null;
  getAlpha(name: string): ByteString | null;
}

/**
 * The width the input line wraps at, which is the one `SetCommandWindowWidth` set.
 * While the world wraps input (`wrap_input`) it is no more than the wrap
 * column plus one, kept between 20 and `MAX_LINE_WIDTH`, times the input
 * font's average character width.
 */
export function commandWidthInForce(
  asked: number,
  options: Pick<WrapOptions, "getNumber">,
  charWidth: number | null,
): number {
  if (asked <= 0 || charWidth === null || options.getNumber("wrap_input") !== 1) return asked;
  const column = (options.getNumber("wrap_column") ?? 0) + 1;
  return Math.min(asked, Math.max(20, Math.min(MAX_LINE_WIDTH, column)) * charWidth);
}

/** The input font as the Aardwolf layout plugin passes it to `WindowFont`. */
function inputFontArgs(options: WrapOptions) {
  return {
    name: options.getAlpha("input_font_name") ?? "",
    size: options.getNumber("input_font_height") ?? 10,
    bold: (options.getNumber("input_font_weight") ?? 400) >= 600,
    italic: options.getNumber("input_font_italic") === 1,
    charset: options.getNumber("input_font_charset") ?? 0,
  };
}

/**
 * A piece of the command's width in the input font. In a UTF-8 world a
 * piece that is valid UTF-8 is measured as UTF-8, and any other piece byte
 * by byte, as the plugin's text rectangle measures it.
 */
export function inputFontMeasure(
  miniwin: Miniwindows,
  options: WrapOptions,
): (piece: ByteString) => number {
  const f = inputFontArgs(options);
  const measure = miniwin.textMeasure(f.name, f.size, f.bold, f.italic, f.charset, 0);
  if (options.getNumber("utf_8") !== 1) return (piece) => measure(piece, false);
  return (piece) => {
    const width = measure(piece, true);
    return width < 0 ? measure(piece, false) : width;
  };
}

/** The bytes of a byte string. */
const bytesOf = (s: ByteString): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/**
 * Where each character of the command starts, in bytes, and the end. In a
 * UTF-8 world a valid sequence is one character, and any other byte is one.
 */
function characterStarts(text: ByteString, utf8: boolean): number[] {
  const at: number[] = [];
  for (let i = 0; i < text.length; ) {
    at.push(i);
    const c = text.charCodeAt(i);
    const n = !utf8 || c < 0xc0 ? 1 : c <= 0xdf ? 2 : c <= 0xef ? 3 : c <= 0xf7 ? 4 : 1;
    i += n > 1 && utf8Units(bytesOf(text.slice(i, i + n))) !== null ? n : 1;
  }
  at.push(text.length);
  return at;
}

/**
 * Where each wrapped line of `text` starts, in bytes from 0 (the first is
 * 0), at `width` pixels, with `measure` giving a piece's width. A width of 0
 * or less wraps nothing.
 */
export function wrapStarts(
  text: ByteString,
  width: number,
  measure: (piece: ByteString) => number,
  utf8: boolean,
): number[] {
  const starts = [0];
  if (width <= 0 || text === "") return starts;
  const at = characterStarts(text, utf8);
  const count = at.length - 1;
  const byteAt = (k: number): number => at[k] as number;
  const isSpace = (k: number): boolean => {
    const c = text[byteAt(k)];
    return c === " " || c === "\t";
  };
  let start = 0;
  while (start < count) {
    // The most characters from `start` that fit, not counting spaces at the end.
    let end = start;
    while (end < count) {
      const next = end + 1;
      const piece = text.slice(byteAt(start), byteAt(next)).replace(/[ \t]+$/, "");
      if (piece !== "" && measure(piece) > width) break;
      end = next;
    }
    if (end >= count) break;
    // Break after the last space in the line, else between characters.
    let cut = -1;
    for (let k = end; k > start; k--) {
      if (isSpace(k - 1) && !isSpace(k)) {
        cut = k;
        break;
      }
    }
    const next = cut > start ? cut : Math.max(end, start + 1);
    if (next >= count) break;
    starts.push(byteAt(next));
    start = next;
  }
  return starts;
}

/** The six functions, made for one session. */
export function createCommandWrapRegistry(deps: CommandWrapDeps): {
  readonly owner: string;
  readonly functions: Registry;
} {
  const m = deps.mirror;
  let cached = { key: "", starts: [0] as readonly number[] };
  // Where each line of the command starts now, worked out once for each
  // text, width and font.
  const startsNow = (options: WrapOptions): readonly number[] => {
    const charWidth = deps.inputFont()?.charWidth ?? null;
    const width =
      m.commandWidth > 0
        ? commandWidthInForce(m.commandWidth, options, charWidth)
        : (deps.boxWidth() ?? 0);
    const text = m.commandText;
    if (width <= 0 || text === "") return [0];
    const utf8 = options.getNumber("utf_8") === 1;
    const key = JSON.stringify([
      text,
      width,
      utf8,
      inputFontArgs(options),
      deps.miniwin.fontFamilies().length,
    ]);
    if (key !== cached.key) {
      const measure = inputFontMeasure(deps.miniwin, options);
      cached = { key, starts: wrapStarts(text, width, measure, utf8) };
    }
    return cached.starts;
  };
  return {
    owner: "ui",
    functions: {
      // The caret from 1. With text selected it is known only while the
      // input line has the keyboard, and 0 otherwise.
      "world.GetCommandCursorPosition": done(() => {
        const sel = m.commandSelection;
        if (sel.start === sel.end) return sel.start + 1;
        if (!m.commandFocused) return 0;
        return caretOf(sel) + 1;
      }),
      // The line the caret is on, from 1. It is 0 while the input line lacks the keyboard.
      "world.GetCommandCursorLine": done((c) => {
        if (!m.commandFocused) return 0;
        const starts = startsNow(ctx(c).s.core.model.options);
        const caret = caretOf(m.commandSelection);
        let line = 0;
        for (let i = 0; i < starts.length; i++) if ((starts[i] as number) <= caret) line = i;
        return line + 1;
      }),
      "world.GetCommandLineStarts": done((c) => ({
        kind: "table",
        array: startsNow(ctx(c).s.core.model.options).map((n) => n + 1),
        keyed: [],
      })),
      // Whole pixels up to 65535 set the width the line wraps at. 0 puts its own back.
      "world.SetCommandWindowWidth": done((_c, a) => {
        const width = toLong(num(a[0]));
        if (width < 0 || width > 65535) return E.BadParameter;
        m.commandWidth = width;
        return E.OK;
      }),
      // As `CSendView::GetCommandWindowDesiredHeight`, the input font's height
      // times the lines, kept between the world's least and most lines, plus
      // 4. With more lines than the most and a window already taller than
      // that, the height asked about stands, as it does with
      // `auto_resize_command_window` off.
      "world.GetCommandWindowDesiredHeight": done((c, a) => {
        const asked = toLong(num(a[0]));
        if (asked < 0) return 0;
        const o = ctx(c).s.core.model.options;
        if (o.getNumber("auto_resize_command_window") !== 1) return asked;
        const font = deps.inputFont()?.lineHeight ?? null;
        if (font === null) return asked;
        const least = o.getNumber("auto_resize_minimum_lines") ?? 1;
        const most = o.getNumber("auto_resize_maximum_lines") ?? 20;
        let lines = startsNow(o).length;
        if (lines < least) lines = least;
        if (lines > most) {
          if (asked > font * most + 4) return asked;
          lines = most;
        }
        return font * lines + 4;
      }),
      "world.SetCommandWindowAutoResizeSuppressed": done((_c, a) => {
        m.autoResizeSuppressed = bool(a[0]);
        return E.OK;
      }),
    },
  };
}
