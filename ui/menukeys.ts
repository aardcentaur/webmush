// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The menu bar's keyboard and pointer behaviour as a pure reducer, and the
// keys its commands answer to, without the DOM.
//
// The reducer follows the ARIA menubar pattern: one top menu holds the
// roving focus; Left and Right move across the bar (wrapping), opening the
// neighbour when a menu is open; Down, Enter and Space open a menu at its
// first item and Up at its last; inside a menu Up and Down move (wrapping),
// Home and End go to the first and last item, Right opens a submenu or moves
// to the next menu, Left closes a submenu or moves to the previous menu,
// Escape closes one level, Tab closes everything. Disabled items take the
// focus, as the pattern recommends, but never run. Absent items are never
// in the lists it walks: it walks the menu bar as shown (`shownMenuBar`).
//
// A typed character acts as in a Windows menu: an item whose mnemonic it is
// runs at once (a submenu opens) when it is the only one; with several, the
// focus moves to the next of them; with none, the focus moves to the next
// item whose text starts with it. Alt with a menu's mnemonic opens that
// menu; F10 puts the focus on the bar with no menu open.
//
// On a narrow page the top menus are drawn as one vertical list (a menu of
// menus). There Up and Down move between the top menus, Right, Enter and
// Space open one at its first item, and inside a menu Left and Escape go
// back to the list; Right opens a submenu and does nothing else.

import type { CommandId } from "./commands.ts";
import { commandOf } from "./commands.ts";
import type { MenuInput, ShownEntry, ShownMenu } from "./menus.ts";
import { menuCommands, menuItemState } from "./menus.ts";
import { isReserved, macKeyText, typesCharacter } from "./keys.ts";
import type { Platform } from "./platform.ts";

/** Where the menu bar's focus is. */
export interface MenuKeyState {
  /** The bar has the keyboard focus (a menu may or may not be open). */
  readonly focused: boolean;
  /** The top menu with the roving focus, by its index in the bar. */
  readonly top: number;
  /** The top menu is open. */
  readonly open: boolean;
  /** The active entry of the open menu, by its index in its entries; null for none. */
  readonly item: number | null;
  /** The active entry's submenu is open. */
  readonly subOpen: boolean;
  /** The active entry of the open submenu, by its index in its entries; null for none. */
  readonly subItem: number | null;
}

export const MENU_CLOSED: MenuKeyState = {
  focused: false,
  top: 0,
  open: false,
  item: null,
  subOpen: false,
  subItem: null,
};

export type MenuKey =
  | "ArrowLeft"
  | "ArrowRight"
  | "ArrowUp"
  | "ArrowDown"
  | "Home"
  | "End"
  | "Enter"
  | " "
  | "Escape"
  | "Tab";

/** What happened. Paths index the entries of the menu bar as shown. */
export type MenuKeyEvent =
  | { readonly type: "key"; readonly key: MenuKey }
  /** A printable character typed while the bar has the focus. */
  | { readonly type: "char"; readonly char: string }
  /** Alt with a character, from anywhere on the page. */
  | { readonly type: "alt"; readonly char: string }
  | { readonly type: "f10" }
  /** A top menu clicked: opens it, or closes it when it is open. */
  | { readonly type: "pointerTop"; readonly top: number }
  /** The pointer over a top menu: moves there while a menu is open. */
  | { readonly type: "hoverTop"; readonly top: number }
  /** The pointer over an entry of the open menu (`sub` for one in its open submenu). */
  | { readonly type: "hoverItem"; readonly item: number; readonly sub?: number }
  /** An entry clicked. */
  | { readonly type: "pointerItem"; readonly item: number; readonly sub?: number }
  /** The focus left the bar, or a click landed outside it. */
  | { readonly type: "blur" };

export interface MenuKeyResult {
  readonly state: MenuKeyState;
  /** A command to run (the menus are closed first). */
  readonly run?: CommandId;
  /** The bar let the focus go: put it back where it was before the bar took it. */
  readonly restoreFocus?: boolean;
  /** The event was the bar's: the DOM should prevent the browser's default. */
  readonly handled: boolean;
}

/** The indices of an entry list's items and submenus (separators are never walked). */
function walkable(entries: readonly ShownEntry[]): number[] {
  const out: number[] = [];
  entries.forEach((e, i) => {
    if (e.kind !== "separator") out.push(i);
  });
  return out;
}

