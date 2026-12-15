// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Six command-window functions that exist only in the build of MUSHclient
// the Aardwolf package ships: `GetCommandCursorPosition`,
// `GetCommandCursorLine`, `GetCommandLineStarts`, `SetCommandWindowWidth`,
// `GetCommandWindowDesiredHeight` and `SetCommandWindowAutoResizeSuppressed`.
// A layout plugin draws its own input bar over the output with them, from
// the hidden command window's text, caret and wrap points.
//
// That build's source is not available: what each takes and gives is
// inferred from how plugins call it, not read from the build. Positions are
// bytes of the line counted from 1, as plugins compare them with the line's
// length in bytes and cut it with `string.sub`; lines are counted from 1.
//
// The command window is the page's input line, which reports how a
// multi-line edit control would wrap its text at the width in force
// (`PageMirror.commandWrap`). Until it has (or after a script changed the
// line, until it reports again) the line is taken as one unwrapped line with
// the caret at the selection's end. While the MUD has echo off the page
// reports the empty line, so nothing here tells a password or its length.
//
// The desired height is what MUSHclient's own auto-resize would size the
// command window to (`CSendView::AdjustCommandWindowSize`): the input font's
// height times the wrapped lines, kept between the world's
// `auto_resize_minimum_lines` and `auto_resize_maximum_lines`, plus 4; with
// more lines than the maximum and a window already taller than the maximum,
// the height asked about stands. With `auto_resize_command_window` off it is
// the height asked about.

import type { Effect } from "../../../protocol/session.ts";
import { ctx, done, E, type Registry } from "./common.ts";
import type { PageMirror } from "./page-view.ts";

/** What these functions need from the worker. */
export interface CommandWrapDeps {
  readonly mirror: PageMirror;
  /** Sends an effect to the page. */
  post(effect: Effect): void;
  /** The input line's font height in whole pixels (`GetInfo (214)`); null before the page says. */
  inputFontHeight(): number | null;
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

/** UTF-8 bytes of the first `chars` characters of a line held one byte per character. */
function caretBytes(line: string, chars: number, utf8: boolean): number {
  if (!utf8) return Math.min(chars, line.length);
  const shown = new TextDecoder("utf-8").decode(Uint8Array.from(line, (c) => c.charCodeAt(0)));
  return new TextEncoder().encode(shown.slice(0, chars)).length;
}

/** The line's wrap as reported, or the line unwrapped with the caret at the selection's end. */
function wrapOf(
  m: PageMirror,
  utf8: boolean,
): {
  readonly starts: readonly number[];
  readonly caret: number;
  readonly caretLine: number;
} {
  if (m.commandWrap !== null) return m.commandWrap;
  return {
    starts: [0],
    caret: caretBytes(m.commandText, m.commandSelection.end, utf8),
    caretLine: 0,
  };
}

/** A number argument as plugins pass it (a number, or a string holding one). */
function numberOf(a: unknown): number | null {
  if (typeof a === "number") return Number.isFinite(a) ? a : null;
  if (typeof a === "string") {
    const n = Number(a.trim());
    return a.trim() !== "" && Number.isFinite(n) ? n : null;
  }
  if (a instanceof Uint8Array) return numberOf(String.fromCharCode(...a));
  return null;
}

/** The six functions, made for one session. */
export function createCommandWrapRegistry(deps: CommandWrapDeps): {
  readonly owner: string;
  readonly functions: Registry;
} {
  const m = deps.mirror;
  return {
    owner: "ui",
    functions: {
      "world.GetCommandCursorPosition": done((c) => {
        const utf8 = ctx(c).s.core.model.options.getNumber("utf_8") === 1;
        return wrapOf(m, utf8).caret + 1;
      }),
      "world.GetCommandCursorLine": done((c) => {
        const utf8 = ctx(c).s.core.model.options.getNumber("utf_8") === 1;
        return wrapOf(m, utf8).caretLine + 1;
      }),
      "world.GetCommandLineStarts": done((c) => {
        const utf8 = ctx(c).s.core.model.options.getNumber("utf_8") === 1;
        return { kind: "table", array: wrapOf(m, utf8).starts.map((n) => n + 1), keyed: [] };
      }),
      // Whole pixels from 1 set the width the line wraps at; 0 puts its own back.
      "world.SetCommandWindowWidth": done((_c, a) => {
        const width = numberOf(a[0]);
        if (width === null || width < 0) return E.BadParameter;
        deps.post({ effect: "commandWindow", action: { op: "width", width: Math.floor(width) } });
        return E.OK;
      }),
      "world.GetCommandWindowDesiredHeight": done((c, a) => {
        const asked = numberOf(a[0]) ?? 0;
        const o = ctx(c).s.core.model.options;
        if (o.getNumber("auto_resize_command_window") !== 1) return asked;
        const font = deps.inputFontHeight();
        if (font === null || font <= 0) return asked;
        const utf8 = o.getNumber("utf_8") === 1;
        const least = o.getNumber("auto_resize_minimum_lines") ?? 1;
        const most = o.getNumber("auto_resize_maximum_lines") ?? 20;
        let lines = Math.max(wrapOf(m, utf8).starts.length, least);
        if (lines > most) {
          if (asked > font * most + 4) return asked;
          lines = most;
        }
        return font * lines + 4;
      }),
      "world.SetCommandWindowAutoResizeSuppressed": done((_c, a) => {
        m.autoResizeSuppressed = a[0] === true || (typeof a[0] === "number" && a[0] !== 0);
        return E.OK;
      }),
    },
  };
}
