// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Keys pressed in the page, named as MUSHclient names them in `Accelerator`
// and `AcceleratorList`, so a key a script bound can be caught; and which of
// MUSHclient's key names a page can never be sent.
//
// A browser names keys by their place on the keyboard (`KeyboardEvent.code`)
// and by what they type (`key`). MUSHclient names Windows' virtual keys. The
// table below gives the virtual key a Windows keyboard sends for each place;
// the numeric keypad follows Num Lock as Windows does (with it off, keypad 7
// is Home). Modifiers are written `Shift+`, `Ctrl+`, `Alt+` in that order,
// as MUSHclient writes them. A key pressed with the Command (Meta) key is
// never a script's accelerator: those are the browser's and the system's
// own. The page's own command keys on a Mac use Command, written `Cmd+`
// after the others (`Shift+Cmd+G`).
//
// On a Mac keys are shown as macOS shows them in its menus: the modifier
// symbols in its order (Control, Option, Shift, Command), then the key, with
// no separators (`⌃⇧F5`, `⇧⌘G`).

import { CANONICAL_KEY_NAMES } from "../protocol/keys.ts";
import type { Platform } from "./platform.ts";

const BY_CODE: Readonly<Record<string, string>> = {
  Backspace: "Backspace",
  Tab: "Tab",
  Enter: "Enter",
  NumpadEnter: "Enter",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
  ControlLeft: "Control",
  ControlRight: "Control",
  AltLeft: "Menu",
  AltRight: "Menu",
  Pause: "Pause",
  CapsLock: "Capital",
  Escape: "Esc",
  Space: "Space",
  PageUp: "PageUp",
  PageDown: "PageDown",
  End: "End",
  Home: "Home",
  ArrowLeft: "Left",
  ArrowUp: "Up",
  ArrowRight: "Right",
  ArrowDown: "Down",
  PrintScreen: "Snapshot",
  Insert: "Insert",
  Delete: "Delete",
  Help: "Help",
  ContextMenu: "Apps",
  NumpadMultiply: "Multiply",
  NumpadAdd: "Add",
  NumpadSubtract: "Subtract",
  NumpadDivide: "Divide",
  NumpadClear: "Clear",
  NumLock: "Numlock",
  ScrollLock: "Scroll",
  Semicolon: ";",
  Equal: "Plus",
  Comma: ",",
  Minus: "-",
  Period: ".",
  Slash: "/",
  Backquote: "`",
  BracketLeft: "[",
  Backslash: "\\",
  BracketRight: "]",
  Quote: "'",
  IntlBackslash: "\\",
  Convert: "Convert",
  NonConvert: "NonConvert",
  KanaMode: "Hangeul",
  Lang1: "Hangeul",
  Lang2: "Hanja",
};

/** A keypad key with Num Lock off sends what its arrow or label says, as on Windows. */
const NUM_LOCK_OFF: Readonly<Record<string, string>> = {
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  Insert: "Insert",
  Delete: "Delete",
  Clear: "Clear",
};

/** What the page reads of a key press. */
export interface KeyPress {
  readonly code: string;
  readonly key: string;
  readonly shift: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly meta: boolean;
}

/** The key's own name in MUSHclient's table, or null when it has none. */
export function keyName(code: string, key: string): string | null {
  let m = /^Key([A-Z])$/.exec(code);
  if (m !== null) return m[1] ?? null;
  m = /^Digit([0-9])$/.exec(code);
  if (m !== null) return m[1] ?? null;
  m = /^F([0-9]{1,2})$/.exec(code);
  if (m !== null) {
    const n = Number(m[1]);
    return n >= 1 && n <= 24 ? `F${n}` : null;
  }
  m = /^Numpad([0-9])$/.exec(code);
  if (m !== null) return /^[0-9]$/.test(key) ? `Numpad${m[1]}` : (NUM_LOCK_OFF[key] ?? null);
  if (code === "NumpadDecimal") return key === "Delete" ? "Delete" : "Decimal";
  return BY_CODE[code] ?? null;
}

/** A key press as MUSHclient names it (`Shift+Ctrl+F5`), or null when it cannot be an accelerator. */
export function acceleratorName(p: KeyPress): string | null {
  if (p.meta) return null;
  const name = keyName(p.code, p.key);
  if (name === null) return null;
  return `${p.shift ? "Shift+" : ""}${p.ctrl ? "Ctrl+" : ""}${p.alt ? "Alt+" : ""}${name}`;
}

/**
 * A key press named for the page's own command keys: as `acceleratorName`,
 * with `Cmd+` after the other modifiers when Command (Meta) is held; null
 * for a key with no name.
 */
export function commandKeyName(p: KeyPress): string | null {
  const name = keyName(p.code, p.key);
  if (name === null) return null;
  return `${p.shift ? "Shift+" : ""}${p.ctrl ? "Ctrl+" : ""}${p.alt ? "Alt+" : ""}${
    p.meta ? "Cmd+" : ""
  }${name}`;
}

/** Every key name the page can produce. */
export const REACHABLE_KEY_NAMES: ReadonlySet<string> = new Set([
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
  ...Array.from({ length: 10 }, (_, i) => `Numpad${i}`),
  "Decimal",
  ...Object.values(BY_CODE),
  ...Object.values(NUM_LOCK_OFF),
]);

/**
 * MUSHclient's key names no key press in a page can produce: mouse buttons
 * (`LButton`, `RButton`, `MButton`), the left and right forms of Shift,
 * Control and Alt (Windows itself sends the plain ones), and keys of old
 * terminals and input methods that no browser reports by a code of its own
 * (`Attn`, `Crsel`, `Exsel`, `Ereof`, `Play`, `Zoom`, `Pa1`, `Noname`,
 * `Oem_clear`, `Execute`, `Print`, `Select`, `Accept`, `Final`, `Junja`,
 * `ModeChange`, `Separator`, `ProcessKey`, `Cancel`, `LWin`, `RWin`, ...).
 * Binding one still succeeds, as on Windows; the player just cannot press it.
 */
