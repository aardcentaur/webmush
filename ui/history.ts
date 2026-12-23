// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The input line's behaviour, as MUSHclient's command window has it
// (sendvw.cpp), with its defaults for a new world:
//
// - Up and down walk the command history (`OnKeysPrevcommand`,
//   `OnKeysNextcommand`), only while the caret is at the start or the end of
//   the line and Ctrl is not held (`PreTranslateMessage`). At the oldest
//   entry up clears the line; below the newest, down clears it; wrapping
//   round is an option (`arrow_keys_wrap`, off).
// - Replacing what the player has typed with a history entry first asks
//   (`CheckTyping`, `confirm_before_replacing_typing`, on); MUSHclient may ask
//   twice for one key press, WebMUSH asks once. The typed text can be saved
//   to the history instead of being lost (`save_deleted_command`, off).
// - Alt with up or down recalls the previous or next entry that starts with
//   what was typed, ignoring case and skipping an exact repeat
//   (`OnAltUparrow`, `OnAltDownarrow`); with neither partial-recall option
//   on (the default) it is the same as the plain arrow.
// - Sending adds the line to the history unless it is empty or the same as
//   the last line sent, keeping at most `history_lines` (1000), and returns
//   to the bottom of the history (`AddToCommandHistory`). The line is then
//   cleared, or kept and selected when `auto_repeat` is on (`SendCommand`).
//   The whole line is sent as typed, command-stack characters and all; the
//   engine splits it, so the history holds what the player typed.
// - Escape clears the line only if `escape_deletes_input` is on (off), saving
//   it first if `save_deleted_command` is on (`OnProcessEscape`).
// - The keypad sends its commands when `keypad_enable` is on (on), without
//   adding them to the history and without touching what is typed
//   (`OnKeypadCommand`); the strings are the world's, MUSHclient's defaults
//   (`CMUSHclientDoc::setupstrings`) until the engine has said. Ctrl with a
//   keypad key sends the world's Ctrl string; MUSHclient's are empty by
//   default, and an empty one is left to the browser (Ctrl with plus and
//   minus zoom the page there).
// - While the MUD has turned echo off (`masked`: the line holds a password)
//   nothing here reads, keeps or shows what is typed: the history is not
//   recalled into the line, typed text is never saved or kept to match
//   on, nothing asks about replacing it, and a line sent is kept out of the
//   history. Every caller goes through these entry points, so the rule holds
//   for the keys, the menu commands and scripts alike.
// - While the player has turned the command echo off (Display > No Command
//   Echo, `noEcho`) a typed line sent is kept out of the history unless
//   `always_record_command_history` is on, and auto-repeat does not keep it
//   in the line (`AddToCommandHistory`, `SendCommand`); nothing else
//   changes. A script's `PushCommand` adds it whatever the echo.

import type { Encoding } from "../protocol/envelope.ts";
import { decodeBytes } from "./text.ts";

/** The world options the input line follows, by their MUSHclient names. */
export interface CommandOptions {
  readonly arrowsChangeHistory: boolean;
  readonly arrowKeysWrap: boolean;
  readonly arrowRecallsPartial: boolean;
  readonly altArrowRecallsPartial: boolean;
  readonly autoRepeat: boolean;
  readonly alwaysRecordCommandHistory: boolean;
  readonly confirmBeforeReplacingTyping: boolean;
  readonly saveDeletedCommand: boolean;
  readonly escapeDeletesInput: boolean;
  readonly historyLines: number;
  readonly keypadEnable: boolean;
  /**
   * The keypad's strings by MUSHclient's key names (`0` to `9`, `.`, `/`,
   * `*`, `-`, `+`, and each with `Ctrl+` before it).
   */
  readonly keypad: Readonly<Record<string, string>>;
}

/** MUSHclient's keypad key names, in its order. */
export const KEYPAD_KEYS: readonly string[] = [
  "0",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  ".",
  "/",
  "*",
  "-",
  "+",
];

