// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's macros, without the DOM: 69 fixed keys and commands, each
// sending a text in one of three ways (`CSendView::SendMacro`, sendvw.cpp):
//
// - replace (0): the text goes into the command line, asking first when it
//   would replace typing (`CheckTyping`, as the history keys ask), caret at
//   the end;
// - send now (1): the text is sent as a typed line would be, without
//   auto-say, the typed line left alone, and into the command history unless
//   the world's `do_not_add_macros_to_command_history` is on;
// - insert (2): the text replaces the selection, or goes in at the caret.
//
// An empty macro does nothing. The function keys F1 to F12 (with Shift, and
// with Ctrl but for Ctrl+F4, which closes a window) and Alt with the letters
// that are not the initials of MUSHclient's menus are macro keys; the named
// macros ("north", "look", ...) are commands of the game toolbar and the
// Connection menu, reached here through `DoCommand` and only while connected
// (MUSHclient disables them otherwise); "quit" asks first, as the menu does.
//
// Which comes first when a key is pressed, as MUSHclient's accelerator table
// has it: a key a script bound (`Accelerator`) replaces the table's own
// entry for that key, so it comes before the macro or the keypad key; the
// macros and the keypad never share a key; a key neither takes is the input
// line's or the browser's. Here a macro key with nothing to send is left to
// the browser (MUSHclient swallows it), so an empty F5 still reloads.
//
// WebMUSH adds one rule: while the MUD has turned echo off (a password is
// being typed) no macro does anything, of any type. On a Mac the Alt+letter
// macros are never taken from the keyboard, since Option with a letter types
// a character there; scripts still run them with `DoCommand`.

import type { ItemFields } from "../protocol/requests.ts";
import type { Encoding } from "../protocol/envelope.ts";
import type { CommandHistory, Outcome } from "./history.ts";
import type { KeyPress } from "./keys.ts";
import { isReserved, keyText, typesCharacter } from "./keys.ts";
import type { Platform } from "./platform.ts";
import { decodeBytes } from "./text.ts";

/** MUSHclient's macro names, in its order (`strMacroDescriptions`). */
export const MACRO_NAMES: readonly string[] = [
  "up",
  "down",
  "north",
  "south",
  "east",
  "west",
  "examine",
  "look",
  "page",
  "say",
  "whisper",
  "doing",
  "who",
  "drop",
  "take",
  ...[2, 3, 4, 5, 7, 8, 9, 10, 11, 12].map((n) => `F${n}`),
  ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `F${n}+Shift`),
  ...[2, 3, 5, 7, 8, 9, 10, 11, 12].map((n) => `F${n}+Ctrl`),
  "logout",
  "quit",
  ...[..."ABJKLMNOPQRSTUXYZ"].map((l) => `Alt+${l}`),
  "F1",
  "F1+Ctrl",
  "F1+Shift",
  "F6",
  "F6+Ctrl",
];

/** The three types, as MUSHclient's macro dialog names them. */
export const MACRO_TYPE_WORDS: readonly string[] = ["Replace", "Send now", "Insert"];

export interface Macro {
  readonly name: string;
  /** 0 replace, 1 send now, 2 insert. */
  readonly type: number;
  readonly send: string;
}

/** The world's macros from its options (`macro:<name>`, `macro_type:<name>`); none before a world is open. */
export function macrosFrom(options: ItemFields | null, encoding: Encoding): Macro[] {
  if (options === null) return [];
  const out: Macro[] = [];
  for (const name of MACRO_NAMES) {
    const send = options[`macro:${name}`];
    const type = options[`macro_type:${name}`];
    if (!(send instanceof Uint8Array)) continue;
    out.push({
      name,
      type: typeof type === "number" ? type : 1,
      send: decodeBytes(send, encoding),
    });
  }
  return out;
}

/** The macro a key press is, by MUSHclient's names, or null when it is none. */
export function macroForKey(p: KeyPress, platform: Platform = "other"): string | null {
  if (p.meta) return null;
  const f = /^F([0-9]{1,2})$/.exec(p.code);
  if (f !== null) {
    if (p.alt) return null;
    const n = Number(f[1]);
    if (n < 1 || n > 12) return null;
    const name =
      p.shift && p.ctrl ? null : p.shift ? `F${n}+Shift` : p.ctrl ? `F${n}+Ctrl` : `F${n}`;
    return name !== null && MACRO_NAMES.includes(name) ? name : null;
  }
  const letter = /^Key([A-Z])$/.exec(p.code);
  if (letter !== null && p.alt && !p.ctrl && !p.shift && platform !== "mac") {
    const name = `Alt+${letter[1]}`;
    return MACRO_NAMES.includes(name) ? name : null;
  }
  return null;
}

/** The named macros `DoCommand` reaches, by MUSHclient's command names (its `CommandIDs` table). */
const NAMED_COMMANDS: Readonly<Record<string, string>> = {
  Up: "up",
  North: "north",
  South: "south",
  East: "east",
  West: "west",
  Examine: "examine",
  Look: "look",
  Take: "take",
  Whisper: "whisper",
  Quit: "quit",
};