/** The next walkable index after `from` (or before, with step -1), wrapping. */
function step(entries: readonly ShownEntry[], from: number | null, by: 1 | -1): number | null {
  const w = walkable(entries);
  if (w.length === 0) return null;
  if (from === null) return by === 1 ? (w[0] ?? null) : (w[w.length - 1] ?? null);
  const at = w.indexOf(from);
  if (at === -1) return w[0] ?? null;
  return w[(at + by + w.length) % w.length] ?? null;
}

const first = (entries: readonly ShownEntry[]): number | null => step(entries, null, 1);
const last = (entries: readonly ShownEntry[]): number | null => step(entries, null, -1);

/** The submenu at an index of a list, or null. */
function submenuAt(entries: readonly ShownEntry[], i: number | null): readonly ShownEntry[] | null {
  if (i === null) return null;
  const e = entries[i];
  return e !== undefined && e.kind === "submenu" ? e.entries : null;
}

function wrapTop(bar: readonly ShownMenu[], top: number): number {
  const n = bar.length;
  return n === 0 ? 0 : ((top % n) + n) % n;
}

/** A state with the given top menu open at an item. */
function openAt(
  bar: readonly ShownMenu[],
  top: number,
  at: "first" | "last" | "none",
): MenuKeyState {
  const t = wrapTop(bar, top);
  const entries = bar[t]?.entries ?? [];
  const item = at === "first" ? first(entries) : at === "last" ? last(entries) : null;
  return { focused: true, top: t, open: true, item, subOpen: false, subItem: null };
}

function onBar(top: number): MenuKeyState {
  return { focused: true, top, open: false, item: null, subOpen: false, subItem: null };
}

const exit = (s: MenuKeyState): MenuKeyResult => ({
  state: { ...MENU_CLOSED, top: s.top },
  restoreFocus: true,
  handled: true,
});

/** Keeps a state within the bar as shown (items may have gone since it was made). */
export function clampState(s: MenuKeyState, bar: readonly ShownMenu[]): MenuKeyState {
  if (bar.length === 0) return MENU_CLOSED;
  const top = wrapTop(bar, s.top);
  if (!s.open) return { ...s, top, item: null, subOpen: false, subItem: null };
  const entries = bar[top]?.entries ?? [];
  const item =
    s.item !== null && entries[s.item] !== undefined && entries[s.item]?.kind !== "separator"
      ? s.item
      : null;
  const sub = submenuAt(entries, item);
  const subOpen = s.subOpen && sub !== null;
  const subItem =
    subOpen &&
    s.subItem !== null &&
    sub?.[s.subItem] !== undefined &&
    sub[s.subItem]?.kind !== "separator"
      ? s.subItem
      : null;
  return { ...s, top, item, subOpen, subItem };
}

/** Choosing an entry: an enabled item runs, a submenu opens, a disabled item does nothing. */
function choose(
  s: MenuKeyState,
  entries: readonly ShownEntry[],
  i: number,
  inSub: boolean,
): MenuKeyResult {
  const e = entries[i];
  if (e === undefined || e.kind === "separator") return { state: s, handled: true };
  if (e.kind === "submenu") {
    return {
      state: { ...s, item: i, subOpen: true, subItem: first(e.entries) },
      handled: true,
    };
  }
  const focusedHere = inSub ? { ...s, subItem: i } : { ...s, item: i };
  if (!e.enabled) return { state: focusedHere, handled: true };
  return { ...exit(s), run: e.command };
}

/** Matching a typed character in a list: mnemonics first, then first letters. */
function typed(
  s: MenuKeyState,
  entries: readonly ShownEntry[],
  current: number | null,
  ch: string,
  inSub: boolean,
): MenuKeyResult {
  const c = ch.toLowerCase();
  const w = walkable(entries);
  const byMnemonic = w.filter((i) => {
    const e = entries[i];
    return e !== undefined && e.kind !== "separator" && e.mnemonic === c;
  });
  const focus = (i: number): MenuKeyResult => ({
    state: inSub ? { ...s, subItem: i } : { ...s, item: i, subOpen: false, subItem: null },
    handled: true,
  });
  const after = (list: number[]): number | undefined =>
    list.find((i) => current === null || i > current) ?? list[0];
  if (byMnemonic.length === 1) return choose(s, entries, byMnemonic[0] ?? 0, inSub);
  if (byMnemonic.length > 1) return focus(after(byMnemonic) ?? 0);
  const byLetter = w.filter((i) => {
    const e = entries[i];
    return e !== undefined && e.kind !== "separator" && e.text.toLowerCase().startsWith(c);
  });
  const next = after(byLetter);
  return next === undefined ? { state: s, handled: true } : focus(next);
}

