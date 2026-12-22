// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// What the worker answers from the page's facts: the `GetInfo` selectors
// about MUSHclient's windows (methods_info.cpp), the facts the script host
// reads for the output window and the screen, the output images as the page
// is sent them, and the store's font folders.

import type { Effect } from "../protocol/session.ts";
import type { PageState } from "../protocol/startup.ts";
import type { MiniwinFontStore, MiniwinLocalFonts } from "./api/miniwin.ts";
import type { Storage } from "./api/storage.ts";
import type { LuaValue } from "./api/vm.ts";
import { bytes } from "./script/bytes.ts";
import type { PageFacts } from "./script/session.ts";
import type { PageMirror } from "./script/functions/page-view.ts";
import type { OutputImageLayer, OutputImages } from "./script/functions/output-images.ts";
import { fontFolderStore, localFontPaths } from "./miniwin/fonts-runtime.ts";
import { FACT_INFO_SELECTORS } from "./worker-facts.ts";
import { resolveTextRectangle, type TextRectangleSettings } from "./miniwin/placement.ts";

/**
 * The folder whose font files the miniwindow engine loads when a world
 * opens: Windows' own font folder, where fonts shipped with WebMUSH and fonts
 * the player installs are kept, as a plugin written for Windows expects.
 */
export const FONT_FOLDER = "C:\\Windows\\Fonts\\";

/** The store's font folder as the miniwindow engine reads it. */
export function storeFonts(storage: Storage): MiniwinFontStore {
  return fontFolderStore(
    FONT_FOLDER,
    () => {
      const found = storage.readdir(`${FONT_FOLDER}*`);
      return Array.isArray(found) ? found.filter((e) => !e.folder).map((e) => e.name) : [];
    },
    (path) => {
      const f = storage.readFile(path);
      return f instanceof Uint8Array ? f : null;
    },
  );
}

/** The font files directly in the store's install folder, which a world loads when it opens. */
export function storeLocalFonts(storage: Storage): MiniwinLocalFonts {
  return {
    list: () => installFontPaths(storage),
    read: (path) => {
      const f = storage.readFile(path);
      return f instanceof Uint8Array ? f : null;
    },
  };
}

/** The full paths of the font files directly in the store's install folder, in name order. */
export function installFontPaths(storage: Storage): string[] {
  const folder = storage.installFolder;
  const found = storage.readdir(`${folder}*`);
  const names = Array.isArray(found) ? found.filter((e) => !e.folder).map((e) => e.name) : [];
  return localFontPaths(folder, names);
}

/** The page's facts as the script host reads them (`GetInfo` 280, 281, 296; the screen). */
export function pageFacts(page: PageState | null, view?: ViewFacts): PageFacts | null {
  if (page === null) return null;
  return {
    output: { width: page.output.width, height: page.output.height },
    devicePixelRatio: page.devicePixelRatio,
    screen: page.screen ?? null,
    scrollTop: view === undefined ? (page.scroll?.top ?? null) : scrollPosition(view),
    focused: page.focused,
  };
}

/**
 * What MUSHclient's output view works its scroll position out from
 * (mushview.cpp): the page, the text rectangle, the output buffer and the
 * world's `pixel_offset`, and a position a script set with `SetScroll` that
 * the page has not reported back yet.
 */
export interface ViewFacts {
  readonly page: PageState | null;
  readonly textRectangle: TextRectangleSettings;
  /** The lines in the output buffer, the one being received included (`GetInfo (224)`). */
  readonly lines: number;
  /** The length of the last of them. */
  readonly lastLineLength: number;
  readonly pixelOffset: number;
  /** `SetScroll`'s position, until the page reports where it scrolled to. */
  readonly scrollSet: number | null;
}

/**
 * `CMUSHclientDoc::GetLastLine`: the lines that take a row of the view, the
 * last one only when something has been received into it.
 */
