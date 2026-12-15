// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The input line while the MUD has turned echo off (it is asking for a
// password), without the DOM. Two things are kept apart here:
//
// - Echo is off (the MUD's choice): what is typed is a secret. MUSHclient
//   does not echo what is sent then, keeps it out of the command history and
//   does not auto-repeat it; WebMUSH also keeps it out of every recall path
//   (the history keys recall nothing, Escape clears without saving), and
//   clears whatever was typed and not sent when echo changes either way, so
//   nothing typed for a password lingers to be sent or kept later.
// - Dots (the player's setting; until the player chooses, the default the
//   server gives this client, off when it gives none, as MUSHclient's command
//   window shows what is typed): while echo is off the line is masked, and
//   copying, dragging out, the context menu and undo are refused.
//
// The browser's undo and redo would bring a cleared password back: Chromium
// keeps a line's undo steps when the page sets its text, and its redo puts
// the typed text back in. So undo and redo are refused while dotted and,
// once the line has been cleared of a password (in either setting), until the
// next real edit; the DOM side also drops the line's undo steps (dom-noecho.ts).

/** How the line is masked: the browser's discs, or discs the page draws over hidden text. */
export type MaskMethod = "text-security" | "page";

/** What the page does with the input line. */
export interface MaskChange {
  /** The line shows dots now. */
  readonly masked: boolean;
  /** Echo is off now (the secrecy rules apply). */
  readonly echoOff: boolean;
  /** The line is emptied (nothing typed is carried over or shown). */
  readonly clear: boolean;
}

export class InputMask {
  #echoOff = false;
  #hideTyping: boolean;
  /** The line was cleared of a password: no undo or redo until the next edit. */
  #barrier = false;
  readonly method: MaskMethod;

  /**
   * `textSecurity`: whether the browser draws discs for `-webkit-text-security`.
   * `hideTyping`: the player's setting, dots while echo is off.
   */
  constructor(textSecurity: boolean, hideTyping = false) {
    this.method = textSecurity ? "text-security" : "page";
    this.#hideTyping = hideTyping;
  }

  /** The MUD has echo off: what is typed is a secret, whatever is shown. */
  get echoOff(): boolean {
    return this.#echoOff;
  }

  /** The player's setting: dots while echo is off. */
  get hideTyping(): boolean {
    return this.#hideTyping;
  }

  /** The line shows dots now (echo off and the setting on). */
  get masked(): boolean {
    return this.#echoOff && this.#hideTyping;
  }

  #change(clear: boolean): MaskChange {
    if (clear) this.#barrier = true;
    return { masked: this.masked, echoOff: this.#echoOff, clear };
  }

  /** The engine said echo is off (`on`) or back to normal. */
  set(on: boolean): MaskChange | null {
    if (on === this.#echoOff) return null;
    this.#echoOff = on;
    return this.#change(true);
  }

  /**
   * The player changed the setting. While echo is off the line goes from
   * text to dots or back, and is cleared so nothing typed is shown or hidden
   * halfway; otherwise nothing changes on the line.
   */
  setHideTyping(on: boolean): MaskChange | null {
    if (on === this.#hideTyping) return null;
    this.#hideTyping = on;
    return this.#change(this.#echoOff);
  }

  /** The line was emptied of what may be a password (sent with echo off, or forgotten). */
  cleared(): void {
    this.#barrier = true;
  }

  /**
   * An edit about to happen, by its `InputEvent.inputType`: false refuses
   * it. Undo and redo are refused while dotted and after the line was
   * cleared of a password, until another kind of edit.
   */
  edit(inputType: string): boolean {
    if (inputType === "historyUndo" || inputType === "historyRedo") {
      return !this.masked && !this.#barrier;
    }
    this.#barrier = false;
    return true;
  }

  /** Whether the browser's own context menu (look up, search, speak) may open on the line. */
  get canMenu(): boolean {
    return !this.masked;
  }

  /**
   * A key in the input line: `block` (do nothing: history keys while echo
   * is off), `clear` (Escape while echo is off: emptied, never saved), or
   * null (as usual). The same in either setting: the history is a store.
   */
  key(key: string): "block" | "clear" | null {
    if (!this.#echoOff) return null;
    if (key === "ArrowUp" || key === "ArrowDown") return "block";
    if (key === "Escape") return "clear";
    return null;
  }

  /**
   * Whether copying, cutting or dragging text out of the line is allowed
   * now: refused while dotted; with the typing shown, the player may copy
   * what they can see, as in MUSHclient.
   */
  get canCopy(): boolean {
    return !this.masked;
  }

  /** The discs the page draws for `length` characters (only with its own method). */
  discs(length: number): string {
    return this.masked && this.method === "page" ? "•".repeat(length) : "";
  }
}