/** The top menu a character names: by mnemonic, then by first letter; -1 for none. */
function topFor(bar: readonly ShownMenu[], ch: string, from: number): number {
  const c = ch.toLowerCase();
  const m = bar.findIndex((t) => t.mnemonic === c);
  if (m !== -1) return m;
  for (let k = 1; k <= bar.length; k++) {
    const i = (from + k) % bar.length;
    if (bar[i]?.text.toLowerCase().startsWith(c)) return i;
  }
  return -1;
}

/** How the top menus are laid out: across a bar, or down a list on a narrow page. */
export type MenuOrientation = "horizontal" | "vertical";

/** The menu bar's answer to an event. */
export function menuKey(
  state: MenuKeyState,
  event: MenuKeyEvent,
  bar: readonly ShownMenu[],
  orientation: MenuOrientation = "horizontal",
): MenuKeyResult {
  const s = clampState(state, bar);
  const unhandled: MenuKeyResult = { state: s, handled: false };
  switch (event.type) {
    case "blur":
      return { state: { ...MENU_CLOSED, top: s.top }, handled: false };
    case "f10":
      return s.focused ? exit(s) : { state: onBar(s.top), handled: true };
    case "alt": {
      const t = bar.findIndex((m) => m.mnemonic === event.char.toLowerCase());
      if (t === -1) return unhandled;
      return { state: openAt(bar, t, "first"), handled: true };
    }
    case "pointerTop":
      if (s.open && s.top === event.top) return { state: onBar(s.top), handled: true };
      return { state: openAt(bar, event.top, "none"), handled: true };
    case "hoverTop":
      if (!s.open || s.top === event.top) return { state: s, handled: false };
      return { state: openAt(bar, event.top, "none"), handled: false };
    case "hoverItem":
    case "pointerItem": {
      if (!s.open) return unhandled;
      const entries = bar[s.top]?.entries ?? [];
      const e = entries[event.item];
      if (e === undefined || e.kind === "separator") return unhandled;
      if (event.sub === undefined) {
        if (e.kind === "submenu") {
          // Pointing at a submenu opens it; clicking it toggles it.
          const opened =
            event.type === "pointerItem" ? !(s.subOpen && s.item === event.item) : true;
          return {
            state: { ...s, item: event.item, subOpen: opened, subItem: null },
            handled: event.type === "pointerItem",
          };
        }
        if (event.type === "hoverItem") {
          return {
            state: { ...s, item: event.item, subOpen: false, subItem: null },
            handled: false,
          };
        }
        return choose(s, entries, event.item, false);
      }
      if (e.kind !== "submenu") return unhandled;
      const inner = e.entries[event.sub];
      if (inner === undefined || inner.kind === "separator") return unhandled;
      const here = { ...s, item: event.item, subOpen: true, subItem: event.sub };
      if (event.type === "hoverItem") return { state: here, handled: false };
      return choose(here, e.entries, event.sub, true);
    }
    case "char": {
      if (!s.focused) return unhandled;
      if (!s.open) {
        const t = topFor(bar, event.char, s.top);
        if (t === -1) return { state: s, handled: true };
        return { state: openAt(bar, t, "first"), handled: true };
      }
      const entries = bar[s.top]?.entries ?? [];
      const sub = s.subOpen ? submenuAt(entries, s.item) : null;
      if (sub !== null) return typed(s, sub, s.subItem, event.char, true);
      return typed(s, entries, s.item, event.char, false);
    }
    case "key":
      if (!s.focused && !s.open) return unhandled;
      return keyed(s, event.key, bar, orientation === "vertical");
  }
}

