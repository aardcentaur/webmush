// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The functions that find other open worlds (methods_worlds.cpp,
// lua_methods.cpp): `GetWorldList`, `GetWorldIdList`, `GetWorld`,
// `GetWorldById`; and `Open`, which opens another world file.
//
// MUSHclient opens many worlds at once, each in its own window, and these
// let one world's script reach another. WebMUSH shows one world at a time,
// so the lists hold the open world alone, and `GetWorld` finds it by its own
// name (`GetWorldById` by its own ID), compared without regard to case as
// MUSHclient compares them; any other name finds nothing, as a world that is
// not open finds nothing in MUSHclient.
//
// MUSHclient's Lua `GetWorld` returns a userdatum of its own type whose
// `__index` is the world table and whose `__tostring` gives "world": its
// methods are the world functions, which drop the userdatum when it comes
// first (`w:Note ("hi")` notes in that world). The binding returns values,
// not references, so the userdatum is made in Lua: `WORLD_OBJECT_SOURCE`,
// run in every state before its script, wraps `GetWorld` and `GetWorldById`,
// which then return the one world object of that state for the open world
// and nothing otherwise. Called without the wrapper they return true or
// nothing.
//
// `Open` (another world file in a new window) is not built: the page opens
// what the player picks, never a file a script names.

import type { WorldContext } from "../../api/world.ts";
import type { ByteString } from "../../api/model.ts";
import { ctx, done, type Registry, str, stringArray } from "./common.ts";

/** ASCII letters folded to lower case, as `CompareNoCase` compares names here. */
function fold(s: ByteString): ByteString {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function nameOf(c: WorldContext): ByteString {
  return ctx(c).s.core.model.options.getAlpha("name") ?? "";
}

function idOf(c: WorldContext): ByteString {
  return ctx(c).s.core.model.options.getAlpha("id") ?? "";
}

/** The functions about other worlds, by the name a script sees. */
export const WORLD_LIST_FUNCTIONS: Registry = {
  "world.GetWorldList": done((c) => stringArray([nameOf(c)])),
  "world.GetWorldIdList": done((c) => stringArray([idOf(c)])),
  // True for the open world; the state's wrapper turns it into the world object.
  "world.GetWorld": done((c, a) => (fold(str(a[0])) === fold(nameOf(c)) ? true : undefined)),
  "world.GetWorldById": done((c, a) => (fold(str(a[0])) === fold(idOf(c)) ? true : undefined)),
};

/**
 * The world functions MUSHclient's Lua binding runs without `doc (L)`, so a
 * world object passed first stays as their first argument (from
 * MUSHclient's lua_methods.cpp).
 */
export const KEEPS_WORLD_OBJECT: readonly string[] = [
  "GetMainWindowPosition",
  "GetWorld",
  "GetWorldById",
  "StripANSI",
];

/** The chunk name of `WORLD_OBJECT_SOURCE`, which errors inside a world object's methods show. */
export const WORLD_OBJECT_CHUNK = "=world";

/**
 * Lua run in every state before its script: the world object and the
 * wrappers of `GetWorld` and `GetWorldById`. A state without the world
 * table, or without `newproxy`, is left alone.
 */
export const WORLD_OBJECT_SOURCE = `local world, newproxy = world, newproxy
if type(world) ~= "table" or type(newproxy) ~= "function" then return end
local type, select, error, loadstring, format, find = type, select, error, loadstring, string.format, string.find
local getinfo = type(debug) == "table" and debug.getinfo or nil
local keeps = {${KEEPS_WORLD_OBJECT.map((n) => `${n} = true`).join(", ")}}
local object = newproxy(true)
local meta = getmetatable(object)
local methods = {}
meta.__tostring = function () return "world" end
meta.__index = function (_, key)
  local m = methods[key]
  if m ~= nil then return m end
  local f = world[key]
  if type(f) ~= "function" or type(key) ~= "string" or not find(key, "^[%a_][%w_]*$") then
    return f
  end
  local body
  if keeps[key] then
    body = "return function (self, ...) return world.%s (self, ...) end"
  else
    body = "return function (self, ...) if self == object then return world.%s (...) end " ..
      "return world.%s (self, ...) end"
  end
  m = loadstring("local world, object = ... " .. format(body, key, key), "${WORLD_OBJECT_CHUNK}")(world, object)
  methods[key] = m
  return m
end
local function wrap (name, find_world)
  world[name] = function (...)
    local n, id = select("#", ...), ...
    if type(id) ~= "string" and type(id) ~= "number" then
      local called = getinfo and getinfo(1, "n")
      error(format("bad argument #1 to '%s' (string expected, got %s)",
        called and called.name or name, n == 0 and "no value" or type(id)), 2)
    end
    if find_world(...) then return object end
  end
end
wrap("GetWorld", world.GetWorld)
wrap("GetWorldById", world.GetWorldById)`;