/** `KeyboardEvent.code` of each keypad key to MUSHclient's name for it. */
const KEYPAD_CODES: Readonly<Record<string, string>> = {
  Numpad0: "0",
  Numpad1: "1",
  Numpad2: "2",
  Numpad3: "3",
  Numpad4: "4",
  Numpad5: "5",
  Numpad6: "6",
  Numpad7: "7",
  Numpad8: "8",
  Numpad9: "9",
  NumpadDecimal: ".",
  NumpadDivide: "/",
  NumpadMultiply: "*",
  NumpadSubtract: "-",
  NumpadAdd: "+",
};

/** MUSHclient's defaults for a new world (scriptingoptions.cpp). */
export const DEFAULT_COMMAND_OPTIONS: CommandOptions = {
  arrowsChangeHistory: true,
  arrowKeysWrap: false,
  arrowRecallsPartial: false,
  altArrowRecallsPartial: false,
  autoRepeat: false,
  alwaysRecordCommandHistory: false,
  confirmBeforeReplacingTyping: true,
  saveDeletedCommand: false,
  escapeDeletesInput: false,
  historyLines: 1000,
  keypadEnable: true,
  keypad: {
    "0": "look",
    "1": "sw",
    "2": "south",
    "3": "se",
    "4": "west",
    "5": "WHO",
    "6": "east",
    "7": "nw",
    "8": "north",
    "9": "ne",
    ".": "hide",
    "/": "inventory",
    "*": "score",
    "-": "up",
    "+": "down",
    ...Object.fromEntries(KEYPAD_KEYS.map((k) => [`Ctrl+${k}`, ""])),
  },
};

/** Each option's attribute name in a world file, for reading them from the engine's options. */
export const COMMAND_OPTION_NAMES: Record<Exclude<keyof CommandOptions, "keypad">, string> = {
  arrowsChangeHistory: "arrows_change_history",
  arrowKeysWrap: "arrow_keys_wrap",
  arrowRecallsPartial: "arrow_recalls_partial",
  altArrowRecallsPartial: "alt_arrow_recalls_partial",
  autoRepeat: "auto_repeat",
  alwaysRecordCommandHistory: "always_record_command_history",
  confirmBeforeReplacingTyping: "confirm_before_replacing_typing",
  saveDeletedCommand: "save_deleted_command",
  escapeDeletesInput: "escape_deletes_input",
  historyLines: "history_lines",
  keypadEnable: "keypad_enable",
};

/**
 * The options from a world's option values, MUSHclient's defaults for any
 * missing; history lines kept to 20 to 5000. The keypad's strings are the
 * `keypad:<key>` values, bytes in the world's encoding.
 */
export function commandOptionsFrom(
  values: Readonly<Record<string, unknown>>,
  encoding: Encoding = "windows-1252",
): CommandOptions {
  const out: Record<string, unknown> = { ...DEFAULT_COMMAND_OPTIONS };
  for (const [key, name] of Object.entries(COMMAND_OPTION_NAMES)) {
    const v = values[name];
    const d = DEFAULT_COMMAND_OPTIONS[key as keyof CommandOptions];
    if (typeof d === "boolean" && (typeof v === "boolean" || typeof v === "number")) {
      out[key] = v === true || v === 1;
    } else if (typeof d === "number" && typeof v === "number" && Number.isFinite(v)) {
      out[key] = Math.min(5000, Math.max(20, Math.round(v)));
    }
  }
  const keypad: Record<string, string> = { ...DEFAULT_COMMAND_OPTIONS.keypad };
  for (const name of Object.keys(keypad)) {
    const v = values[`keypad:${name}`];
    if (v instanceof Uint8Array) keypad[name] = decodeBytes(v, encoding);
    else if (typeof v === "string") keypad[name] = v;
  }
  out["keypad"] = keypad;
  return out as unknown as CommandOptions;
}

/**
 * The keypad command for a key press, or null. Only with Num Lock on (the
 * key gives a digit or an operator, not an arrow) and no Alt or Meta, as
 * MUSHclient's keypad accelerators; with Ctrl, the key's Ctrl string, and
 * null when that is empty.
 */
