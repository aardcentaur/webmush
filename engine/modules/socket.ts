// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `socket.core`: the compiled part of LuaSocket, beneath the Lua files a
// MUSHclient install carries (`socket.lua`, `socket\http.lua` and the rest),
// written from LuaSocket's reference manual. A page cannot open sockets, so
// it offers what those files need to load and what works without a network:
//
// - the clock (`gettime`) and a sleep (`sleep`);
// - LuaSocket's exception helpers (`newtry`, `protect`) and `skip`, which
//   the Lua files are built on;
// - the constructors `tcp` and `udp`, and the name lookups `dns.toip` and
//   `dns.tohostname`, which fail with LuaSocket's documented `nil, message`
//   form, as on a machine whose network is unreachable; so `socket.http`'s
//   `request` returns nil and that message instead of raising.
//
// `select` and `dns.gethostname` raise the named error.
//
// As LuaSocket's C module does, it registers its table as `socket` in
// `package.loaded` and in the globals, so that `socket.lua`'s
// `module("socket")` extends the same table.
//
// The sleep waits in the worker by watching the clock, so the page's stop
// control ends it (the script is stopped as at any other point); it is
// limited to MAX_SLEEP seconds.

import type { ReplacementModule } from "../script/preload.ts";

/** The longest a single `socket.sleep` waits, in seconds. */
export const MAX_SLEEP = 10;

/** What `tcp` and `udp` return with nil: the network cannot be reached from a page. */
export const UNREACHABLE = "network is unreachable";

/** What a name lookup returns with nil. */
export const HOST_NOT_FOUND = "host not found";

/** Members of `socket.core` that are not built. */
export const SOCKET_UNBUILT: readonly string[] = ["select"];

export const SOCKET_SOURCE = String.raw`
local type, tostring, tonumber, select, error, pcall = type, tostring, tonumber, select, error, pcall
local setmetatable, getmetatable, getfenv = setmetatable, getmetatable, getfenv
local floor, max = math.floor, math.max
local ostime, format = os.time, string.format
local timer = utils.timer
local NOT_BUILT = " is not implemented in WebMUSH yet"

-- the module's table, registered as a C module registers itself under "socket"
local G = getfenv(0)
local loaded = package.loaded
local socket = loaded.socket
if type(socket) ~= "table" then
  socket = G.socket
  if socket == nil then
    socket = {}
    G.socket = socket
  elseif type(socket) ~= "table" then
    error("name conflict for module 'socket'", 0)
  end
  loaded.socket = socket
end

socket._VERSION = "LuaSocket 2.0.2"

local function argNumber(v, n, fname, optional)
  local t = type(v)
  if t == "number" then return v end
  if t == "string" and tonumber(v) then return tonumber(v) end
  if optional and v == nil then return nil end
  error(format("bad argument #%d to '%s' (number expected, got %s)", n, fname,
    v == nil and "no value" or t), 3)
end

-- ------------------------------------------------------------------ time

-- Seconds since 1970 with a fraction. The page's clock is read through
-- utils.timer (seconds from an arbitrary start, with a fraction); the offset
-- to calendar time is the largest os.time() - timer() seen, which only grows
-- towards the true offset, so the answer never goes backwards.
local offset = ostime() - timer()
function socket.gettime()
  local t = timer()
  local o = ostime() - t
  if o > offset then offset = o end
  return t + offset
end

local MAX_SLEEP = ${MAX_SLEEP}
function socket.sleep(seconds)
  seconds = argNumber(seconds, 1, "sleep")
  if not (seconds > 0) then return end
  if seconds > MAX_SLEEP then seconds = MAX_SLEEP end
  local stop = timer() + seconds
  while timer() < stop do end
end

-- ------------------------------------------------------------------ exceptions

-- An exception raised by a try function: a table only protect recognises.
local TRY = {}

function socket.newtry(finalizer)
  return function (...)
    local ok = ...
    if ok then return ... end
    if finalizer ~= nil then pcall(finalizer) end
    error(setmetatable({ (select(2, ...)) }, TRY), 0)
  end
end

local function caught(ok, ...)
  if ok then return ... end
  local e = ...
  if getmetatable(e) == TRY then return nil, e[1] end
  error(e, 0)
end

function socket.protect(f)
  if type(f) ~= "function" then
    error(format("bad argument #1 to 'protect' (function expected, got %s)",
      f == nil and "no value" or type(f)), 2)
  end
  return function (...)
    return caught(pcall(f, ...))
  end
end

function socket.skip(d, ...)
  d = floor(argNumber(d, 1, "skip"))
  local n = select("#", ...)
  if d < 0 then return d, ... end
  if d >= n then return end
  return select(d + 1, ...)
end

-- ------------------------------------------------------------------ the network

function socket.tcp()
  return nil, ${JSON.stringify(UNREACHABLE)}
end

function socket.udp()
  return nil, ${JSON.stringify(UNREACHABLE)}
end

local function lookup(fname)
  return function (address)
    if type(address) ~= "string" and type(address) ~= "number" then
      error(format("bad argument #1 to '%s' (string expected, got %s)", fname,
        address == nil and "no value" or type(address)), 2)
    end
    return nil, ${JSON.stringify(HOST_NOT_FOUND)}
  end
end

socket.dns = {
  toip = lookup("toip"),
  tohostname = lookup("tohostname"),
  gethostname = function () error("socket.core.dns.gethostname" .. NOT_BUILT, 2) end,
}

return socket
`;

/** LuaSocket's compiled core, without a network. */
export const SOCKET_CORE_MODULE: ReplacementModule = {
  source: SOCKET_SOURCE,
  unbuilt: SOCKET_UNBUILT,
};
