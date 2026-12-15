// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The worker's side of the input line's features that are not typing:
//
// - the input line's font the page is told (`inputFont`): the world's
//   `input_font_*` options, or `SetInputFont`'s until a script next sets one
//   of those options (functions/input-font.ts says why);
// - what the Shift+Tab menu offers (`functionMenu`): the world functions with
//   their argument lists, the Lua names of a new state (listed once, from
//   the first Lua state the engine makes, before any script runs in it, as
//   MUSHclient lists them once for the program), and the names scripts
//   added (functions/function-menu.ts).

import type { InputFontEffect } from "../protocol/input.ts";
import type { RequestTypes } from "../protocol/requests.ts";
import type { VmHost, VmState } from "./api/vm.ts";
import { bytes, text } from "./script/bytes.ts";
import { FUNCTION_ARGUMENTS } from "./script/functions/utilities-tables.ts";
import { type FunctionMenuItems, LUA_NAMES_SOURCE } from "./script/functions/function-menu.ts";
import { INPUT_FONT_OPTIONS, type ScriptInputFont } from "./script/functions/input-font.ts";
import type { FontOptions } from "./worker-fonts.ts";

/** One open world's input font. */
export class WorldInputFont {
  #script: ScriptInputFont | null = null;

  /** `SetInputFont`. */
  setByScript(font: ScriptInputFont): void {
    this.#script = font;
  }

  /** A world option was set, as MUSHclient's `SetOption` remakes the input font. */
  optionSet(name: string): void {
    if (INPUT_FONT_OPTIONS.has(name)) this.#script = null;
  }

  /** The `inputFont` effect: the script's font when one is set, else the options'. */
  effect(o: FontOptions): InputFontEffect {
    const s = this.#script;
    return {
      effect: "inputFont",
      name: bytes(s?.name ?? o.getAlpha("input_font_name") ?? ""),
      points: s?.points ?? o.getNumber("input_font_height") ?? 0,
      weight: s?.weight ?? o.getNumber("input_font_weight") ?? 0,
      italic: s?.italic ?? (o.getNumber("input_font_italic") ?? 0) !== 0,
    };
  }
}

/** The effect as a key, to tell the page only when it changed. */
export function inputFontKey(e: InputFontEffect): string {
  return JSON.stringify([text(e.name), e.points, e.weight, e.italic]);
}

/** The Lua names of a new state: its functions and its constant tables' entries. */
export interface LuaNameLists {
  readonly functions: readonly string[];
  readonly tables: readonly string[];
}

/** The Lua names of a new state, listed once (the first state made). */
export class LuaNames {
  #names: LuaNameLists | null = null;

  get names(): LuaNameLists | null {
    return this.#names;
  }

  /** Run in each new Lua state before its script: the first one is listed. */
  afterState(host: VmHost, state: VmState): void {
    if (this.#names !== null) return;
    try {
      const r = host.run(state, bytes(LUA_NAMES_SOURCE), bytes("=WebMUSH function names"));
      if (r.kind !== "ok") return;
      const v = r.values[0];
      const listed = v instanceof Uint8Array ? text(v) : typeof v === "string" ? v : "";
      const [functions = "", tables = ""] = listed.split("\n--\n");
      const lines = (t: string): string[] => (t === "" ? [] : t.split("\n"));
      this.#names = { functions: lines(functions), tables: lines(tables) };
    } catch {
      // A state that cannot run the listing leaves it for the next one.
    }
  }
}

/** The answer to `functionMenu`. `lua` says whether the world has a Lua script engine. */
export function functionMenu(
  items: FunctionMenuItems,
  luaNames: LuaNameLists | null,
  lua: boolean,
): RequestTypes["functionMenu"]["result"] {
  const on = items.functions;
  return {
    functions: on ? FUNCTION_ARGUMENTS.map(([name, args]) => ({ name, args })) : [],
    lua: lua
      ? {
          functions: on ? [...(luaNames?.functions ?? [])] : [],
          tables: on ? [...(luaNames?.tables ?? [])] : [],
        }
      : null,
    extra: items.sorted().map((n) => bytes(n)),
  };
}