export function keypadCommand(
  options: CommandOptions,
  key: {
    readonly code: string;
    readonly key: string;
    /** Alt or Meta held. */
    readonly modified: boolean;
    readonly ctrl?: boolean;
  },
): string | null {
  if (!options.keypadEnable || key.modified) return null;
  const name = KEYPAD_CODES[key.code];
  if (name === undefined || !/^[0-9./*+-]$/.test(key.key)) return null;
  if (key.ctrl === true) {
    const command = options.keypad[`Ctrl+${name}`] ?? "";
    return command === "" ? null : command;
  }
  return options.keypad[name] ?? null;
}

/** What the input line should do after a key. */
export type Outcome =
  | { readonly kind: "none" }
  /** Set the line to `text`, caret at the end (or the whole line selected). */
  | { readonly kind: "set"; readonly text: string; readonly selectAll: boolean }
  /**
   * Ask before replacing what the player typed with `replacement`; call
   * `answer` with the reply to get what to do then.
   */
  | {
      readonly kind: "confirm";
      readonly current: string;
      readonly replacement: string;
      readonly answer: (replace: boolean) => Outcome;
    };

const NONE: Outcome = { kind: "none" };

type Status = "top" | "middle" | "bottom";

/** Longer than this, typed text and its replacement are shown cut short when asking. */
const CONFIRM_LIMIT = 200;
const clip = (s: string): string =>
  s.length > CONFIRM_LIMIT ? `${s.slice(0, CONFIRM_LIMIT)} ...` : s;

export class CommandHistory {
  options: CommandOptions;
  #entries: string[] = [];
  /** The entry the arrows are on, or null (MUSHclient's `m_HistoryPosition`). */
  #pos: number | null = null;
  #status: Status = "bottom";
  /** The player typed since the line was last set (`m_bChanged`). */
  #changed = false;
  /** What alt-arrow matches on (`m_strPartialCommand`). */
  #partial = "";
  #last = "";
  #revision = 0;
  /** The MUD has turned echo off: the line holds a password (see the header). */
  masked = false;
  /** The player turned the command echo off (see the header). */
  noEcho = false;

  constructor(options: Partial<CommandOptions> = {}) {
    this.options = { ...DEFAULT_COMMAND_OPTIONS, ...options };
  }

  get entries(): readonly string[] {
    return this.#entries;
  }

  /** Changes each time the entries change. */
  get revision(): number {
    return this.#revision;
  }

  /**
   * A script pushed the line (`PushCommand`, MUSHclient's
   * `AddToCommandHistory`): kept unless empty or the same as the last; the
   * arrows start again from the bottom.
   */
  pushed(text: string): void {
    if (text !== "" && text !== this.#last) this.#push(text);
    this.#pos = null;
    this.#status = "bottom";
  }

  /** The history emptied (`DeleteCommandHistory`, "clear command history"). */
  clear(): void {
    this.#entries = [];
    this.#pos = null;
    this.#status = "bottom";
    this.#partial = "";
    this.#last = "";
    this.#revision++;
  }

  /** The player edited the line. */
  typed(): void {
    this.#changed = true;
  }

  #set(text: string, selectAll = false): Outcome {
    this.#changed = false;
    return { kind: "set", text, selectAll };
  }

  /**
   * Adds to the end of the history, dropping the oldest past the limit. The
   * position stays on its entry. If that entry is the one dropped, the
   * position is forgotten and the history is at the top.
   */
  #push(text: string): void {
    this.#revision++;
    this.#entries.push(text);
    this.#last = text;
    if (this.#entries.length > this.options.historyLines) {
      this.#entries.shift();
      if (this.#pos === 0) {
        this.#pos = null;
        this.#status = "top";
      } else if (this.#pos !== null) this.#pos--;
    }
  }

  /**
   * MUSHclient's `CheckTyping`: replacing typed text asks first when the
   * option says so, and saves the typed text when that option says so.
   */
  #guard(current: string, replacement: string, commit: () => Outcome): Outcome {
    if (!this.#changed || current === "") return commit();
    const proceed = (): Outcome => {
      if (this.options.saveDeletedCommand && current !== this.#last) this.#push(current);
      return commit();
    };
    if (!this.options.confirmBeforeReplacingTyping) return proceed();
    return {
      kind: "confirm",
      current: clip(current),
      replacement: clip(replacement),
      answer: (replace) => {
        if (replace) return proceed();
        this.#status = "bottom";
        this.#pos = null;
        return NONE;
      },
    };
  }

  #wantsPartial(current: string): boolean {
    return (
      this.options.arrowRecallsPartial &&
      ((current !== "" && this.#changed) || this.#partial !== "")
    );
  }

  /**
   * Puts the entry at `at` in the line. Saving the typed text may have dropped
   * the oldest entry, which moves the others down. If `text` was the one
   * dropped, the position is forgotten and the history is at the top.
   */
  #recall(at: number, text: string): Outcome {
    const unmoved = this.#entries[at] === text;
    if (!unmoved && at === 0) {
      this.#pos = null;
      this.#status = "top";
    } else {
      this.#pos = unmoved ? at : at - 1;
      this.#status = "middle";
    }
    return this.#set(text);
  }

  /** Up arrow. `current` is the line's text now. */
  previous(current: string): Outcome {
    if (this.masked) return NONE;
    const n = this.#entries.length;
    if (n === 0) return NONE;
    if (this.#wantsPartial(current)) return this.altPrevious(current);
    if (this.#status === "top" && !this.options.arrowKeysWrap) {
      return this.#guard(current, "", () => this.#set(""));
    }
    let pos = this.#pos;
    if (pos === null && (this.options.arrowKeysWrap || this.#status === "bottom")) pos = n - 1;
    else if (pos !== null) pos = pos > 0 ? pos - 1 : null;
    if (
      pos !== null &&
      current !== "" &&
      this.options.autoRepeat &&
      this.#status === "bottom" &&
      !this.#changed &&
      current === this.#entries[pos]
    ) {
      pos = pos > 0 ? pos - 1 : null;
    }
    if (pos === null) {
      return this.#guard(current, "", () => {
        this.#pos = null;
        this.#status = "top";
        return this.#set("");
      });
    }
    const at = pos;
    const text = this.#entries[at] ?? "";
    return this.#guard(current, text, () => this.#recall(at, text));
  }

  /** Down arrow. */
  next(current: string): Outcome {
    if (this.masked) return NONE;
    const n = this.#entries.length;
    if (n === 0) return NONE;
    if (this.#wantsPartial(current)) return this.altNext(current);
    if (this.#status === "bottom" && !this.options.arrowKeysWrap) {
      return this.#guard(current, "", () => this.#set(""));
    }
    let pos = this.#pos;
    if (pos === null && (this.options.arrowKeysWrap || this.#status === "top")) pos = 0;
    else if (pos !== null) pos = pos < n - 1 ? pos + 1 : null;
    if (pos === null) {
      return this.#guard(current, "", () => {
        this.#pos = null;
        this.#status = "bottom";
        return this.#set("");
      });
    }
    const at = pos;
    const text = this.#entries[at] ?? "";
    return this.#guard(current, text, () => this.#recall(at, text));
  }

  #partialOff(): boolean {
    return (
      (!this.options.altArrowRecallsPartial && !this.options.arrowRecallsPartial) ||
      this.#partial === ""
    );
  }

  /** Alt and up: the previous entry starting with what was typed. */
  altPrevious(current: string): Outcome {
    if (this.masked) return NONE;
    const n = this.#entries.length;
    if (n === 0) return NONE;
    let fresh = false;
    if (this.#changed) {
      this.#partial = current;
      fresh = true;
    }
    // With partial recall off, or nothing to match, it is the plain arrow
    // (which cannot come back here: it does so only with partial recall on
    // and something to match).
    if (this.#partialOff()) return this.previous(current);
    return this.#seek(fresh, -1);
  }

  /** Alt and down: the next entry starting with what was typed. */
  altNext(current: string): Outcome {
    if (this.masked) return NONE;
    const n = this.#entries.length;
    if (n === 0) return NONE;
    let fresh = false;
    if (this.#changed) {
      this.#partial = current;
      fresh = true;
    }
    if (this.#partialOff()) return this.next(current);
    return this.#seek(fresh, 1);
  }

  #seek(fresh: boolean, step: -1 | 1): Outcome {
    const n = this.#entries.length;
    const want = this.#partial.toLowerCase();
    let pos = this.#pos;
    let text = "";
    for (let first = true; ; first = false) {
      if (first && fresh) pos = step < 0 ? n - 1 : 0;
      else if (pos !== null) {
        pos += step;
        if (pos < 0 || pos >= n) pos = null;
      }
      if (pos === null) {
        text = "";
        this.#partial = "";
        break;
      }
      text = this.#entries[pos] ?? "";
      const lower = text.toLowerCase();
      if (lower.startsWith(want) && lower !== want) break;
    }
    this.#pos = pos;
    return this.#set(text);
  }

  /**
   * The line was sent: into the history (not when empty or the same as the
   * last), back to the bottom; the line is cleared, or kept and selected
   * with auto-repeat.
   */
  sent(text: string): Outcome {
    if (this.masked) return this.secretSent();
    if (this.recording && text !== "" && text !== this.#last) this.#push(text);
    this.#pos = null;
    this.#status = "bottom";
    this.#partial = "";
    return this.options.autoRepeat && !this.noEcho ? this.#set(text, true) : this.#set("");
  }

  /** Whether a line the player sends goes into the history now (the echo test of `AddToCommandHistory`). */
  get recording(): boolean {
    return !this.noEcho || this.options.alwaysRecordCommandHistory;
  }

  /**
   * A "send now" macro was sent: into the history unless `history` is false
   * or the player's No Command Echo keeps it out (MUSHclient's macro goes
   * through `SendCommand`); the arrows start again from the bottom.
   */
  macroSent(text: string, history: boolean): void {
    if (history && this.recording) this.pushed(text);
    else this.keypadSent();
  }

  /**
   * A line sent while the MUD has turned echo off (a password): kept out of
   * the history, the history back to the bottom, and the line always
   * cleared, whatever auto-repeat says (MUSHclient keeps it out of the
   * history and does not auto-repeat it either).
   */
  secretSent(): Outcome {
    this.#pos = null;
    this.#status = "bottom";
    this.#partial = "";
    this.#changed = false;
    return { kind: "set", text: "", selectAll: false };
  }

  /**
   * A link put `text` in the line (MUSHclient's `CheckTyping`, then
   * `SetCommand`): typing that would be replaced is asked about first, as
   * the history keys ask; the caret goes to the end.
   */
  prompted(current: string, text: string): Outcome {
    if (this.masked) return NONE;
    return this.#guard(current, text, () => this.#set(text));
  }

  /** Alias kept for callers that only record a line. */
  add(text: string): void {
    this.sent(text);
  }

  /**
   * A line sent from the input line turned out to be a password (the MUD
   * had turned echo off before the page heard): every entry equal to it
   * goes, and what the arrows and partial recall held is reset.
   */
  forget(text: string): void {
    const kept = this.#entries.filter((e) => e !== text);
    if (kept.length !== this.#entries.length) {
      this.#entries = kept;
      this.#revision++;
    }
    if (this.#last === text) this.#last = kept[kept.length - 1] ?? "";
    this.#pos = null;
    this.#status = "bottom";
    this.#partial = "";
    this.#changed = false;
  }

  /** A keypad command was sent: the history returns to the bottom; the line is untouched. */
  keypadSent(): void {
    this.#pos = null;
    this.#status = "bottom";
    this.#partial = "";
  }

  /** Escape. */
  escape(current: string): Outcome {
    if (this.masked) {
      this.#changed = false;
      return { kind: "set", text: "", selectAll: false };
    }
    if (!this.options.escapeDeletesInput) return NONE;
    if (this.options.saveDeletedCommand && current !== "" && current !== this.#last) {
      this.#push(current);
    }
    this.#changed = true;
    return { kind: "set", text: "", selectAll: false };
  }
}