function keyed(
  s: MenuKeyState,
  key: MenuKey,
  bar: readonly ShownMenu[],
  vertical: boolean,
): MenuKeyResult {
  const done = (state: MenuKeyState): MenuKeyResult => ({ state, handled: true });
  // Tab closes everything and lets the browser move the focus on.
  if (key === "Tab") return { state: { ...MENU_CLOSED, top: s.top }, handled: false };
  if (vertical) {
    const v = verticalKey(s, key, bar);
    if (v !== null) return done(v);
  }
  if (!s.open) {
    switch (key) {
      case "ArrowLeft":
        return done(onBar(wrapTop(bar, s.top - 1)));
      case "ArrowRight":
        return done(onBar(wrapTop(bar, s.top + 1)));
      case "Home":
        return done(onBar(0));
      case "End":
        return done(onBar(wrapTop(bar, bar.length - 1)));
      case "ArrowDown":
      case "Enter":
      case " ":
        return done(openAt(bar, s.top, "first"));
      case "ArrowUp":
        return done(openAt(bar, s.top, "last"));
      case "Escape":
        return exit(s);
    }
  }
  const entries = bar[s.top]?.entries ?? [];
  const sub = s.subOpen ? submenuAt(entries, s.item) : null;
  if (sub !== null) {
    switch (key) {
      case "ArrowDown":
        return done({ ...s, subItem: step(sub, s.subItem, 1) });
      case "ArrowUp":
        return done({ ...s, subItem: step(sub, s.subItem, -1) });
      case "Home":
        return done({ ...s, subItem: first(sub) });
      case "End":
        return done({ ...s, subItem: last(sub) });
      case "ArrowLeft":
      case "Escape":
        return done({ ...s, subOpen: false, subItem: null });
      case "ArrowRight":
        return done(openAt(bar, s.top + 1, "first"));
      case "Enter":
      case " ":
        return s.subItem === null ? done(s) : choose(s, sub, s.subItem, true);
    }
  }
  switch (key) {
    case "ArrowDown":
      return done({ ...s, item: step(entries, s.item, 1), subOpen: false, subItem: null });
    case "ArrowUp":
      return done({ ...s, item: step(entries, s.item, -1), subOpen: false, subItem: null });
    case "Home":
      return done({ ...s, item: first(entries), subOpen: false, subItem: null });
    case "End":
      return done({ ...s, item: last(entries), subOpen: false, subItem: null });
    case "ArrowRight": {
      const inner = submenuAt(entries, s.item);
      if (inner !== null) return done({ ...s, subOpen: true, subItem: first(inner) });
      return done(openAt(bar, s.top + 1, "first"));
    }
    case "ArrowLeft":
      return done(openAt(bar, s.top - 1, "first"));
    case "Escape":
      return done(onBar(s.top));
    case "Enter":
    case " ":
      return s.item === null ? done(s) : choose(s, entries, s.item, false);
  }
  return done(s);
}

/**
 * The keys that act differently when the top menus are a vertical list;
 * null for a key that acts as on a bar.
 */
function verticalKey(
  s: MenuKeyState,
  key: MenuKey,
  bar: readonly ShownMenu[],
): MenuKeyState | null {
  if (!s.open) {
    switch (key) {
      case "ArrowUp":
        return onBar(wrapTop(bar, s.top - 1));
      case "ArrowDown":
        return onBar(wrapTop(bar, s.top + 1));
      case "ArrowRight":
        return openAt(bar, s.top, "first");
      case "ArrowLeft":
        return s;
      default:
        return null;
    }
  }
  const entries = bar[s.top]?.entries ?? [];
  const sub = s.subOpen ? submenuAt(entries, s.item) : null;
  if (sub !== null) return key === "ArrowRight" ? s : null;
  switch (key) {
    case "ArrowRight":
      return submenuAt(entries, s.item) === null ? s : null;
    case "ArrowLeft":
      return onBar(s.top);
    default:
      return null;
  }
}

// --- Accelerators ------------------------------------------------------------------------

/**
 * Whether Alt with a menu's mnemonic opens that menu: as in MUSHclient on
 * Windows and Linux; never on a Mac, where Option with a letter types a
 * character (é, ç, €, ...) and Mac menus have no such letters. F10 and the
 * Menu button still reach the menu bar there.
 */
export function altOpensMenus(platform: Platform): boolean {
  return platform !== "mac";
}

/**
 * A menu label split around its mnemonic letter, for drawing it underlined:
 * the text before, the letter, the text after. Null where nothing is
 * underlined: a Mac's menus draw no underlined letters (and the letter still
 * works in an open menu), and a label without a mnemonic has none to mark.
 */
export function underlinedLabel(
  text: string,
  index: number,
  platform: Platform,
): [string, string, string] | null {
  if (!altOpensMenus(platform) || index < 0 || index >= text.length) return null;
  return [text.slice(0, index), text.slice(index, index + 1), text.slice(index + 1)];
}

