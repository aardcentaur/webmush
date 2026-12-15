// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// MUSHclient's info bar as the page draws it, without the DOM. The engine
// sends the bar's whole state (`infoBar` effect): shown or not, the bar's
// background, and the text in runs, each with its colour, face, size in
// points and style bits (1 bold, 2 italic, 4 underline, 8 strike-out).
//
// MUSHclient docks the bar at the bottom of its main window, below the
// world windows (output and command window) and above the status bar: one
// line of rich text, 21 pixels high at 96 dots an inch, the whole window
// wide. Inside it the rich-edit control is 20 pixels high whatever the
// font, at the bar's top, and the bar's window is one pixel taller. The page
// puts the bar under the input line, as wide as the page, with the same two
// heights: text taller than the control is cut off at its bottom edge, the
// line drawn from the top as a rich edit draws its first line, with no
// scroll bar and no wrapping, so the bar's height never changes.
//
// A run with no face is in the bar's own font, the dialog font of
// MUSHclient's resources (8-point MS Sans Serif); a face the browser lacks
// falls back to the page's list after it. Line breaks are not drawn: the
// bar is one line.

import type { Encoding } from "../protocol/envelope.ts";
import type { Effect } from "../protocol/session.ts";
import { cssFamily } from "./outputfont.ts";
import { decodeBytes, rgbToCss } from "./text.ts";

/** The bar's height in CSS pixels: MUSHclient's window at 96 dots an inch. */
export const INFO_BAR_HEIGHT = 21;

/** The text area's height inside it: MUSHclient's rich-edit control. */
export const INFO_BAR_TEXT_HEIGHT = 20;

/** The families after a script's face, for a browser that lacks it. */
export const INFO_BAR_FALLBACK = "Tahoma, system-ui, sans-serif";

/** The bar's own font: MUSHclient's dialog font, then the fallback. */
export const INFO_BAR_FAMILY = `"Microsoft Sans Serif", "MS Sans Serif", ${INFO_BAR_FALLBACK}`;

/** The bar's own size in points. */
export const INFO_BAR_POINTS = 8;

/** One run as CSS draws it. */
export interface InfoBarSpan {
  readonly text: string;
  readonly color: string;
  readonly fontFamily: string;
  readonly fontSize: string;
  readonly fontWeight: "bold" | "normal";
  readonly fontStyle: "italic" | "normal";
  /** `text-decoration-line`: "none", "underline", "line-through" or both. */
  readonly decoration: string;
}

/** What the page draws: nothing when hidden. */
export interface InfoBarView {
  readonly visible: boolean;
  readonly background: string;
  readonly spans: readonly InfoBarSpan[];
}

type InfoBarEffect = Extract<Effect, { effect: "infoBar" }>;

/** The bar as drawn, from the engine's last effect (null: the bar was never told of: hidden). */
export function infoBarView(e: InfoBarEffect | null, encoding: Encoding): InfoBarView {
  if (e === null) return { visible: false, background: rgbToCss(0xc0c0c0), spans: [] };
  const spans: InfoBarSpan[] = [];
  for (const r of e.runs) {
    const text = decodeBytes(r.text, encoding).replace(/[\r\n]/g, "");
    if (text === "") continue;
    // Face names are the system's own code page, whatever the world's text is.
    const face = decodeBytes(r.font, "windows-1252").trim();
    const lines = [r.style & 4 ? "underline" : "", r.style & 8 ? "line-through" : ""].filter(
      (d) => d !== "",
    );
    spans.push({
      text,
      color: rgbToCss(r.colour),
      fontFamily: face === "" ? INFO_BAR_FAMILY : `${cssFamily(face)}, ${INFO_BAR_FALLBACK}`,
      fontSize: `${r.size > 0 ? r.size : INFO_BAR_POINTS}pt`,
      fontWeight: r.style & 1 ? "bold" : "normal",
      fontStyle: r.style & 2 ? "italic" : "normal",
      decoration: lines.length === 0 ? "none" : lines.join(" "),
    });
  }
  return { visible: e.visible, background: rgbToCss(e.background), spans };
}

/** The text a copy of the whole bar gives. */
export function infoBarText(v: InfoBarView): string {
  return v.spans.map((s) => s.text).join("");
}

/**
 * The bar's size for the page state (`GetInfo` 257 and 258): its fixed
 * height, across the width it takes (or, hidden, would take).
 */
export function infoBarSize(width: number): { width: number; height: number } {
  return { width: Math.round(width), height: INFO_BAR_HEIGHT };
}