export const UNREACHABLE_KEY_NAMES: readonly string[] = CANONICAL_KEY_NAMES.filter(
  (n) => !REACHABLE_KEY_NAMES.has(n),
);

/**
 * Keys with modifiers that browsers or the system reserve for themselves on
 * Windows and Linux, so a page never sees them: new window, new tab, close
 * tab, reopen tab, switch tab, close the program, switch program, full
 * screen. Which a given browser reserves differs; these are the ones known
 * to be reserved by at least one.
 */
const RESERVED_OTHER: readonly string[] = [
  "Ctrl+N",
  "Shift+Ctrl+N",
  "Ctrl+T",
  "Shift+Ctrl+T",
  "Ctrl+W",
  "Shift+Ctrl+W",
  "Ctrl+Tab",
  "Shift+Ctrl+Tab",
  "Ctrl+PageUp",
  "Ctrl+PageDown",
  "Alt+F4",
  "Alt+Tab",
  "Shift+Alt+Tab",
  "Ctrl+Esc",
  "Alt+Esc",
  "Alt+Space",
  "F11",
  "Snapshot",
];

/**
 * The keys reserved on a Mac. A Mac's browsers use Command for their
 * windows and tabs, so Ctrl+N, Ctrl+T and Ctrl+W reach the page there; what
 * a Mac reserves instead: switching tabs (Ctrl+Tab, Ctrl+Page Up and Page
 * Down), Mission Control and the Spaces (Control with the arrows), the input
 * sources (Control+Space, Control+Option+Space), the keyboard navigation keys
 * (Control+F1 to F8) and Show Desktop (F11). Option with a letter or a
 * digit reaches the page; it types a character (see `typesCharacter`).
 */
const RESERVED_MAC: readonly string[] = [
  "Ctrl+Tab",
  "Shift+Ctrl+Tab",
  "Ctrl+PageUp",
  "Ctrl+PageDown",
  "Ctrl+Up",
  "Ctrl+Down",
  "Ctrl+Left",
  "Ctrl+Right",
  "Ctrl+Space",
  "Ctrl+Alt+Space",
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `Ctrl+F${n}`),
  "F11",
];

/** The keys browsers or the system reserve, for each platform. */
export const RESERVED_KEYS: Readonly<Record<Platform, readonly string[]>> = {
  other: RESERVED_OTHER,
  mac: RESERVED_MAC,
};

/** Whether browsers or the system reserve a key on a platform. */
export function isReserved(key: string, platform: Platform = "other"): boolean {
  return RESERVED_KEYS[platform].includes(key);
}

/**
 * Whether a key types a character on this platform: Option (with or without
 * Shift) and a letter or a digit on a Mac, which types a character on every
 * Mac layout (é, ç, €, [ ...). The client's own command and macro keys leave
 * these keys alone, so the player can type those characters; a key a script
 * binds may still take one, as the script's author chose.
 */
export function typesCharacter(key: string, platform: Platform): boolean {
  return platform === "mac" && /^(Shift\+)?Alt\+[A-Z0-9]$/.test(key);
}

/** Whether the player can press a bound key in a page, and if not, why, in words. */
export function reachability(key: string, platform: Platform = "other"): string | null {
  const parts = key.split("+");
  const name = parts.at(-1) ?? "";
  if (name === "") return "a key with no key, only modifiers, cannot be pressed";
  if (!REACHABLE_KEY_NAMES.has(name)) return `no key press in a browser is named ${name}`;
  if (isReserved(key, platform)) return "browsers or the system reserve this key for themselves";
  return null;
}

/** Key names as macOS writes them in its menus, where it writes them otherwise. */
const MAC_KEY_NAMES: Readonly<Record<string, string>> = {
  Up: "↑",
  Down: "↓",
  Left: "←",
  Right: "→",
  Enter: "↩",
  Esc: "⎋",
  Backspace: "⌫",
  Delete: "⌦",
  Tab: "⇥",
  PageUp: "⇞",
  PageDown: "⇟",
  Home: "↖",
  End: "↘",
  Clear: "⌧",
  Plus: "=",
};

/** A key (`Shift+Ctrl+F5`, `Shift+Cmd+G`) as macOS shows it: `⌃⇧F5`, `⇧⌘G`. */
export function macKeyText(key: string): string {
  // The key's own name may itself be "+"-free punctuation such as "," or ".".
  const parts = key.split("+");
  const name = parts.pop() ?? "";
  const has = (m: string): boolean => parts.includes(m);
  return `${has("Ctrl") ? "⌃" : ""}${has("Alt") ? "⌥" : ""}${has("Shift") ? "⇧" : ""}${
    has("Cmd") ? "⌘" : ""
  }${MAC_KEY_NAMES[name] ?? name}`;
}

/** A key as the player reads it on a platform: MUSHclient's form, or the Mac's symbols. */
export function keyText(key: string, platform: Platform): string {
  return platform === "mac" ? macKeyText(key) : key;
}

/** MUSHclient's send-to numbers in words, for the list of bound keys. */
export const SEND_TO_WORDS: readonly string[] = [
  "world",
  "command window",
  "output",
  "status line",
  "new notepad",
  "append to notepad",
  "log file",
  "replace notepad",
  "command queue",
  "variable",
  "execute",
  "speedwalk",
  "script",
  "world (immediate)",
  "script (after omit)",
];
