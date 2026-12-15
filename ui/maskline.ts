// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Where the input line is while a script has taken it out of sight, and the
// MUD has asked for what is typed not to be shown.
//
// A script may hide the input line (`SetCommandWindowHeight (0)`) and draw its
// own bar from what the page tells the engine about the line. While the line
// is masked for a password the engine is told the line is empty, so that
// neither the text nor its length reaches a script; the script's bar then
// shows nothing at all while the player types, which looks as if the typing
// went nowhere. So for exactly that time the page shows its own masked line
// again, over the bottom of the output where such a bar is drawn, and takes
// it out of sight once the mask goes off.
//
// Scripts must not see the page borrow the line: what the page reports of the
// line's size stays what it was while the line was out of sight, so a script
// that redraws when the command window's size changes does not react.

/** Where the input line is drawn. */
export type LinePlacement =
  /** In the page's layout, at the height a script set or its own. */
  | "shown"
  /** Out of sight (a script set its height to 0); it keeps the focus and takes typing. */
  | "hidden"
  /** Out of sight for scripts, but shown to the player over the output while masked. */
  | "borrowed";

export class MaskedLinePlacement {
  #hidden = false;
  #masked = false;
  /** The line's height as last measured while it was not borrowed. */
  #height = 0;

  /** Where the line is now. */
  get placement(): LinePlacement {
    if (!this.#hidden) return "shown";
    return this.#masked ? "borrowed" : "hidden";
  }

  /** A script set the line's height: 0 takes it out of sight. The placement after it. */
  setHeight(height: number): LinePlacement {
    this.#hidden = height === 0;
    return this.placement;
  }

  /** The line was masked (the MUD turned echo off) or unmasked. The placement after it. */
  setMasked(on: boolean): LinePlacement {
    this.#masked = on;
    return this.placement;
  }

  /**
   * The line's height to report to the engine, from what was measured now:
   * while borrowed, the height it had out of sight, so nothing a script
   * reads about the command window changes; otherwise what was measured.
   */
  reportedHeight(measured: number): number {
    if (this.placement === "borrowed") return this.#height;
    this.#height = measured;
    return measured;
  }
}