/**
 * A key as MUSHclient's menu writes it (`Ctrl+Alt+Shift+K`) named as a key
 * press is named here (keys.ts: `Shift+`, `Ctrl+`, `Alt+` in that order,
 * then the key's name).
 */
export function acceleratorKey(text: string): string {
  const parts = text.split("+");
  const name = parts.pop() ?? "";
  const has = (m: string): boolean => parts.includes(m);
  return `${has("Shift") ? "Shift+" : ""}${has("Ctrl") ? "Ctrl+" : ""}${
    has("Alt") ? "Alt+" : ""
  }${name}`;
}

/**
 * Keys a menu shows that its command never takes here, with the reason:
 * the browser's own editing in the input line, and keys the page already
 * handles itself (the input line's history keys, the output's paging and
 * scrolling, moving the focus).
 */
export const NOT_TAKEN: Readonly<Record<string, string>> = {
  "Ctrl+Z": "the browser's own undo in the input line",
  "Ctrl+X": "the browser's own cut",
  "Ctrl+C": "the browser's own copy",
  "Ctrl+V": "the browser's own paste",
  "Ctrl+A": "the browser's own select all",
  Tab: "moves the focus, and completes a word in the input line",
  PageUp: "the input line pages the output itself",
  PageDown: "the input line pages the output itself",
  "Alt+Up": "the input line's history key",
  "Alt+Down": "the input line's history key",
  "Ctrl+Home": "the browser moves the caret or scrolls the page",
  "Ctrl+End": "the browser moves the caret or scrolls the page",
  "Ctrl+Up": "the browser moves the caret",
  "Ctrl+Down": "the browser moves the caret",
};

/**
 * The same on a Mac, where the browser's editing keys are Command's; the
 * Control forms are left alone too (on a Mac Control+A goes to the start of
 * the line, Control+Z does nothing).
 */
const NOT_TAKEN_MAC: Readonly<Record<string, string>> = {
  ...NOT_TAKEN,
  "Cmd+Z": "the browser's own undo in the input line",
  "Cmd+X": "the browser's own cut",
  "Cmd+C": "the browser's own copy",
  "Cmd+V": "the browser's own paste",
  "Cmd+A": "the browser's own select all",
};

/** The keys left out, for each platform. */
export const NOT_TAKEN_KEYS: Readonly<Record<Platform, Readonly<Record<string, string>>>> = {
  other: NOT_TAKEN,
  mac: NOT_TAKEN_MAC,
};

/**
 * Control keys MUSHclient's menus show that are a Mac text field's own:
 * forward one character (F), delete to the end of the line (K), the end of
 * the line (E), back one character (B), delete forward (D), delete back (H).
 */
const MAC_TEXT_KEYS: readonly string[] = [
  "Ctrl+F",
  "Ctrl+K",
  "Ctrl+E",
  "Ctrl+B",
  "Ctrl+D",
  "Ctrl+H",
];

/**
 * Whether a key of MUSHclient's menus is left alone on a Mac, neither taken
 * nor shown: the text field's Control keys above, every key with both
 * Control and Option, which is VoiceOver's own modifier (with VoiceOver on,
 * those keys never reach the page), and Option with a letter or a digit,
 * which types a character (keys.ts).
 */
export function leftAloneOnMac(key: string): boolean {
  const mods = key.split("+").slice(0, -1);
  return (
    MAC_TEXT_KEYS.includes(key) ||
    (mods.includes("Ctrl") && mods.includes("Alt")) ||
    typesCharacter(key, "mac")
  );
}

/**
 * The Mac's own keys for commands, the first being the one the menus show:
 * the browser's editing keys (which the page leaves to it), and the keys a
 * Mac player presses for Find, Find Again and backwards, Save, Preferences,
 * Connect and the start and end of a document. Debug Packets shows the key
 * of MUSHclient's own table, its menu's key having both Control and Option.
 */
export const MAC_COMMAND_KEYS: Readonly<Partial<Record<CommandId, readonly string[]>>> = {
  Undo: ["Cmd+Z"],
  Cut: ["Cmd+X"],
  Copy: ["Cmd+C"],
  Paste: ["Cmd+V"],
  SelectAll: ["Cmd+A"],
  Find: ["Cmd+F"],
  FindAgain: ["Cmd+G"],
  "page:FindAgainBackwards": ["Shift+Cmd+G"],
  Save: ["Cmd+S"],
  GlobalPreferences: ["Cmd+,"],
  Connect: ["Cmd+K"],
  Start: ["Cmd+Up"],
  End: ["Cmd+Down"],
  DebugIncomingPackets: ["Shift+Ctrl+F11"],
};

