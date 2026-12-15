// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The world's macros: MUSHclient's 69 fixed keys and commands (the function
// keys with Shift and Ctrl, Alt with a letter, and the named commands of the
// game toolbar and the Connection menu), each sending a text in one of three
// ways: replacing the command line, sending at once, or inserting at the
// caret.
//
// Every world starts with MUSHclient's defaults (`setupstrings`, doc.cpp:
// "up", "north" and the other named ones; the function keys empty; every
// type "send now" but the named ones that put a word in the command line),
// and its file's `<macros>` overrides them. MUSHclient saves every macro that
// sends something, defaults included (`Save_Macros_XML`), so the next save
// writes them all.
//
// The page reads and changes them through the options requests, as
// `macro:<name>` (what it sends) and `macro_type:<name>` (0 replace, 1 send
// now, 2 insert), and carries them out itself: the keys are pressed there.

import type { Bytes } from "../protocol/envelope.ts";
import type { MacroDescription } from "./api/loader.ts";
import type { ByteString } from "./api/model.ts";
import { bytes, text } from "./script/bytes.ts";
import { MACRO_NAMES } from "./script/xml/tables.ts";

/** MUSHclient's macro types (`REPLACE_COMMAND`, `SEND_NOW`, `ADD_TO_COMMAND`) as the world file names them. */
export const MACRO_TYPE_NAMES = ["replace", "send_now", "insert"] as const;

export const MACRO_PREFIX = "macro:";
export const MACRO_TYPE_PREFIX = "macro_type:";

/** One macro: its name, its type (0 replace, 1 send now, 2 insert), what it sends. */
export interface Macro {
  readonly name: string;
  readonly type: number;
  readonly send: ByteString;
}

/** MUSHclient's defaults for the named macros (`CMUSHclientDoc::setupstrings`). */
const DEFAULTS: Readonly<Record<string, { readonly send: string; readonly type: number }>> = {
  up: { send: "up", type: 1 },
  down: { send: "down", type: 1 },
  north: { send: "north", type: 1 },
  south: { send: "south", type: 1 },
  east: { send: "east", type: 1 },
  west: { send: "west", type: 1 },
  examine: { send: "examine ", type: 0 },
  look: { send: "look ", type: 0 },
  page: { send: "page ", type: 0 },
  say: { send: "say ", type: 0 },
  whisper: { send: "whisper ", type: 0 },
  doing: { send: "DOING", type: 1 },
  who: { send: "WHO", type: 1 },
  drop: { send: "drop ", type: 0 },
  take: { send: "take ", type: 0 },
  logout: { send: "LOGOUT", type: 1 },
  quit: { send: "QUIT", type: 1 },
};

/** Every macro, in MUSHclient's order: its defaults, with the world file's over them. */
export function macroTable(described: readonly MacroDescription[]): Macro[] {
  const given = new Map(described.map((m) => [m.name, m]));
  return MACRO_NAMES.map((name) => {
    const d = given.get(name);
    if (d !== undefined) {
      const type = MACRO_TYPE_NAMES.indexOf(d.type as (typeof MACRO_TYPE_NAMES)[number]);
      return { name, type: type < 0 ? 0 : type, send: d.send };
    }
    const def = DEFAULTS[name];
    return { name, type: def?.type ?? 1, send: def?.send ?? "" };
  });
}

/** The macros as the world file keeps them: those that send something, in MUSHclient's order. */
export function macroDescriptions(table: readonly Macro[]): MacroDescription[] {
  return table
    .filter((m) => m.send !== "")
    .map((m) => ({
      name: m.name,
      type: MACRO_TYPE_NAMES[m.type] ?? "replace",
      send: m.send,
    }));
}

/** The macros as `getOptions` names them. */
export function macroOptions(table: readonly Macro[]): Record<string, Bytes | number> {
  const out: Record<string, Bytes | number> = {};
  for (const m of table) {
    out[MACRO_PREFIX + m.name] = bytes(m.send);
    out[MACRO_TYPE_PREFIX + m.name] = m.type;
  }
  return out;
}

/** Whether an option name is one of a macro's. */
export function isMacroOption(name: string): boolean {
  return name.startsWith(MACRO_PREFIX) || name.startsWith(MACRO_TYPE_PREFIX);
}

/**
 * The table with one macro option changed, or the reason it cannot be: an
 * unknown macro, a text that is not bytes, a type that is not 0, 1 or 2.
 */
export function changeMacro(
  table: readonly Macro[],
  name: string,
  value: Bytes | number | boolean,
): Macro[] | string {
  const isType = name.startsWith(MACRO_TYPE_PREFIX);
  const macro = name.slice(isType ? MACRO_TYPE_PREFIX.length : MACRO_PREFIX.length);
  const at = table.findIndex((m) => m.name === macro);
  if (at < 0) return `There is no macro ${macro}.`;
  const old = table[at]!;
  let changed: Macro;
  if (isType) {
    if (typeof value !== "number" || ![0, 1, 2].includes(value)) {
      return `${name} must be 0 (replace), 1 (send now) or 2 (insert).`;
    }
    changed = { ...old, type: value };
  } else {
    if (!(value instanceof Uint8Array)) return `${name} must be text.`;
    changed = { ...old, send: text(value) };
  }
  const out = [...table];
  out[at] = changed;
  return out;
}
