// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The output's selection kept by the page when another part of the page
// takes the browser's selection.
//
// MUSHclient's output and command window are two windows, each with its own
// selection: typing, clicking in the command window, or selecting the
// command's text after sending it (as it does when commands are kept) leaves
// the output's selection as it was. Chromium and WebKit have one selection
// per page, and focusing the input line or moving its caret replaces it, so
// text selected in the output would be deselected the moment a key is typed
// or a command sent. Instead the page remembers the output's selection when
// it is taken that way and draws it itself; the engine is still told it is
// selected (so `GetSelectionStartLine` and the others read it), and copying
// with the keyboard while the input has no selection of its own copies it.
// It is dropped when the player selects in the output again, presses a
// mouse button in the output outside it (a press inside MUSHclient's
// selection leaves it selected), or when its lines leave the output.
//
// Firefox keeps a text field's selection apart from the page's, so there
// the output's own selection survives and nothing is taken.

/** A place in the output as the page shows it: a line's id and a character offset into it. */
export interface ShownPlace {
  readonly line: number;
  readonly offset: number;
}

/** A selection in the output, the end exclusive. */
export interface ShownSelection {
  readonly start: ShownPlace;
  readonly end: ShownPlace;
}

/** What the edge does after a change of the browser's selection. */
export interface SelectionOutcome {
  /** The selection to report to the engine. */
  readonly report: ShownSelection | null;
  /** Draw this kept selection, or stop drawing one (null), or leave the drawing (undefined). */
  readonly draw: ShownSelection | null | undefined;
}

export class KeptSelection {
  /** The output's own selection as last seen, until a press in the output clears it. */
  #last: ShownSelection | null = null;
  #kept: ShownSelection | null = null;
  /** Whether the page can draw a selection itself; without that nothing is kept. */
  readonly #canDraw: boolean;

  constructor(canDraw: boolean) {
    this.#canDraw = canDraw;
  }

  /** The selection the page keeps drawn, or null. */
  get kept(): ShownSelection | null {
    return this.#kept;
  }

  /**
   * The browser's selection changed; `output` is the part of it inside the
   * output, or null. A selection in the output replaces a kept one; the
   * output's selection lost without a press in the output (the input line
   * took the page's selection) is kept.
   */
  selectionChanged(output: ShownSelection | null): SelectionOutcome {
    if (output !== null) {
      this.#last = output;
      if (this.#kept === null) return { report: output, draw: undefined };
      this.#kept = null;
      return { report: output, draw: null };
    }
    if (this.#kept !== null) return { report: this.#kept, draw: undefined };
    if (this.#last === null || !this.#canDraw) {
      this.#last = null;
      return { report: null, draw: undefined };
    }
    this.#kept = this.#last;
    return { report: this.#kept, draw: this.#kept };
  }

  /**
   * The player pressed a mouse button in the output; `inside` says whether
   * it was on the kept selection. Returns true when the kept one is dropped
   * (the edge stops drawing it).
   */
  pressed(inside: boolean): boolean {
    if (this.#kept !== null && inside) return false;
    this.#last = null;
    if (this.#kept === null) return false;
    this.#kept = null;
    return true;
  }

  /** The kept selection's lines left the output, or the world closed: nothing is kept. */
  drop(): boolean {
    const was = this.#kept !== null;
    this.#kept = null;
    this.#last = null;
    return was;
  }

  /**
   * What a copy with the keyboard takes: the output's own selection when
   * there is one; else, when the input line has no selection of its own, the
   * kept one; else nothing from the output (the browser copies the input's).
   */
  copySource(outputHasSelection: boolean, inputHasSelection: boolean): "output" | "kept" | "none" {
    if (outputHasSelection) return "output";
    if (this.#kept !== null && !inputHasSelection) return "kept";
    return "none";
  }
}