/** A command's keys on a platform. */
export interface CommandKeys {
  readonly command: CommandId;
  /** The key the menus show, as the player reads it on the platform; null for none. */
  readonly text: string | null;
  /** Every key named for it, as key presses are named, the one shown first. */
  readonly keys: readonly string[];
}

/**
 * A command's keys: MUSHclient's on Windows and Linux; on a Mac its Mac keys
 * first, then MUSHclient's key unless a Mac reserves it or leaves it alone.
 */
export function commandKeysOf(command: CommandId, platform: Platform): CommandKeys {
  const text = commandOf(command).accelerator;
  const own = text === null ? null : acceleratorKey(text);
  if (platform === "other") return { command, text, keys: own === null ? [] : [own] };
  const mac = MAC_COMMAND_KEYS[command] ?? [];
  const keeps =
    own !== null && !leftAloneOnMac(own) && !isReserved(own, "mac") && !mac.includes(own);
  const keys = keeps ? [...mac, own] : [...mac];
  const shown = keys[0];
  return { command, text: shown === undefined ? null : macKeyText(shown), keys };
}

/** A menu command's accelerator: MUSHclient's text and the key named as a key press. */
export interface MenuAccelerator {
  readonly command: CommandId;
  /** As the menu shows it. */
  readonly text: string;
  /** As keys.ts names a key press. */
  readonly key: string;
}

/** Every accelerator MUSHclient's menu bar shows, each command once, in the menu's order. */
export const MENU_ACCELERATORS: readonly MenuAccelerator[] = [...new Set(menuCommands())].flatMap(
  (command) => {
    const text = commandOf(command).accelerator;
    return text === null ? [] : [{ command, text, key: acceleratorKey(text) }];
  },
);

/** The commands with keys on each platform, in the menu's order, then those only on a toolbar. */
const COMMAND_KEYS: Readonly<Record<Platform, readonly CommandKeys[]>> = (() => {
  const ids = [...new Set([...menuCommands(), ...(Object.keys(MAC_COMMAND_KEYS) as CommandId[])])];
  const of = (p: Platform): CommandKeys[] =>
    ids.map((id) => commandKeysOf(id, p)).filter((k) => k.keys.length > 0);
  return { other: of("other"), mac: of("mac") };
})();

/** Every command with a key on a platform, with its keys. */
export function commandKeys(platform: Platform): readonly CommandKeys[] {
  return COMMAND_KEYS[platform];
}

/** The key text a menu item shows on a platform, or null for none. */
export function menuKeyText(command: CommandId, platform: Platform): string | null {
  return commandKeysOf(command, platform).text;
}

/**
 * Keys MUSHclient's accelerator table (`IDR_MUSHCLTYPE`) binds that its
 * menu's text does not show, or shows on another command: Ctrl+G for World
 * Properties, Shift+Ctrl+K for the world toolbar's Connect / Disconnect (the
 * Disconnect item shows it, and it disconnects while connected or
 * connecting, connects otherwise), and Shift+Ctrl+F11 for Debug Packets
 * beside the menu's Ctrl+Alt+F11. A key here is the table's: it replaces any
 * menu item showing the same key.
 */
export const TABLE_ACCELERATORS: readonly { readonly key: string; readonly command: CommandId }[] =
  [
    { key: "Ctrl+G", command: "Preferences" },
    { key: "Shift+Ctrl+K", command: "Connect_Or_Reconnect" },
    { key: "Shift+Ctrl+F11", command: "DebugIncomingPackets" },
  ];

/** Whether the page takes a key as a command's accelerator at all (whatever the state). */
export function takesKey(key: string, platform: Platform = "other"): boolean {
  return (
    NOT_TAKEN_KEYS[platform][key] === undefined &&
    !isReserved(key, platform) &&
    !(platform === "mac" && leftAloneOnMac(key))
  );
}

