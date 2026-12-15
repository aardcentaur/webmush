// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's info bar (methods_infobar.cpp, and its Lua wrappers in
// lua_methods.cpp): `Info`, `InfoBackground`, `InfoClear`, `InfoColour`,
// `InfoFont` and `ShowInfoBar`, and `GetInfo` 257 and 258, its height and
// width.
//
// MUSHclient's info bar is one rich-edit control in a bar docked at the
// bottom of its main window, below the world windows. There is one for the
// whole program, not one per world: every world's scripts write into the same
// bar, and closing or switching worlds leaves it as it was. Its text is never
// saved. Here the bar likewise belongs to the engine as a whole and outlives
// the worlds opened and closed in it; the engine keeps its state and sends it
// whole to the page whenever it changes, at most once per turn of the event
// loop, so a script that writes a line of the bar in forty calls sends it once.
//
// What each call does to the control:
// - `Info` replaces the selection, which is always the caret at the end of
//   the text, so the text is appended in the format waiting at the caret.
// - `InfoColour` and `InfoFont` set that waiting format (an empty selection),
//   so they change only text written after them.
// - `InfoFont`: a non-empty name sets the face (at most 31 bytes, Windows'
//   face-name field), a size above 0 sets the size in points, and the style
//   bits always set bold (1), italic (2), underline (4) and strike-out (8),
//   each on or off.
// - `InfoColour` and `InfoBackground` take a colour as MUSHclient's
//   `SetColour` reads one (a name, or `#rrggbb`); a name it does not know
//   changes nothing and raises nothing. The background is the whole bar's.
//   An empty name passes MUSHclient's check but leaves its colour variable
//   unset, so what Windows then draws is undefined; here it changes nothing.
// - `InfoClear` puts the control's default format back (face, size, style
//   and colour) and deletes all the text. The background stays.
// - `ShowInfoBar` shows or hides the bar (true when no argument is given);
//   the text and formats stay.
// None of them returns anything. A rich-edit control holds at most 32,767
// characters unless told otherwise; text past that is dropped.

import type { ByteString } from "../../api/model.ts";
import type { LuaValue } from "../../api/vm.ts";
import type { Effect, InfoRun } from "../../../protocol/session.ts";
import type { PageState } from "../../../protocol/startup.ts";
import { parseColour } from "../xml/loader.ts";
import { bytes } from "../bytes.ts";
import { bool, done, num, type Registry, str, toShort } from "./common.ts";

/** The functions of `createInfoBarRegistry`, by the name a script sees. */
export const INFO_BAR_FUNCTIONS: readonly string[] = [
  "Info",
  "InfoBackground",
  "InfoClear",
  "InfoColour",
  "InfoFont",
  "ShowInfoBar",
];

/** `GetInfo` 257 (the bar's height) and 258 (its width), in pixels. */
export const INFO_BAR_SELECTORS: readonly number[] = [257, 258];

/** The bar's grey when MUSHclient starts: RGB (192, 192, 192). */
export const INFO_BAR_BACKGROUND = 0xc0c0c0;

/** The most characters the control holds (a rich-edit control's default limit). */
export const INFO_BAR_TEXT_LIMIT = 32767;

/** The longest face name Windows keeps (`LF_FACESIZE` less its terminating zero). */
const FACE_LIMIT = 31;

/** Style bits: bold, italic, underline, strike-out. */
const STYLE_BITS = 0x0f;

/** The format text is written in: colour (0x00BBGGRR), face, points, style bits. */
export interface InfoFormat {
  readonly colour: number;
  /** The face; "" for the control's own font. */
  readonly font: ByteString;
  /** Points; 0 for the control's own size. */
  readonly size: number;
  readonly style: number;
}

/**
 * The control's default format: its own font and size (from MUSHclient's
 * dialog resource, which the page stands in for) and the window text colour,
 * black.
 */
export const DEFAULT_INFO_FORMAT: InfoFormat = { colour: 0x000000, font: "", size: 0, style: 0 };

/** One piece of the bar's text in one format. */
export interface InfoBarRun extends InfoFormat {
  readonly text: ByteString;
}

function sameFormat(a: InfoFormat, b: InfoFormat): boolean {
  return a.colour === b.colour && a.font === b.font && a.size === b.size && a.style === b.style;
}

