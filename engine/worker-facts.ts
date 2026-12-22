// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// What the worker answers about MUSHclient's main window, its bars and its
// output view from the page's reports and the engine's own record (the
// `GetInfo` selectors in `FACT_INFO_SELECTORS`, methods_info.cpp), and the
// plugin callbacks those reports set off: the focus, the command window's
// text and caret, the output's selection and the output's size, each once
// per change.

import type { PageState } from "../protocol/startup.ts";
import type { OutputPoint } from "../protocol/session.ts";
import type { CoreForPage, OutputBufferView, PageEvent } from "./api/core.ts";
import type { ByteString } from "./api/model.ts";
import type { LuaValue } from "./api/vm.ts";
import { bytes } from "./script/bytes.ts";
import { physicalPoint } from "./script/functions/page-view.ts";
import { Titles } from "./script/functions/titles.ts";
import { WindowPlaces } from "./script/functions/windows.ts";

/**
 * The `GetInfo` selectors answered here:
 *
 * - 71 and 243, the fixed-pitch font's name and size in points
 *   (`App.m_strFixedPitchFont`, `m_iFixedPitchFontSize`): the page's own;
 * - 76, the first font file `AddFont` added (`m_strSpecialFontName`);
 * - 86, the word under the mouse at the last Ctrl+click on the output's
 *   text (`m_strWordUnderMenu`);
 * - 88 and 89, the titles `SetTitle` and `SetMainTitle` last set;
 * - 125, full-screen mode: the page filling the screen;
 * - 238, the world window's display flags (`WINDOWPLACEMENT.showCmd`):
 *   maximised, as the world fills the page;
 * - 249 and 250, the main window's client height and width: the browser
 *   window's;
 * - 251 to 256, the main, game and activity toolbars' heights and widths;
 * - 259 and 260, the status bar's height and width: the page's bar with the
 *   status line;
 * - 261 and 262, the world window's height and width with its frame: the
 *   world window has none here, so as 263 and 264;
 * - 271, the background colour `SetBackgroundColour` set; -1 (`NO_COLOUR`)
 *   until it is set;
 * - 283 and 284, the mouse's last position over the output view;
 * - 294, the keys and mouse buttons held, as Windows' key state bits;
 * - 295, how many times the output was drawn.
 */
export const FACT_INFO_SELECTORS: readonly number[] = [
  71, 76, 86, 88, 89, 125, 238, 243, 249, 250, 251, 252, 253, 254, 255, 256, 259, 260, 261, 262,
  271, 283, 284, 294, 295,
];

/** `SW_SHOWMAXIMIZED`. */
const SHOW_MAXIMIZED = 3;
/** `NO_COLOUR` (0xFFFFFFFF) as the signed long a script is given. */
const NO_COLOUR = -1;

/** What a world's facts read from the engine. */
export interface FactsHost {
  /** The world's core, once it exists. */
  core(): (CoreForPage & { readonly buffer: OutputBufferView }) | null;
  /** The world's miniwindows, once they exist. */
  miniwin(): {
    readonly mouse: {
      readonly lastPosition: { readonly x: number; readonly y: number; readonly moves: number };
    };
    readonly engine: { firstAddedFont(): string };
  } | null;
}

/** A world's record of the facts and the changes plugins hear of. */
export class WorldFacts {
  readonly titles = new Titles();
  /** `m_strWordUnderMenu`. */
  menuWord: ByteString = "";
  /** `m_iOutputWindowRedrawCount`. */
  redraws = 0;
  /** `SetBackgroundColour`'s colour. */
  backgroundColour = NO_COLOUR;
  /** Where `MoveMainWindow` and `MoveWorldWindow` put the windows. */
  readonly places = new WindowPlaces();
  readonly #host: FactsHost;
  /** The page's last mouse position, and how many miniwindow moves had been handled then. */
  #pageMouse: { x: number; y: number; moves: number } | null = null;
  /** The command window's text as last reported (empty while echo is off). */
  #command: ByteString = "";
  /** The output's selection as last reported. */
  #selection = "null";

  constructor(host: FactsHost) {
    this.#host = host;
  }