/** The command a key press runs now, or null: only a present, enabled command claims its key. */
export function commandForKey(
  key: string,
  v: MenuInput,
  platform: Platform = "other",
): CommandId | null {
  if (!takesKey(key, platform)) return null;
  const usable = (id: CommandId): boolean => {
    const s = menuItemState(id, v);
    return s.present && s.enabled;
  };
  const table = TABLE_ACCELERATORS.find((a) => a.key === key);
  if (table !== undefined) return usable(table.command) ? table.command : null;
  // On a Mac Command+G searches forwards and Shift+Command+G backwards, whatever the
  // direction of the last search; the menu's Find Again keeps the last direction.
  if (platform === "mac" && key === "Cmd+G" && usable("page:FindAgainForwards")) {
    return "page:FindAgainForwards";
  }
  for (const a of commandKeys(platform)) {
    if (a.keys.includes(key) && usable(a.command)) return a.command;
  }
  return null;
}

/**
 * Whether a key press stops the running script: Ctrl+. wherever the focus
 * is, on every platform; and on a Mac Command+., the Mac's own stop key,
 * where the page takes its other command keys (`here`).
 */
export function stopsScript(
  p: {
    readonly key: string;
    readonly ctrl: boolean;
    readonly alt: boolean;
    readonly shift: boolean;
    readonly meta: boolean;
  },
  platform: Platform,
  here: boolean,
): boolean {
  if (p.key !== "." || p.alt || p.shift) return false;
  if (p.ctrl && !p.meta) return true;
  return platform === "mac" && p.meta && !p.ctrl && here;
}

/** Key names as keys.ts writes them, where `aria-keyshortcuts` names the key otherwise. */
const ARIA_KEY_NAMES: Readonly<Record<string, string>> = {
  Up: "ArrowUp",
  Down: "ArrowDown",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  Esc: "Escape",
};

/**
 * A key as `aria-keyshortcuts` writes it (`Shift+Control+K`, `Shift+Meta+G`):
 * modifiers by their `KeyboardEvent.key` names, then the key.
 */
export function ariaKeyShortcut(key: string): string {
  const parts = key.split("+");
  const name = parts.pop() ?? "";
  const mods = parts.map((m) => (m === "Ctrl" ? "Control" : m === "Cmd" ? "Meta" : m));
  return [...mods, ARIA_KEY_NAMES[name] ?? name].join("+");
}

/**
 * A menu item's `aria-keyshortcuts` on Windows and Linux: the key it shows,
 * written for assistive technology, when the page takes that key; null when
 * it does not (the browser's own editing keys, keys a browser reserves, keys
 * the page uses otherwise) or the item shows none.
 */
export function itemKeyShortcut(accelerator: string | null): string | null {
  if (accelerator === null) return null;
  const key = acceleratorKey(accelerator);
  return takesKey(key) ? ariaKeyShortcut(key) : null;
}

/**
 * A command's `aria-keyshortcuts` on a platform: every key of its own the
 * page takes, the one shown first, separated by spaces; null for none.
 */
export function commandKeyShortcut(command: CommandId, platform: Platform): string | null {
  const taken = commandKeysOf(command, platform).keys.filter((k) => takesKey(k, platform));
  return taken.length === 0 ? null : taken.map(ariaKeyShortcut).join(" ");
}

/**
 * A button's tooltip on a platform. On a Mac the key MUSHclient writes in
 * brackets after the words is the command's Mac key when it is the
 * command's own, the same key in the Mac's symbols when the page still takes
 * it there, and is dropped with its brackets otherwise.
 */
export function tooltipText(command: CommandId, platform: Platform): string {
  const tip = commandOf(command).tooltip ?? "";
  if (platform === "other") return tip;
  const m = /^(.*) \(([^()]+)\)$/.exec(tip);
  if (m === null) return tip;
  const words = m[1] ?? "";
  const key = acceleratorKey(m[2] ?? "");
  const ownText = commandOf(command).accelerator;
  const shown =
    ownText !== null && acceleratorKey(ownText) === key
      ? menuKeyText(command, "mac")
      : takesKey(key, "mac")
        ? macKeyText(key)
        : null;
  return shown === null ? words : `${words} (${shown})`;
}

/**
 * The present commands whose MUSHclient key a browser or the system
 * reserves on a platform: on Windows and Linux the menu still shows
 * MUSHclient's text for them, though the key never reaches the page.
 */
export function reservedAccelerators(v: MenuInput, platform: Platform = "other"): CommandId[] {
  return MENU_ACCELERATORS.filter(
    (a) => isReserved(a.key, platform) && menuItemState(a.command, v).present,
  ).map((a) => a.command);
}
