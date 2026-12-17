// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// What every new Lua state gets before its script runs, after the VM's own
// start-up: MUSHclient's own Lua additions (the global `check`, which
// MUSHclient defines in every script engine it opens), LuaJIT's library
// extensions (luajit-library.ts), the world object of `GetWorld`
// (functions/worlds.ts), and the replacement modules WebMUSH offers
// under the names plugins `require`.
//
// A replacement module is registered as a loader in Lua's table of preloaded
// modules (`package.preload`), so `require "name"` returns WebMUSH's table
// instead of looking for a file, and a script that lists the preloaded
// modules sees exactly the names registered. Registering puts nothing in
// the state's globals. A function the module does not have yet is present
// and raises a Lua error naming the module and the function.
//
// The registering chunk is run with `VmHost.runSetup`, which hands it the
// table `H` of `native` loaders and `host` functions, so that neither is ever
// in a global or in a table a script can reach.

import type { VmHost, VmState } from "../api/vm.ts";
import { bytes } from "./bytes.ts";
import { LUAJIT_LIBRARY_CHUNK, LUAJIT_LIBRARY_SOURCE } from "./luajit-library.ts";
import { WORLD_OBJECT_CHUNK, WORLD_OBJECT_SOURCE } from "./functions/worlds.ts";
import { FILTERPICKER_CHUNK, FILTERPICKER_SOURCE } from "./functions/filterpicker.ts";

/**
 * `check`, as MUSHclient's script engine defines it when it opens
 * (lua_scripting.cpp, OpenLuaDelayed): raises the description of a result
 * code that is not `eOK`, at the caller's level.
 */
export const CHECK_SOURCE =
  "function check (result)  " +
  "    if result ~= error_code.eOK then" +
  "      error (error_desc [result] or " +
  '             string.format ("Unknown error code: %i", result), 2) end; end';

/** The chunk name MUSHclient gives it. */
export const CHECK_CHUNK = "Check function";

/** A module written in Lua. */
export interface LuaSourceModule {
  /**
   * Lua source of the loader's body: it receives the module name as `...`
   * and returns the module's table. Shipped inside the engine, never a
   * file in the store.
   */
  readonly source: string;
  /** The body also receives the table of private host functions (host-table.ts): `(name, host)`. */
  readonly host?: boolean;
  /** Names of functions the module does not have yet: each raises a named error. */
  readonly unbuilt?: readonly string[];
}

/** A module compiled into the VM. */
export interface NativeModule {
  /** The name the VM knows its loader by (`H.native`); the loader is registered as it is. */
  readonly native: string;
}

/** One replacement module. */
export type ReplacementModule = LuaSourceModule | NativeModule;

/** Replacement modules by the name a script requires. */
export type ReplacementModules = Readonly<Record<string, ReplacementModule>>;

/** A Lua string literal for an ASCII-safe name or source. */
function quote(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i) & 0xff;
    out +=
      c >= 0x20 && c < 0x7f && c !== 0x22 && c !== 0x5c
        ? String.fromCharCode(c)
        : `\\${String(c).padStart(3, "0")}`;
  }
  return out + '"';
}

/** The Lua that registers `modules` in `package.preload`: a set-up chunk (`VmHost.runSetup`). */
export function preloadSource(modules: ReplacementModules): string {
  const parts: string[] = [];
  for (const [name, m] of Object.entries(modules)) {
    if ("native" in m) {
      parts.push(
        `do\n` +
          `  local f = H.native[${quote(m.native)}]\n` +
          `  if f == nil then error(${quote(`the VM has no compiled module "${m.native}" (replacement module "${name}")`)}, 0) end\n` +
          `  package.preload[${quote(name)}] = f\n` +
          `end`,
      );
      continue;
    }
    const unbuilt = (m.unbuilt ?? [])
      .map(
        (f) =>
          `  if t[${quote(f)}] == nil then t[${quote(f)}] = function () ` +
          `error(${quote(`${name}.${f} is not implemented in WebMUSH yet`)}, 2) end end`,
      )
      .join("\n");
    const call = m.host === true ? "((...), host)" : "(...)";
    parts.push(
      `do\n` +
        (m.host === true ? "  local host = H.host\n" : "") +
        `  package.preload[${quote(name)}] = function (...)\n` +
        `    local t = assert(loadstring(${quote(m.source)}, ${quote("=" + name)}))${call}\n` +
        `    if type(t) ~= "table" then t = {} end\n${unbuilt}\n    return t\n  end\n` +
        `end`,
    );
  }
  return parts.length === 0 ? "" : `local H = ...\n${parts.join("\n")}`;
}

// ------------------------------------------------------------------ package

/** Where MUSHclient is installed in the store, unless a session says otherwise. */
export const DEFAULT_PROGRAM_FOLDER = "C:\\MUSHclient\\";

