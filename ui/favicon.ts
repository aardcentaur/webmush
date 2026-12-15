// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The tab's icon and the count of new lines drawn on it, as rules without
// the DOM. The count is the open world's unseen lines as the engine tells
// them (`GetInfo (202)`): lines added while the page was hidden or lacked
// the focus, cleared when it has the focus again, or a script's
// `SetUnseenLines`. It shows as a red disc with the count in white over
// the icon, "99+" above 99, and not at all for none (or a count a script
// set below one). A setting of the page's own, under "This browser", turns
// it off (on unless kept as off). The icon is drawn again only when the
// text it shows changes.
//
// The icon is whatever the page's icon link names: WebMUSH's own SVG, or an
// edition's icon (an .ico, say), whose pixels are kept sharp when drawn
// larger (drawsSharp).
//
// The same count, under the same setting, leads the tab's title in
// parentheses, "(12) Amethyst – WebMUSH", as many web pages show theirs, so
// that it can be read where the icon is too small or not shown (a list of
// tabs, a window's title, a screen reader); "999+" above 999, nothing for
// none.

import type { ChoiceStore } from "./pagesettings.ts";
import { ShownFlag } from "./pagesettings.ts";

/** Where the page keeps whether the count is shown on the tab's icon. */
export const UNSEEN_BADGE_KEY = "webmush.showUnseenOnIcon";

export const UNSEEN_BADGE_LABEL = "Enable unread message badge";

export const UNSEEN_BADGE_NOTE = "Shows a red badge on the icon when there is new output.";

/** The badge's text for a count: none for less than one, "99+" above 99. */
export function badgeText(count: number): string {
  if (!(count >= 1)) return "";
  return count > 99 ? "99+" : String(Math.floor(count));
}

/**
 * What leads the tab's title for a count: "(N) " with the count in whole
 * lines, "(999+) " above 999, and nothing for less than one (a script may
 * set any number) or while the setting is off.
 */
export function titleCount(count: number, on: boolean): string {
  if (!on || !(count >= 1)) return "";
  return count > 999 ? "(999+) " : `(${Math.floor(count)}) `;
}

/** Where the badge goes on a square icon `side` pixels wide: a disc, or a pill for "99+". */
export interface BadgeShape {
  /** The left and top of the badge's box, its width and height, in pixels. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** The corners' radius: half the height, so one digit is a disc. */
  readonly radius: number;
  /** The text's size in pixels, and its centre. */
  readonly fontPx: number;
  readonly textX: number;
  readonly textY: number;
}

/**
 * The badge's shape for `text` on an icon `side` pixels square: in the bottom
 * right corner, two thirds of the icon high, so that at 16 pixels a digit
 * is about eight pixels tall; wider for two digits and wider again for
 * "99+", which spans the icon.
 */
export function badgeShape(text: string, side: number): BadgeShape {
  const height = Math.round(side * 0.66);
  const width =
    text.length <= 1 ? height : text.length === 2 ? Math.min(side, Math.round(side * 0.86)) : side;
  const fontPx = Math.round(height * (text.length >= 3 ? 0.62 : 0.8));
  const x = side - width;
  const y = side - height;
  return {
    x,
    y,
    width,
    height,
    radius: height / 2,
    fontPx,
    textX: x + width / 2,
    textY: y + height / 2,
  };
}

/** The icon's square in device pixels for a device pixel ratio: 32 CSS pixels' worth. */
export function iconSide(devicePixelRatio: number): number {
  const ratio = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return Math.max(16, Math.round(32 * ratio));
}

/**
 * Whether the icon's picture is drawn onto the canvas without smoothing: a
 * picture made of pixels (anything but SVG, by the link's type or else its
 * address) that is smaller than the canvas, such as a 16-pixel .ico on a
 * canvas of 32 CSS pixels, so that each of its pixels is scaled up as a
 * block and stays sharp rather than blurred. An SVG is drawn at the
 * canvas's size and needs nothing.
 */
export function drawsSharp(
  type: string,
  href: string,
  naturalWidth: number,
  side: number,
): boolean {
  const vector =
    type.trim().toLowerCase() === "image/svg+xml" ||
    (type.trim() === "" && /\.svg(?:[?#]|$)/i.test(href));
  return !vector && naturalWidth > 0 && naturalWidth < side;
}

/**
 * What the tab's icon shows: the badge's text ("" for the plain icon), from
 * the count and the setting. Each change answers the new text, or null
 * when what is shown stays the same, so the icon is drawn only when needed.
 */
export class UnseenBadge {
  readonly #setting: ShownFlag;
  #count = 0;
  #shown = "";

  constructor(store: ChoiceStore | null) {
    this.#setting = new ShownFlag(store);
  }

  /** Whether the count is shown (the player's setting). */
  get on(): boolean {
    return this.#setting.on;
  }

  /** The badge's text now; "" for the plain icon. */
  get shown(): string {
    return this.#shown;
  }

  /** What leads the tab's title now (`titleCount`), by the same count and setting. */
  get titleLead(): string {
    return titleCount(this.#count, this.#setting.on);
  }

  /** The player changed the setting (kept); the new text, or null when unchanged. */
  setOn(on: boolean): string | null {
    this.#setting.set(on);
    return this.#next();
  }

  /** The engine told a new count; the new text, or null when unchanged. */
  setCount(count: number): string | null {
    this.#count = count;
    return this.#next();
  }

  #next(): string | null {
    const text = this.#setting.on ? badgeText(this.#count) : "";
    if (text === this.#shown) return null;
    this.#shown = text;
    return text;
  }
}
