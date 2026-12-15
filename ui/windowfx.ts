// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What scripts do to MUSHclient's windows that the page shows, without the
// DOM: the flashing of `FlashIcon`, and the colours of `SetBackgroundColour`
// and `SetFrameBackgroundColour` as CSS.
//
// MUSHclient's `FlashIcon` calls Windows' `FlashWindow`, which flashes the
// window's title bar and its taskbar button to draw the player's eye. A page
// has neither; the browser's tab shows the page's title, so the title flashes
// instead: a mark goes on and off its front once a second while the page
// does not have the focus, and stops, leaving the title as it was, when the
// page gets it. A page that has the focus is not flashed: the player is
// already looking at it.

import type { Rgb } from "../protocol/envelope.ts";
import { rgbToCss } from "./text.ts";

/** The mark put in front of the title while it flashes. */
export const FLASH_MARK = "\u2605 ";

/** Milliseconds between the title's changes while it flashes. */
export const FLASH_INTERVAL = 1000;

/** What the title's flashing needs from the browser. */
export interface FlashEnv {
  /** Calls `run` every `ms` milliseconds; returns what stops it. */
  readonly every: (run: () => void, ms: number) => () => void;
  readonly focused: () => boolean;
  /** The title the page would show now. */
  readonly title: () => string;
  readonly setTitle: (title: string) => void;
}

/** The tab's title flashing for `FlashIcon`. */
export class TitleFlash {
  readonly #o: FlashEnv;
  #stop: (() => void) | null = null;
  #marked = false;

  constructor(o: FlashEnv) {
    this.#o = o;
  }

  /** Whether the title is flashing. */
  get flashing(): boolean {
    return this.#stop !== null;
  }

  /** `FlashIcon`: start flashing, unless the page has the focus or it flashes already. */
  flash(): void {
    if (this.#stop !== null || this.#o.focused()) return;
    this.#toggle();
    this.#stop = this.#o.every(() => this.#toggle(), FLASH_INTERVAL);
  }

  /** The page got the focus: stop, and show the title as it is. */
  focus(): void {
    if (this.#stop === null) return;
    this.#stop();
    this.#stop = null;
    this.#marked = false;
    this.#o.setTitle(this.#o.title());
  }

  #toggle(): void {
    this.#marked = !this.#marked;
    this.#o.setTitle(this.#marked ? FLASH_MARK + this.#o.title() : this.#o.title());
  }
}

/** A colour a script set as CSS; "" (the page's own) for none. */
export function colourCss(colour: Rgb | null): string {
  return colour === null ? "" : rgbToCss(colour);
}