/**
 * The module search paths a MUSHclient state starts with. MUSHclient opens
 * Lua's libraries with `luaL_openlibs` and never sets `package.path` itself,
 * so a state has the Lua build's Windows default, in which `!` stands for
 * the program's folder (without its trailing backslash). The build the
 * Aardwolf package ships, recorded on Windows, has `.\?.lua;!\lua\?.lua;
 * !\lua\?\init.lua;` and `.\?.dll;!\?.dll;!\loadall.dll`; WebMUSH follows that
 * build. No `LUA_PATH` or `LUA_CPATH` environment variable exists in a page.
 */
export function packagePaths(program: string): { path: string; cpath: string } {
  const exe = program.endsWith("\\") || program.endsWith("/") ? program.slice(0, -1) : program;
  return {
    path: `.\\?.lua;${exe}\\lua\\?.lua;${exe}\\lua\\?\\init.lua;`,
    cpath: `.\\?.dll;${exe}\\?.dll;${exe}\\loadall.dll`,
  };
}

/**
 * What Windows' `FormatMessage` gives for ERROR_MOD_NOT_FOUND, the error
 * `LoadLibrary` sets for a DLL it cannot load. A page can load no native
 * library, so every one a script asks for fails this way.
 */
export const MODULE_NOT_FOUND = "The specified module could not be found.\r\n";

/**
 * The Lua that sets the search paths and replaces the three searchers of
 * `package.loaders` that read files, and `package.loadlib`.
 *
 * Lua's searchers (loadlib.c: `findfile`, `loader_Lua`, `loader_C`,
 * `loader_Croot`, `ll_loadlib`) turn the dots of a module name into the
 * build's directory separator. On Windows that is `\`, so `require "a.b"`
 * opens `...\lua\a\b.lua`, and that file name is what the module's chunk is
 * called and what a "module not found" message lists. WebMUSH's Lua is built
 * with `/`, so the searchers are rewritten here, line for line, with `\`.
 * The C searchers find a file as Lua does and then fail as Windows does when
 * the library cannot be loaded; `package.loadlib` always fails that way.
 * Each raises its errors at the level the C function does (no position
 * when called by `require`, the caller's when called from Lua).
 *
 * The searchers also note, in the state's registry (out of scripts' sight),
 * each module they searched for and every file name they tried, and whether
 * one was there (`MODULE_SEARCHES_SOURCE` reads and clears the note): so a
 * module that was found nowhere is reported once by its name, and the file
 * names tried for it are not reported as files the script asked for.
 */
export function packageSource(program: string): string {
  const { path, cpath } = packagePaths(program);
  return `do
local package, type, tostring, select, error = package, type, tostring, select, error
local gsub, find, sub, gmatch, format = string.gsub, string.find, string.sub, string.gmatch, string.format
local open, loadfile = io.open, loadfile
local searches, order = {}, {}
if type(debug) == "table" and type(debug.getregistry) == "function" then
  debug.getregistry()[${quote(MODULE_SEARCHES_KEY)}] = { searches = searches, order = order }
end
local function search_of (name, fresh)
  local s = searches[name]
  if s == nil or fresh then
    s = { paths = {}, found = false }
    searches[name] = s
    order[#order + 1] = name
  end
  return s
end
package.path = ${quote(path)}
package.cpath = ${quote(cpath)}
local NOT_FOUND = ${quote(MODULE_NOT_FOUND)}
local function checkstring (n, ...)
  local v = (...)
  if type(v) == "number" then return tostring(v) end
  if type(v) ~= "string" then
    local got = select("#", ...) == 0 and "no value" or type(v)
    error(format("bad argument #%d to '%s' (string expected, got %s)", 1, n, got), 3)
  end
  return v
end
local function readable (filename)
  local f = open(filename, "r")
  if f == nil then return false end
  f:close()
  return true
end
local function findfile (name, pname, rec)
  name = gsub(name, "%.", "\\\\")
  local p = package[pname]
  if type(p) == "number" then p = tostring(p) end
  if type(p) ~= "string" then error(format("'package.%s' must be a string", pname), 3) end
  local msg = ""
  for template in gmatch(p, "[^;]+") do
    local filename = gsub(template, "%?", function () return name end)
    if #rec.paths < 64 then rec.paths[#rec.paths + 1] = filename end
    if readable(filename) then
      rec.found = true
      return filename
    end
    msg = msg .. format("\\n\\tno file '%s'", filename)
  end
  return nil, msg
end
local function loaderror (name, filename, why)
  error(format("error loading module '%s' from file '%s':\\n\\t%s", name, filename, why), 3)
end
local function loader_Lua (...)
  local name = checkstring("?", ...)
  local filename, msg = findfile(name, "path", search_of(name, true))
  if filename == nil then return msg end
  local f, why = loadfile(filename)
  if f == nil then loaderror(name, filename, why) end
  return f
end
local function loader_C (...)
  local name = checkstring("?", ...)
  local filename, msg = findfile(name, "cpath", search_of(name, false))
  if filename == nil then return msg end
  loaderror(name, filename, NOT_FOUND)
end
local function loader_Croot (...)
  local name = checkstring("?", ...)
  local p = find(name, ".", 1, true)
  if p == nil then return end
  local filename, msg = findfile(sub(name, 1, p - 1), "cpath", search_of(name, false))
  if filename == nil then return msg end
  loaderror(name, filename, NOT_FOUND)
end
local loaders = package.loaders
loaders[2], loaders[3], loaders[4] = loader_Lua, loader_C, loader_Croot
package.loadlib = function (...)
  checkstring("loadlib", ...)
  local n = select("#", ...)
  local init = select(2, ...)
  if type(init) ~= "string" and type(init) ~= "number" then
    error(format("bad argument #2 to 'loadlib' (string expected, got %s)",
      n < 2 and "no value" or type(init)), 2)
  end
  return nil, NOT_FOUND, "open"
end
end`;
}

