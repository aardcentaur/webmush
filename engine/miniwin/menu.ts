// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// WindowMenu's item string, read as CMiniWindow::Menu reads it
// (miniwindow.cpp line 3587), and the answer turned back into what
// MUSHclient returns.
//
//   [!][~HV]item|item|...
//
// - `!` first: return the chosen item's number instead of its label;
// - `~` and two letters (only when at least three characters follow it):
//   horizontal alignment l, c or r, then vertical t, c or b; any other
//   letter leaves that alignment alone;
// - the rest is split at `|` with spaces, tabs and line ends trimmed from the
//   whole and from each item (StringToVector, Utilities.cpp line 1166);
// - an item that is `-` or empty is a separator; `>label` opens a sub-menu
//   and `<` closes one (ignored at the top level); otherwise leading `+`
//   ticks the item and `^` greys it out, in any order and number;
// - only items that are not greyed out are numbered, from 1, across
//   sub-menus; after the hundredth (MXP_MENU_COUNT) nothing more is added.

import type { MenuEntry } from "../../protocol/ask.ts";

/** MXP_MENU_COUNT (mushview.h): the most items a menu can number. */
export const MENU_ITEMS_MAX = 100;

/** The menu a WindowMenu item string describes. */
export interface ParsedMenu {
  /** `!`: the answer is the item's number as a string. */
  readonly returnNumber: boolean;
  readonly align: {
    readonly horizontal: "left" | "centre" | "right";
    readonly vertical: "top" | "centre" | "bottom";
  };
  /** The entries in order, as bytes. */
  readonly entries: readonly MenuEntry[];
  /** The labels of the numbered items: item n is `labels[n - 1]`. */
  readonly labels: readonly string[];
}

const SPACES = " \t\r\n";
function trim(s: string): string {
  let a = 0,
    b = s.length;
  while (a < b && SPACES.includes(s[a]!)) a++;
  while (b > a && SPACES.includes(s[b - 1]!)) b--;
  return s.slice(a, b);
}

/** StringToVector (s, v, "|") with spaces trimmed. */
function split(s: string): string[] {
  let rest = trim(s);
  const v: string[] = [];
  if (rest === "") return v;
  while (rest !== "" && rest.includes("|")) {
    const i = rest.indexOf("|");
    v.push(trim(rest.slice(0, i)));
    rest = trim(rest.slice(i + 1));
  }
  v.push(rest);
  return v;
}

const bytes = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/**
 * Parses an item string (a byte string). Null when MUSHclient shows no menu
 * for it: empty, or no items after the prefixes.
 */
export function parseMenu(items: string): ParsedMenu | null {
  if (items.length === 0 || items.charCodeAt(0) === 0) return null;
  let p = items;
  let returnNumber = false;
  if (p[0] === "!") {
    returnNumber = true;
    p = p.slice(1);
  }
  let horizontal: "left" | "centre" | "right" = "left";
  let vertical: "top" | "centre" | "bottom" = "top";
  if (p[0] === "~" && p.length > 3) {
    const h = p[1]!.toLowerCase(),
      v = p[2]!.toLowerCase();
    if (h === "c") horizontal = "centre";
    else if (h === "l") horizontal = "left";
    else if (h === "r") horizontal = "right";
    if (v === "c") vertical = "centre";
    else if (v === "b") vertical = "bottom";
    else if (v === "t") vertical = "top";
    p = p.slice(3);
  }
  const v = split(p);
  if (v.length < 1) return null;
  const entries: MenuEntry[] = [];
  const labels: string[] = [];
  let depth = 1;
  for (const item of v) {
    if (item === "-" || item === "") entries.push({ type: "separator" });
    else if (item[0] === ">") {
      entries.push({ type: "submenu", label: bytes(item.slice(1)) });
      depth++;
    } else if (item[0] === "<") {
      if (depth > 1) {
        entries.push({ type: "end" });
        depth--;
      }
    } else {
      let label = item,
        checked = false,
        disabled = false;
      while (label[0] === "+" || label[0] === "^") {
        if (label[0] === "+") checked = true;
        else disabled = true;
        label = label.slice(1);
      }
      entries.push({ type: "item", label: bytes(label), checked, disabled });
      if (!disabled) {
        labels.push(label);
        if (labels.length >= MENU_ITEMS_MAX) break;
      }
    }
  }
  return { returnNumber, align: { horizontal, vertical }, entries, labels };
}

/** What WindowMenu returns for the page's answer: the label, or the number
 * as a string with `!`; empty for no choice or a number out of range. */
export function menuResult(menu: ParsedMenu, chosen: unknown): string {
  if (typeof chosen !== "number" || !Number.isInteger(chosen)) return "";
  if (chosen < 1 || chosen > menu.labels.length) return "";
  return menu.returnNumber ? String(chosen) : menu.labels[chosen - 1]!;
}