/** The info bar's state: hidden, grey and empty when the engine starts. */
export class InfoBar {
  visible = false;
  background = INFO_BAR_BACKGROUND;
  /** The text in runs of one format each, neighbours never in the same format. */
  runs: InfoBarRun[] = [];
  /** The format waiting at the caret for the next text. */
  format: InfoFormat = DEFAULT_INFO_FORMAT;

  /** The characters held. */
  get length(): number {
    let n = 0;
    for (const r of this.runs) n += r.text.length;
    return n;
  }

  /** `Info`: the text appended in the waiting format, up to the control's limit. */
  append(text: ByteString): boolean {
    const room = INFO_BAR_TEXT_LIMIT - this.length;
    const t = text.length > room ? text.slice(0, Math.max(0, room)) : text;
    if (t === "") return false;
    const last = this.runs[this.runs.length - 1];
    if (last !== undefined && sameFormat(last, this.format)) {
      this.runs[this.runs.length - 1] = { ...last, text: last.text + t };
    } else this.runs.push({ ...this.format, text: t });
    return true;
  }

  /** `InfoClear`: the default format back and no text. */
  clear(): void {
    this.runs = [];
    this.format = DEFAULT_INFO_FORMAT;
  }

  /** `InfoFont (FontName, Size, Style)`, with `Size` and `Style` already C shorts. */
  setFont(name: ByteString, size: number, style: number): void {
    this.format = {
      ...this.format,
      font: name.length > 0 ? name.slice(0, FACE_LIMIT) : this.format.font,
      size: size > 0 ? size : this.format.size,
      style: style & STYLE_BITS,
    };
  }

  /** `InfoColour`: the colour for text written next. */
  setColour(colour: number): void {
    this.format = { ...this.format, colour };
  }

  /** The state as the effect that tells the page. */
  effect(): Effect {
    const runs: InfoRun[] = this.runs.map((r) => ({
      text: bytes(r.text),
      colour: r.colour,
      font: bytes(r.font),
      size: r.size,
      style: r.style,
    }));
    return { effect: "infoBar", visible: this.visible, background: this.background, runs };
  }
}

/** What the info bar's functions need from the worker. */
export interface InfoBarDeps {
  readonly bar: InfoBar;
  /** Sends an effect to the page. */
  post(effect: Effect): void;
  /** Runs `run` after the current turn of the event loop. */
  later(run: () => void): void;
}

/** The info bar's functions, made for one world on the engine's one bar. */
export function createInfoBarRegistry(deps: InfoBarDeps): {
  readonly owner: string;
  readonly functions: Registry;
} {
  const bar = deps.bar;
  let queued = false;
  // The page is told once per turn of the event loop, with the state as it is then.
  const changed = (): void => {
    if (queued) return;
    queued = true;
    deps.later(() => {
      queued = false;
      deps.post(bar.effect());
    });
  };
  return {
    owner: "ui",
    functions: {
      "world.Info": done((_c, a) => {
        if (bar.append(str(a[0]))) changed();
        return undefined;
      }),
      "world.InfoBackground": done((_c, a) => {
        const colour = parseColour(str(a[0]));
        if (colour !== undefined && colour !== bar.background) {
          bar.background = colour;
          changed();
        }
        return undefined;
      }),
      "world.InfoClear": done(() => {
        const had = bar.runs.length > 0;
        bar.clear();
        if (had) changed();
        return undefined;
      }),
      "world.InfoColour": done((_c, a) => {
        const colour = parseColour(str(a[0]));
        if (colour !== undefined) bar.setColour(colour);
        return undefined;
      }),
      "world.InfoFont": done((_c, a) => {
        bar.setFont(str(a[0]), toShort(num(a[1])), toShort(num(a[2])));
        return undefined;
      }),
      "world.ShowInfoBar": done((_c, a) => {
        const visible = bool(a[0]);
        if (visible !== bar.visible) {
          bar.visible = visible;
          changed();
        }
        return undefined;
      }),
    },
  };
}

/**
 * `GetInfo` 257 and 258: the bar's height and width in pixels as the page
 * last reported them (also while it is hidden, as Windows keeps a hidden
 * bar's size); nil before the page has reported them.
 */
export function infoBarInfo(n: number, page: PageState | null): LuaValue {
  const size = page?.infoBar;
  if (size === undefined) return null;
  return n === 257 ? Math.round(size.height) : Math.round(size.width);
}
