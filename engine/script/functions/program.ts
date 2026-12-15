// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The `utils` functions about the program rather than a world
// (lua_utils.cpp): `utils.info` and `utils.colourcube`.
//
// - `utils.info ()`: a table of the program's folders and settings, each
//   answered as `GetInfo` answers the same fact (the current folder 64 and
//   the folder the program started in 68, as the store presents them; the
//   program's folder 66; the default world, state, log and plugin folders
//   57, 85, 58 and 60, relative as MUSHclient's preferences hold them; the
//   locale 70; the fixed-pitch font and its size 71 and 243; the translator
//   file 69). The current folder ends in a backslash, as MUSHclient adds one.
// - `utils.colourcube (which)`: 1 makes the 256-colour table's 6x6x6 cube
//   xterm's (the default), 2 evenly spaced; anything else raises "Unknown
//   option". The table is the program's, so every world's MUD output uses
//   it from its next colour code; lines already shown keep their colours.

import type { WorldArg, WorldContext, WorldImplementation, WorldReturn } from "../../api/world.ts";
import type { LuaTable, LuaValue } from "../../api/vm.ts";
import { setColourCube } from "../../net/colours.ts";
import { bytes } from "../bytes.ts";
import { done, raise, type Registry } from "./common.ts";
import { INFO_FUNCTIONS } from "./info.ts";

/** MUSHclient's own defaults for the fixed-pitch font, when the page has not said its own. */
const FIXED_PITCH_FONT = "FixedSys";
const FIXED_PITCH_FONT_SIZE = 9;

const getInfo = (INFO_FUNCTIONS["world.GetInfo"] as { implementation: WorldImplementation })
  .implementation;

/** `GetInfo (n)` as the calling script would get it; undefined when it raises. */
function info(c: WorldContext, n: number): LuaValue | undefined {
  const r: WorldReturn = getInfo(c, [n]);
  if (r === undefined || Array.isArray(r)) return undefined;
  const v = r as Exclude<WorldReturn, undefined | readonly unknown[]>;
  if (v !== null && typeof v === "object" && "kind" in v && v.kind === "raise") return undefined;
  return v as LuaValue;
}

/** A folder `GetInfo` gives, with the trailing backslash `_getcwd`'s caller adds. */
function folder(v: LuaValue | undefined): Uint8Array {
  const b = v instanceof Uint8Array ? v : new Uint8Array();
  return b.length > 0 && b[b.length - 1] === 0x5c ? b : new Uint8Array([...b, 0x5c]);
}

const asString = (v: LuaValue | undefined, otherwise: string): Uint8Array =>
  v instanceof Uint8Array ? v : bytes(otherwise);

const utilsInfo = done((c) => {
  const entries: [string, LuaValue][] = [
    ["current_directory", folder(info(c, 64))],
    ["app_directory", asString(info(c, 66), "")],
    ["world_files_directory", asString(info(c, 57), "")],
    ["state_files_directory", asString(info(c, 85), "")],
    ["locale", asString(info(c, 70), "EN")],
    ["fixed_pitch_font", asString(info(c, 71), FIXED_PITCH_FONT)],
    [
      "fixed_pitch_font_size",
      typeof info(c, 243) === "number" ? (info(c, 243) as number) : FIXED_PITCH_FONT_SIZE,
    ],
    ["log_files_directory", asString(info(c, 58), "")],
    ["plugins_directory", asString(info(c, 60), "")],
    ["startup_directory", asString(info(c, 68), "")],
    ["translator_file", asString(info(c, 69), "")],
  ];
  const table: LuaTable = {
    kind: "table",
    array: [],
    keyed: entries.map(([k, v]) => [bytes(k), v] as const),
  };
  return table;
});

/** `luaL_checknumber` read into a C `int`: truncated toward zero. */
const toInt = (a: WorldArg): number => Math.trunc(typeof a === "number" ? a : 0);

const colourcube = done((_c, a) => {
  if (!setColourCube(toInt(a[0]))) return raise("Unknown option");
  return undefined;
});

export const PROGRAM_FUNCTIONS: Registry = {
  "utils.info": utilsInfo,
  "utils.colourcube": colourcube,
};
