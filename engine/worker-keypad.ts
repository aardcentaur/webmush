// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The world's numeric keypad: what each of its fifteen keys sends, plain and
// with Ctrl held, thirty strings in all.
//
// Every world starts with MUSHclient's defaults (`setupstrings`, doc.cpp:
// directions on the digits, "look" on 0, the Ctrl keys empty), and its
// file's `<keypad>` overrides them. MUSHclient writes all thirty keys each
// time it saves (`Save_Keypad_XML`), so the next save writes them all.
//
// The page reads and changes them through the options requests, as
// `keypad:<key>` with MUSHclient's key names (`keypad:8`, `keypad:Ctrl+8`),
// and sends them itself: the keys are pressed there.

import type { Bytes } from "../protocol/envelope.ts";
import type { KeyDescription } from "./api/loader.ts";
import { bytes, text } from "./script/bytes.ts";
import { KEYPAD_NAMES } from "./script/xml/tables.ts";

/** The prefix of the keypad strings among the options. */
export const KEYPAD_PREFIX = "keypad:";

/**
 * The keypad's strings when the world file sets none, by MUSHclient's key
 * names (`CMUSHclientDoc::setupstrings`); the Ctrl keys are empty.
 */
export const KEYPAD_DEFAULTS: Readonly<Record<string, string>> = {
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
};

/** Every key, in MUSHclient's order: its default, with the world file's over it. */
export function keypadTable(described: readonly KeyDescription[]): KeyDescription[] {
  const given = new Map(described.map((k) => [k.name, k.send]));
  return KEYPAD_NAMES.map((name) => ({
    name,
    send: given.get(name) ?? KEYPAD_DEFAULTS[name] ?? "",
  }));
}

/** The keypad's strings as `getOptions` names them. */
export function keypadOptions(table: readonly KeyDescription[]): Record<string, Bytes> {
  const out: Record<string, Bytes> = {};
  for (const k of table) out[KEYPAD_PREFIX + k.name] = bytes(k.send);
  return out;
}

/** Whether an option name is one of the keypad's. */
export function isKeypadOption(name: string): boolean {
  return name.startsWith(KEYPAD_PREFIX);
}

/** The table with one key's string changed, or the reason it cannot be: an unknown key, a value that is not text. */
export function changeKeypad(
  table: readonly KeyDescription[],
  name: string,
  value: Bytes | number | boolean,
): KeyDescription[] | string {
  const key = name.slice(KEYPAD_PREFIX.length);
  const at = table.findIndex((k) => k.name === key);
  if (at < 0) return `There is no keypad key ${key}.`;
  if (!(value instanceof Uint8Array)) return `${name} must be text.`;
  const out = [...table];
  out[at] = { name: key, send: text(value) };
  return out;
}
