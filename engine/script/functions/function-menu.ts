// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// What MUSHclient's Shift+Tab menu in the command window offers
// (`CSendView::OnCompleteFunction` calls `FunctionMenu`, functionlist.cpp,
// with the world's extra items and its "functions" flag; the list is
// `CCompleteWordDlg::ReloadList`):
//
// - the world functions (`InternalFunctionsTable`, with their argument
//   lists), unless a script asked for none;
// - when the world has a Lua script engine, the functions of a new Lua
//   state's global table and of its libraries (`string`, `table`, `utils`,
//   ...), and the entries of the constant tables (`sendto.world`,
//   `trigger_flag.Enabled`, ...), as `BuildLuaFunctions` and
//   `BuildLuaTables` (lua_scripting.cpp) list them once for the program, from
//   the first Lua state it makes, before any script runs in it;
// - the names scripts added with `ShiftTabCompleteItem`.
//
// `ShiftTabCompleteItem (Item)` (methods_commands.cpp): an item of 1 to 30
// characters; `<clear>` empties the added names, `<functions>` and
// `<nofunctions>` show or leave out the functions; anything else must be a
// valid name (a letter, then letters, digits, `_`, `-` and `.`), else
// eBadParameter. The names are a set: one of each, in byte order.

import { done, E, type Registry, str } from "./common.ts";

/** One world's Shift+Tab menu settings (MUSHclient keeps them in the world's document). */
export class FunctionMenuItems {
  readonly extra = new Set<string>();
  functions = true;

  /** The added names in byte order, as MUSHclient's `set<string>` holds them. */
  sorted(): string[] {
    return [...this.extra].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
}

/** A name as MUSHclient's `IsValidName` takes it. */
export function validMenuName(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_.-]*$/.test(name);
}

/** The functions of `createFunctionMenuRegistry`, by the name a script sees. */
export const FUNCTION_MENU_FUNCTIONS: readonly string[] = ["ShiftTabCompleteItem"];

/** `ShiftTabCompleteItem`, on one world's items. */
export function createFunctionMenuRegistry(items: FunctionMenuItems): {
  readonly owner: string;
  readonly functions: Registry;
} {
  return {
    owner: "ui",
    functions: {
      "world.ShiftTabCompleteItem": done((_c, a) => {
        const item = str(a[0]);
        if (item.length <= 0 || item.length > 30) return E.BadParameter;
        if (item === "<clear>") items.extra.clear();
        else if (item === "<functions>") items.functions = true;
        else if (item === "<nofunctions>") items.functions = false;
        else {
          if (!validMenuName(item)) return E.BadParameter;
          items.extra.add(item);
        }
        return E.OK;
      }),
    },
  };
}

/**
 * A Lua chunk that lists what `BuildLuaFunctions` and `BuildLuaTables` list:
 * the functions (not starting with `_`) of the global table and of each
 * library table, each prefixed with its table's name (none for the global
 * table), `newproxy` left out as MUSHclient leaves it out; then, after a
 * line holding only `--`, every string or number key of the constant tables
 * with its table's name. One name a line, each list sorted.
 */
export const LUA_NAMES_SOURCE = `
local functions, tables = {}, {}
for _, t in ipairs { "_G", "string", "package", "os", "io", "bc", "progress", "bit", "rex",
  "utils", "table", "math", "debug", "coroutine", "lpeg", "sqlite3" } do
  local tbl = t == "_G" and _G or rawget (_G, t)
  if type (tbl) == "table" then
    for k, v in pairs (tbl) do
      if type (k) == "string" and type (v) == "function" and k:sub (1, 1) ~= "_" then
        local name = t == "_G" and k or (t .. "." .. k)
        if name ~= "newproxy" then functions [name] = true end
      end
    end
  end
end
for _, t in ipairs { "trigger_flag", "alias_flag", "timer_flag", "custom_colour", "error_code",
  "sendto", "miniwin" } do
  local tbl = rawget (_G, t)
  if type (tbl) == "table" then
    for k in pairs (tbl) do
      if type (k) == "string" or type (k) == "number" then tables [t .. "." .. tostring (k)] = true end
    end
  end
end
local function sorted (set)
  local list = {}
  for name in pairs (set) do list [#list + 1] = name end
  table.sort (list)
  return table.concat (list, "\\n")
end
return sorted (functions) .. "\\n--\\n" .. sorted (tables)
`;