/** Where the searchers keep their note of module searches, in the state's registry. */
export const MODULE_SEARCHES_KEY = "webmush.module.searches";

/**
 * Lua that reads the searchers' note in a state and clears it: one line per
 * file name tried (`P<tab>name`) and, for each module found nowhere and not
 * loaded since (a script's own searcher may have found it), one line
 * `M<tab>module<tab>first file name tried`. An empty string when there is no
 * note (a state whose script took the debug library away).
 */
export const MODULE_SEARCHES_SOURCE = `local d = debug
if type(d) ~= "table" or type(d.getregistry) ~= "function" then return "" end
local r = d.getregistry()[${quote(MODULE_SEARCHES_KEY)}]
if type(r) ~= "table" then return "" end
local out, seen = {}, {}
for _, name in ipairs(r.order) do
  if not seen[name] then
    seen[name] = true
    local s = r.searches[name]
    for _, p in ipairs(s.paths) do out[#out + 1] = "P\\t" .. p end
    if not s.found and package.loaded[name] == nil then
      out[#out + 1] = "M\\t" .. name .. "\\t" .. (s.paths[1] or "")
    end
  end
end
for k in pairs(r.searches) do r.searches[k] = nil end
for i = #r.order, 1, -1 do r.order[i] = nil end
return table.concat(out, "\\n")`;

/** Options for preparing a state. */
export interface PrepareOptions {
  /** The program's folder with its trailing backslash (default `C:\MUSHclient\`). */
  readonly program?: string;
}

function setPackage(host: VmHost, state: VmState, program: string): void {
  const pkg = host.run(state, bytes(packageSource(program)), bytes("=preload"));
  if (pkg.kind !== "ok") throw new Error(`the module paths were not set (${pkg.kind})`);
}

function registerModules(host: VmHost, state: VmState, modules: ReplacementModules): void {
  const source = preloadSource(modules);
  if (source === "") return;
  const r = host.runSetup(state, bytes(source), bytes("=preload"));
  if (r.kind !== "ok") throw new Error(`the replacement modules did not register (${r.kind})`);
}

/**
 * Prepares a new state: the module search paths and searchers, `check`,
 * LuaJIT's library extensions (luajit-library.ts), the world object
 * (functions/worlds.ts), then the replacement
 * modules. Throws if any fails to run (a fault in
 * WebMUSH, not in a script).
 */
export function prepareState(
  host: VmHost,
  state: VmState,
  modules: ReplacementModules,
  options: PrepareOptions = {},
): void {
  setPackage(host, state, options.program ?? DEFAULT_PROGRAM_FOLDER);
  const check = host.run(state, bytes(CHECK_SOURCE), bytes(CHECK_CHUNK));
  if (check.kind !== "ok") throw new Error(`the check function did not load (${check.kind})`);
  const luajit = host.run(state, bytes(LUAJIT_LIBRARY_SOURCE), bytes(LUAJIT_LIBRARY_CHUNK));
  if (luajit.kind !== "ok") {
    throw new Error(`LuaJIT's library extensions did not install (${luajit.kind})`);
  }
  const worldObject = host.run(state, bytes(WORLD_OBJECT_SOURCE), bytes(WORLD_OBJECT_CHUNK));
  if (worldObject.kind !== "ok") {
    throw new Error(`the world object did not install (${worldObject.kind})`);
  }
  // utils.filterpicker runs the script's filter functions in Lua (functions/filterpicker.ts).
  const picker = host.run(state, bytes(FILTERPICKER_SOURCE), bytes(FILTERPICKER_CHUNK));
  if (picker.kind !== "ok") throw new Error(`utils.filterpicker did not install (${picker.kind})`);
  registerModules(host, state, modules);
}

/**
 * Prepares the plain state of a thread `llthreads2` started: the module
 * search paths and searchers, then the replacement modules, and nothing
 * else, as MUSHclient adds its own Lua only to the script states it makes.
 */
export function prepareThreadState(
  host: VmHost,
  state: VmState,
  modules: ReplacementModules,
  options: PrepareOptions = {},
): void {
  setPackage(host, state, options.program ?? DEFAULT_PROGRAM_FOLDER);
  registerModules(host, state, modules);
}