/**
 * The macro a `DoCommand` name runs (`MacroF2`, `MacroShiftF2`,
 * `MacroCtrlF2`, `AltA`, and the named ones), with whether it needs the
 * connection (the named ones), or null for another command.
 */
export function macroForCommand(
  command: string,
): { readonly name: string; readonly needsConnection: boolean } | null {
  const named = NAMED_COMMANDS[command];
  if (named !== undefined) return { name: named, needsConnection: true };
  let m = /^Macro(Shift|Ctrl)?F([0-9]{1,2})$/.exec(command);
  if (m !== null) {
    const name = `F${m[2]}${m[1] === undefined ? "" : `+${m[1]}`}`;
    return MACRO_NAMES.includes(name) ? { name, needsConnection: false } : null;
  }
  m = /^Alt([A-Z])$/.exec(command);
  if (m !== null) {
    const name = `Alt+${m[1]}`;
    return MACRO_NAMES.includes(name) ? { name, needsConnection: false } : null;
  }
  return null;
}

/** What a macro asks of the page. */
export type MacroStep =
  /** Nothing (an empty macro, a masked line, no world, not connected for a named one). */
  | { readonly kind: "none" }
  /** Send `text` as typed, into the history when `history`. */
  | { readonly kind: "send"; readonly text: string; readonly history: boolean }
  /** Set or ask about the command line (history.ts's outcome). */
  | { readonly kind: "line"; readonly outcome: Outcome }
  /** Replace the selection with `text` (or put it in at the caret). */
  | { readonly kind: "insert"; readonly text: string }
  /** Ask the question first; yes sends `text`. */
  | { readonly kind: "ask"; readonly question: string; readonly text: string };

export interface MacroState {
  /** The line shows dots (echo off, and the player hides typing then): no macro does anything. */
  readonly masked: boolean;
  /**
   * The MUD has echo off. With the typing shown only a macro that inserts
   * text works (it edits the line the player sees); one that replaces the
   * line or sends would put the typed secret in the history or send beside it.
   */
  readonly echoOff?: boolean;
  /** The command line's text now. */
  readonly current: string;
  /** The world's `do_not_add_macros_to_command_history`. */
  readonly noHistory: boolean;
  /** The world's name, as the Connection menu's questions name it. */
  readonly worldName: string;
}

/** What running the macro `name` does now (`SendMacro`). */
export function macroStep(
  macros: readonly Macro[],
  name: string,
  state: MacroState,
  history: CommandHistory,
): MacroStep {
  if (state.masked) return { kind: "none" };
  const macro = macros.find((m) => m.name === name);
  if (macro === undefined || macro.send === "") return { kind: "none" };
  if (state.echoOff === true && (macro.type !== 2 || name === "quit")) return { kind: "none" };
  if (name === "quit") {
    return { kind: "ask", question: `Quit from ${state.worldName}?`, text: macro.send };
  }
  switch (macro.type) {
    case 0:
      return { kind: "line", outcome: history.prompted(state.current, macro.send) };
    case 1:
      return { kind: "send", text: macro.send, history: !state.noHistory };
    case 2:
      return { kind: "insert", text: macro.send };
    default:
      return { kind: "none" };
  }
}

/** A macro's key named as key presses are (keys.ts): "Shift+F2" for MUSHclient's "F2+Shift". */
function macroKeyName(name: string): string {
  const m = /^(F[0-9]+)\+(Shift|Ctrl)$/.exec(name);
  return m !== null ? `${m[2]}+${m[1]}` : name;
}

/**
 * Whether the player can press a macro key in a browser, and if not, why,
 * in words; null when nothing is known to reserve it. On Windows and Linux,
 * Chromium keeps a page from F11 only while the window is full screen (F11
 * then leaves full screen), and keeps none of the other macro keys; what
 * Firefox and Safari reserve is noted where it is known to differ, and was
 * not tried here. On a Mac, the keys a Mac reserves (keys.ts) are noted,
 * F11 and Control with F1 to F8, and so is Option with a letter, which types
 * a character there, so the macros leave it alone (`macroForKey`).
 */
export function macroKeyNote(name: string, platform: Platform = "other"): string | null {
  if (platform === "mac") {
    const key = macroKeyName(name);
    return isReserved(key, "mac") || typesCharacter(key, "mac")
      ? "reserved by the browser or the system"
      : null;
  }
  switch (name) {
    case "F11":
      return "in full screen the browser takes F11 to leave it; on macOS the system may take it";
    case "F1":
    case "F5":
    case "F12":
    case "F5+Ctrl":
    case "F5+Shift":
      return null;
    case "F10":
      return "Firefox on Windows and Linux may take it to show its menu bar";
    case "Alt+B":
    case "Alt+S":
    case "Alt+T":
      return "Firefox on Windows and Linux may take it to open one of its menus";
    default:
      return null;
  }
}

/**
 * A key's name as the macros list shows it: "Shift+F2" for MUSHclient's
 * "F2+Shift", or on a Mac in its symbols ("⇧F2").
 */
export function macroKeyLabel(name: string, platform: Platform = "other"): string {
  if (/^[a-z]/.test(name)) return `${name} (command)`;
  return keyText(macroKeyName(name), platform);
}
