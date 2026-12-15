// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's Shift+Tab menu in the command window, without the DOM
// (`CSendView::OnCompleteFunction`, sendvw.cpp; `FunctionMenu` and
// `GetSelectedFunction`, functionlist.cpp; `CCompleteWordDlg`):
//
// - The word: with no selection, the letters, digits, `.`, `-` and `_`
//   around the caret (at most 30), lower-cased, with any `world.` taken out;
//   with a selection of fewer than 30 characters, the selection less the
//   spaces at its ends, lower-cased, with `@world.`, `world.` and
//   `$world->` taken out, when what is left is letters and digits only. No
//   word, no menu.
// - The list: the world functions, then (when the world has a Lua script
//   engine) the Lua functions and the constant tables' entries, then the
//   names scripts added with `ShiftTabCompleteItem`; each kept when it
//   starts with the word, case ignored. MUSHclient's list box sorts them; it
//   is drawn sorted here, case ignored. With none, "(no matches)", which
//   cannot be chosen. The first is selected.
// - Choosing one puts it in place of the word (the whole range found, so
//   `world.no` becomes `Note`), and, unless a `(` follows within 30
//   characters past spaces, a space and the function's argument list after
//   it (`( )` for a Lua function, nothing for a table entry or an added
//   name), with the caret just inside the bracket.
//
// The page opens the menu only when a word character is just before the
// caret (or a selection gives a word): with nothing there, Shift+Tab moves
// the focus backwards, as browsers do. Never while the line is masked.

import type { RequestTypes } from "../protocol/requests.ts";
import type { Encoding } from "../protocol/envelope.ts";
import { decodeBytes } from "./text.ts";

const WORD_CHAR = /[A-Za-z0-9._-]/;
const LIMIT = 30;

/** The word the menu filters by, and the range of the line it replaces. */
export interface MenuWord {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

/** `GetSelectedFunction`: the word at the caret or in the selection, or null for none. */
export function selectedFunction(value: string, start: number, end: number): MenuWord | null {
  if (value === "") return null;
  if (start === end) {
    let s = start - 1;
    let word = "";
    while (s >= 0 && word.length < LIMIT && WORD_CHAR.test(value[s] ?? "")) {
      word = value[s] + word;
      s--;
    }
    s++;
    let e = end;
    while (e < value.length && word.length < LIMIT && WORD_CHAR.test(value[e] ?? "")) {
      word += value[e];
      e++;
    }
    word = word.toLowerCase().split("world.").join("");
    return word === "" ? null : { word, start: s, end: e };
  }
  if (!(end > start && end - start < LIMIT)) return null;
  let s = start;
  let e = end;
  while (/\s/.test(value[s] ?? "") && e > s) s++;
  while (/\s/.test(value[e - 1] ?? "") && e - 1 > s) e--;
  const picked = value
    .slice(s, e)
    .toLowerCase()
    .split("@world.")
    .join("")
    .split("world.")
    .join("")
    .split("$world->")
    .join("");
  if (picked === "" || !/^[a-z0-9]+$/.test(picked)) return null;
  return { word: picked, start: s, end: e };
}

/** Whether Shift+Tab opens the menu for this line: a word character just before the caret, or a selection giving a word. */
export function opensMenu(
  value: string,
  start: number,
  end: number,
  masked: boolean,
): MenuWord | null {
  if (masked) return null;
  if (start === end && !WORD_CHAR.test(value[start - 1] ?? "")) return null;
  return selectedFunction(value, start, end);
}

/** One entry of the menu: its name, and what goes after it when chosen. */
export interface MenuItem {
  readonly name: string;
  /** The argument list put after it (`( XML )`, `( )`), or "" for none. */
  readonly args: string;
}

/** The text shown when nothing matches. */
export const NO_MATCHES = "(no matches)";

/** The menu's entries for a word, sorted with case ignored. */
export function menuItems(
  offered: RequestTypes["functionMenu"]["result"],
  word: string,
  encoding: Encoding,
): MenuItem[] {
  const filter = word.toLowerCase().trim();
  const fits = (name: string): boolean => name.toLowerCase().startsWith(filter);
  const out: MenuItem[] = [];
  for (const f of offered.functions) if (fits(f.name)) out.push({ name: f.name, args: f.args });
  const internal = new Map(offered.functions.map((f) => [f.name, f.args] as const));
  if (offered.lua !== null) {
    for (const n of offered.lua.functions) {
      if (fits(n)) out.push({ name: n, args: internal.get(n) ?? "( )" });
    }
    for (const n of offered.lua.tables) if (fits(n)) out.push({ name: n, args: "" });
  }
  const luaFunctions = new Set(offered.lua?.functions ?? []);
  for (const b of offered.extra) {
    const n = decodeBytes(b, encoding);
    if (fits(n)) out.push({ name: n, args: internal.get(n) ?? (luaFunctions.has(n) ? "( )" : "") });
  }
  return out.sort((a, b) => {
    const x = a.name.toLowerCase();
    const y = b.name.toLowerCase();
    return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

/** The line after choosing `item` for the word at `w`: its text and the caret. */
export function chooseItem(
  value: string,
  w: MenuWord,
  item: MenuItem,
): { readonly value: string; readonly caret: number } {
  let line = value.slice(0, w.start) + item.name + value.slice(w.end);
  const at = w.start + item.name.length;
  let e = at;
  let bracket = false;
  while (e < line.length && e < at + LIMIT) {
    const ch = line[e] ?? "";
    if (ch === "(") {
      bracket = true;
      break;
    }
    if (!/\s/.test(ch)) break;
    e++;
  }
  if (bracket || item.args === "") return { value: line, caret: at };
  line = line.slice(0, at) + " " + item.args + line.slice(at);
  return { value: line, caret: at + 2 };
}
