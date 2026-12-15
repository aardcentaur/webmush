// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The DOM side of what scripts do to MUSHclient's windows (the `window`
// effect): the output area's background colour, the colour behind the world,
// the tab's title flashing, coming forward, and the bars' places.
//
// Coming forward: the page focuses its input line, which brings the focus
// back from anywhere inside the page, and asks the browser to focus its
// window (`window.focus`). Chromium, Firefox and Safari ignore that request
// from a tab that is not already in front, so a page cannot take the focus
// from another tab or program, as a script on Windows can.

import type { WindowAction } from "../protocol/session.ts";
import { ToolbarPlaces } from "./pagefacts.ts";
import { colourCss, TitleFlash } from "./windowfx.ts";

/** The window effects carried out on the page. */
export class DomWindowEffects {
  readonly toolbars = new ToolbarPlaces();
  readonly #flash: TitleFlash;
  readonly #o: {
    readonly behind: HTMLElement;
    readonly input: HTMLElement;
    readonly redraw: () => void;
    readonly placed?: () => void;
  };
  /**
   * `SetBackgroundColour`'s colour as CSS, "" for the stylesheet's. The
   * page's drawing of the output area reads it: it fills the whole area, or
   * with a text rectangle the rectangle (and outside it too when the
   * rectangle's outside brush is hollow).
   */
  outputBackground = "";

  /**
   * `behind` is what lies behind the world, `input` the input line; `title`
   * gives the tab's title as the page would show it and `setTitle` shows
   * one (the page's own, which skips a title that is unchanged); `redraw`
   * draws the output area's colours again; `placed` puts the bars where
   * scripts asked.
   */
  constructor(o: {
    readonly behind: HTMLElement;
    readonly input: HTMLElement;
    readonly title: () => string;
    readonly setTitle?: (title: string) => void;
    readonly redraw: () => void;
    readonly placed?: () => void;
  }) {
    this.#o = o;
    this.#flash = new TitleFlash({
      every: (run, ms) => {
        const id = setInterval(run, ms);
        return () => clearInterval(id);
      },
      focused: () => document.hasFocus(),
      title: o.title,
      setTitle:
        o.setTitle ??
        ((t) => {
          if (document.title !== t) document.title = t;
        }),
    });
    addEventListener("focus", () => this.#flash.focus());
  }

  /** Whether the title is flashing now. */
  get flashing(): boolean {
    return this.#flash.flashing;
  }

  apply(action: WindowAction): void {
    switch (action.op) {
      case "outputBackground":
        this.outputBackground = colourCss(action.colour);
        this.#o.redraw();
        return;
      case "frameBackground":
        this.#o.behind.style.backgroundColor = colourCss(action.colour);
        return;
      case "flash":
        this.#flash.flash();
        return;
      case "activate":
        globalThis.focus();
        this.#o.input.focus();
        return;
      case "toolbar":
        this.toolbars.set(action.which, {
          float: action.float,
          side: action.side,
          top: action.top,
          left: action.left,
        });
        this.#o.placed?.();
        return;
    }
  }
}