export function lastLine(lines: number, lastLineLength: number): number {
  return lines === 0 ? 0 : lines - 1 + (lastLineLength > 0 ? 1 : 0);
}

/** `GetInfo (212)`: the output font's line height in whole pixels; null before the page reports. */
export function viewFontHeight(page: PageState | null): number | null {
  return page === null ? null : Math.round(page.font.lineHeight);
}

/** `GetOutputWindowHeight`: the text rectangle's height (`GetInfo (293)` less `GetInfo (291)`). */
export function viewHeight(page: PageState, textRectangle: TextRectangleSettings): number {
  const r = resolveTextRectangle(textRectangle, {
    width: Math.round(page.output.width),
    height: Math.round(page.output.height),
  });
  return r.bottom - r.top;
}

/**
 * The last scroll position, where `OnTestEnd` puts the view and where
 * `SetScroll` stops: the last line's bottom less the text rectangle's
 * height (negative when the lines do not fill it). Null before the page
 * reports its size.
 */
export function highestScroll(v: ViewFacts): number | null {
  const height = viewFontHeight(v.page);
  if (v.page === null || height === null) return null;
  return lastLine(v.lines, v.lastLineLength) * height - viewHeight(v.page, v.textRectangle);
}

/**
 * `GetInfo (296)`, the view's scroll position in MUSHclient's pixels (a row
 * of the font's height per buffer line). The page's own pixels are its
 * lines as the browser lays them out, which need not add up to whole buffer
 * lines (a line wrapped at another column, a block of lines whose height is
 * still an estimate), so at the end of the output the answer is MUSHclient's
 * last position exactly, which plugins compare against what they work out
 * from `GetInfo` 224, 212, 291 and 293; elsewhere it is the page's position,
 * kept short of the end. Null while the page has not reported a scroll
 * position.
 */
export function scrollPosition(v: ViewFacts): number | null {
  if (v.scrollSet !== null) return v.scrollSet;
  const scroll = v.page?.scroll;
  if (scroll === undefined) return null;
  const highest = Math.max(0, highestScroll(v) ?? 0);
  if (scroll.atEnd === undefined) return Math.floor(scroll.top);
  if (scroll.atEnd) return highest;
  return Math.max(0, Math.min(Math.floor(scroll.top), highest - 1));
}

/**
 * `SetScroll (position)` as MUSHclient's does it: -1 is the last position,
 * anything else is kept between 0 and the last position. Null when the
 * position would not change (-2), or before the page reports its size.
 */
export function scrollTarget(v: ViewFacts, position: number): number | null {
  if (position === -2) return null;
  const highest = highestScroll(v);
  if (highest === null) return null;
  let y = position === -1 ? highest : position;
  if (y > highest) y = highest;
  if (y < 0) y = 0;
  return y;
}

/**
 * What `CMUSHView::OnDraw` passes `OnPluginDrawOutputWindow`: the first
 * line drawn (from 1) and the scroll position less the world's
 * `pixel_offset`. Null while the scroll position is not known.
 */
export function drawArguments(v: ViewFacts): readonly [number, number] | null {
  const y = scrollPosition(v);
  const height = viewFontHeight(v.page);
  if (y === null || height === null || height <= 0) return null;
  let first = Math.trunc((y - v.pixelOffset) / height);
  if (first < 0) first = 0;
  const last = lastLine(v.lines, v.lastLineLength);
  if (first > last) first = last - 20;
  return [first + 1, y - v.pixelOffset];
}