  #event(event: PageEvent): void {
    const core = this.#host.core();
    if (core === null) return;
    core.submit({ kind: "page", run: () => core.pageEvent(event) });
  }

  /**
   * A page state arrived (`before`, the one before it): the focus, the
   * mouse and a Ctrl+click are taken in. The output's size is `resized`.
   */
  page(before: PageState | null, page: PageState): void {
    if (before !== null && before.focused !== page.focused) {
      this.#event(page.focused ? "getFocus" : "loseFocus");
    }
    const m = page.mouse;
    if (m !== undefined && (before?.mouse?.x !== m.x || before?.mouse?.y !== m.y)) {
      // Taken in its turn among the pointer events, which move the mouse too.
      const core = this.#host.core();
      core?.submit({
        kind: "page",
        run: () => {
          const moves = this.#host.miniwin()?.mouse.lastPosition.moves ?? 0;
          this.#pageMouse = { x: m.x, y: m.y, moves };
        },
      });
    }
    const p = page.menuPoint;
    if (
      p !== undefined &&
      (before?.menuPoint?.line !== p.line || before?.menuPoint?.offset !== p.offset)
    ) {
      const buffer = this.#host.core()?.buffer;
      if (buffer !== undefined) this.menuWord = wordAt(buffer, p);
    }
  }

  /**
   * After the size the output area's change of size started: if the output
   * area's pixels changed, `OnPluginWorldOutputResized`, as `CMUSHView::OnSize`
   * sends it.
   */
  resized(before: PageState | null, page: PageState): void {
    if (before === null) return;
    if (before.output.width === page.output.width && before.output.height === page.output.height) {
      return;
    }
    this.#event("outputResized");
  }

  /** The command window's text as the engine keeps it (empty while echo is off). */
  commandLine(text: ByteString): void {
    if (text === this.#command) return;
    this.#command = text;
    this.#event("commandChanged");
  }

  /** A key moved the command window's caret or changed its selection. */
  commandSelectionChanged(): void {
    this.#event("commandSelectionChanged");
  }

  /** The output's selection as the page reported it. */
  selection(selection: { start: OutputPoint; end: OutputPoint } | null): void {
    const key = JSON.stringify(selection);
    if (key === this.#selection) return;
    this.#selection = key;
    this.#event("selectionChanged");
  }

  /** The output was drawn (as `CMUSHView::OnDraw` counts its calls). */
  drawn(): void {
    this.redraws++;
  }

  /** `GetInfo` 283 and 284: the latest of the page's report and a pointer event's. */
  mouse(): { readonly x: number; readonly y: number } {
    const handled = this.#host.miniwin()?.mouse.lastPosition;
    const page = this.#pageMouse;
    if (page !== null && (handled === undefined || page.moves >= handled.moves)) return page;
    return handled ?? { x: 0, y: 0 };
  }

  /** `GetInfo (76)`. */
  specialFont(): ByteString {
    return this.#host.miniwin()?.engine.firstAddedFont() ?? "";
  }
}

/** `isspace` in the C locale. */
const isSpace = (c: number): boolean => c === 0x20 || (c >= 0x09 && c <= 0x0d);
/** MUSHclient's default word delimiters for a double click (`WordDelimitersDblClick`). */
const DELIMITERS = new Set([...".,()[]\"'"].map((c) => c.charCodeAt(0)));

/**
 * The word at a place in the output (`CMUSHView::AliasMenu`): in the
 * physical line, back from the column while the character is neither a
 * space nor one of the delimiters, and forward the same way; "" when there
 * is none, or the line has left the buffer.
 */
export function wordAt(buffer: OutputBufferView, point: OutputPoint): ByteString {
  const at = physicalPoint(buffer, point);
  if (at === null) return "";
  const text = buffer.line(at.line + 1)?.text ?? "";
  const col = Math.max(0, Math.min(at.column, text.length));
  // Past the end is the string's terminator, which `strchr` finds in the delimiters.
  const stops = (i: number): boolean =>
    i >= text.length || isSpace(text.charCodeAt(i)) || DELIMITERS.has(text.charCodeAt(i));
  let start = col;
  while (start >= 0 && !stops(start)) start--;
  start++;
  let end = col;
  while (end < text.length && !stops(end)) end++;
  return end > start ? text.slice(start, end) : "";
}

/** What `factInfo` reads. */
export interface FactInfoFacts {
  readonly page: PageState | null;
  readonly facts: WorldFacts;
}

/** A selector of `FACT_INFO_SELECTORS`; null (nil) when the page has not reported the fact. */
export function factInfo(n: number, f: FactInfoFacts): LuaValue {
  const page = f.page;
  const bars = page?.bars;
  const size = (s: { readonly width: number; readonly height: number } | undefined, h: boolean) =>
    s === undefined ? null : Math.round(h ? s.height : s.width);
  switch (n) {
    case 71:
      return page?.fixedFont === undefined ? null : bytes(page.fixedFont.name);
    case 243:
      return page?.fixedFont === undefined ? null : page.fixedFont.points;
    case 76:
      return bytes(f.facts.specialFont());
    case 86:
      return bytes(f.facts.menuWord);
    case 88:
      return bytes(f.facts.titles.title);
    case 89:
      return bytes(f.facts.titles.mainTitle);
    case 125:
      return page?.fullScreen ?? null;
    case 238:
      return SHOW_MAXIMIZED;
    case 249:
      return size(page?.window, true);
    case 250:
      return size(page?.window, false);
    case 251:
      return size(bars?.main, true);
    case 252:
      return size(bars?.main, false);
    case 253:
      return size(bars?.game, true);
    case 254:
      return size(bars?.game, false);
    case 255:
      return size(bars?.activity, true);
    case 256:
      return size(bars?.activity, false);
    case 259:
      return size(bars?.status, true);
    case 260:
      return size(bars?.status, false);
    case 261:
      return size(page?.frame, true);
    case 262:
      return size(page?.frame, false);
    case 271:
      return f.facts.backgroundColour;
    case 283:
      return f.facts.mouse().x;
    case 284:
      return f.facts.mouse().y;
    case 294:
      return page?.keys ?? null;
    case 295:
      return f.facts.redraws;
  }
  return null;
}