/**
 * The `GetInfo` selectors the worker answers from the page and the engine:
 *
 * - 53, the status line's text (`m_strStatusMessage`: "Ready" until
 *   `SetStatus` or a send to the status line changes it);
 * - 114, whether the output view is paused (scrolled up, or `Pause`);
 * - 120, whether the output's scroll bar is wanted (`SetScroll`);
 * - 212 and 213, the output font's line height and average character width
 *   in pixels, as the page measured them;
 * - 214 and 215, the same for the input line's font;
 * - 235, the number of command windows: one, the input line;
 * - 236 and 237, the input line's selection in bytes, its first byte from
 *   1 and its end (0 when nothing is selected);
 * - 239, what started the current script (the core's record);
 * - 240 and 241, the output font's average character width and height
 *   again, as 213 and 212 (MUSHclient answers both pairs from the same
 *   figures);
 * - 263 and 264, the world window's client height and width: the output
 *   area and the input line together;
 * - 290 to 293, the text rectangle as laid out in the output area
 *   (`CMUSHView::GetTextRectangle`): the whole area when none is set, a right
 *   or bottom of zero or less counted from that edge;
 * - and those of `FACT_INFO_SELECTORS`, which the worker answers from
 *   worker-facts.ts.
 */
export const PAGE_INFO_SELECTORS: readonly number[] = [
  53,
  113,
  114,
  120,
  212,
  213,
  214,
  215,
  235,
  236,
  237,
  239,
  240,
  241,
  263,
  264,
  290,
  291,
  292,
  293,
  ...FACT_INFO_SELECTORS,
];

/** What `pageInfo` reads. */
export interface PageInfoFacts {
  readonly page: PageState | null;
  readonly mirror: PageMirror;
  readonly actionSource: number;
  readonly textRectangle: TextRectangleSettings;
}

/** A `GetInfo` selector of `PAGE_INFO_SELECTORS`; null (nil) when the page has not reported the fact. */
export function pageInfo(n: number, f: PageInfoFacts): LuaValue {
  const page = f.page;
  const m = f.mirror;
  switch (n) {
    case 53:
      return bytes(m.statusText);
    case 113:
      // MUSHclient: this world's command or output view is the active view.
      // Here: the page has the keyboard focus; true until the page says.
      return page === null ? true : page.focused;
    case 114:
      return m.frozen;
    case 120:
      return m.scrollBarWanted;
    case 212:
    case 241:
      return page === null ? null : Math.round(page.font.lineHeight);
    case 213:
    case 240:
      return page === null ? null : Math.round(page.font.charWidth);
    case 214:
      return page?.inputFont === undefined ? null : Math.round(page.inputFont.lineHeight);
    case 215:
      return page?.inputFont === undefined ? null : Math.round(page.inputFont.charWidth);
    case 235:
      return 1;
    case 236:
      return m.commandSelection.start + 1;
    case 237: {
      const { start, end } = m.commandSelection;
      return end <= start ? 0 : end;
    }
    case 239:
      return f.actionSource;
    case 263:
      return page?.frame === undefined ? null : Math.round(page.frame.height);
    case 264:
      return page?.frame === undefined ? null : Math.round(page.frame.width);
    case 290:
    case 291:
    case 292:
    case 293: {
      if (page === null) return null;
      const r = resolveTextRectangle(f.textRectangle, {
        width: Math.round(page.output.width),
        height: Math.round(page.output.height),
      });
      return n === 290 ? r.left : n === 291 ? r.top : n === 292 ? r.right : r.bottom;
    }
  }
  return null;
}

/** One output image layer as the effect that tells the page. */
export function outputImageEffect(
  layer: "background" | "foreground",
  kept: OutputImageLayer,
): Effect {
  return {
    effect: "outputImage",
    layer,
    mode: kept.mode,
    image:
      kept.image === null ? null : { data: kept.image.data.slice(), format: kept.image.format },
  };
}

/** The layers that differ between two states of the output images. */
export function changedLayers(
  before: OutputImages | null,
  after: OutputImages,
): ("background" | "foreground")[] {
  const out: ("background" | "foreground")[] = [];
  for (const layer of ["background", "foreground"] as const) {
    const a = before?.[layer];
    const b = after[layer];
    if (a === undefined || a.image !== b.image || a.mode !== b.mode) out.push(layer);
  }
  return out;
}
