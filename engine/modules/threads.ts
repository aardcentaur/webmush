// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `llthreads2` (moteus/lua-llthreads2, `src/llthread.c` and `src/copy.inc`)
// on real threads: each thread is a Web Worker with a VM instance of its own.
// This file is the module's Lua, a thin layer over the engine's private host
// functions (engine/script/functions/threads.ts); every flag, state and
// result lives in the engine's thread manager
// (engine/script/thread-manager.ts), and the thread's side is
// thread-runtime.ts. Messages and results are the original's.
//
// A thread object is a userdata made with `newproxy`, all of them sharing one
// metatable that is its own `__index`, as the original's are. It is a number
// in a weak table and nothing else: it holds no worker.
//
// Without shared memory (the page is not cross-origin isolated) no worker can
// be started: `start` succeeds, the thread never runs, `alive` is false at
// once, and `join` fails with `NO_THREADS`, as a thread whose code failed
// does.

import type { ReplacementModule } from "../script/preload.ts";

/** What `join` returns after `false`, when threads cannot run. */
export const NO_THREADS = "WebMUSH cannot run a background thread, so the thread did not run";

/** Members of `llthreads2` that are not built. */
export const THREADS_UNBUILT: readonly string[] = ["set_logger"];

/** `llthreads2.version()` and `_VERSION`: the source this was written from, which may not be the Aardwolf package's DLL. */
export const THREADS_VERSION = { major: 0, minor: 1, patch: 7, comment: "dev" } as const;

/** `llthreads2.interrupted_error`: the text of an interrupted thread's error. */
export const INTERRUPTED_ERROR = "llthreads2: thread was interrupted";

export const THREADS_SOURCE = String.raw`
local name, host = ...
local type, error, setmetatable, getmetatable, select, tostring, tonumber, newproxy, loadstring =
  type, error, setmetatable, getmetatable, select, tostring, tonumber, newproxy, loadstring
local format = string.format
local getinfo = debug and debug.getinfo
local REASON = ${JSON.stringify(NO_THREADS)}

local M = {}

local function typename(n, v) return n == 0 and "no value" or type(v) end

M.version = function ()
  return ${THREADS_VERSION.major}, ${THREADS_VERSION.minor}, ${THREADS_VERSION.patch}, ${JSON.stringify(THREADS_VERSION.comment)}
end
M._VERSION = ${JSON.stringify(`${THREADS_VERSION.major}.${THREADS_VERSION.minor}.${THREADS_VERSION.patch}-${THREADS_VERSION.comment}`)}
M.interrupted_error = ${JSON.stringify(INTERRUPTED_ERROR)}

if not host.thread_supported() then
  -- no worker can be started: the thread never runs
  local Thread = {}
  Thread.__index = Thread
  Thread.__tostring = function () return "llthreads2.thread (never run in WebMUSH)" end

  local function self(t, fname)
    if getmetatable(t) ~= Thread then
      error(format("bad argument #1 to '%s' (llthreads2.thread expected, got %s)", fname,
        t == nil and "no value" or type(t)), 3)
    end
    return t
  end

  function Thread.start(t)
    self(t, "start").started = true
    return t
  end

  function Thread.alive(t)
    self(t, "alive")
    return false
  end

  function Thread.join(t)
    self(t, "join")
    return false, REASON
  end

  function M.new(...)
    local code = ...
    if type(code) ~= "string" then
      error(format("bad argument #1 to 'new' (string expected, got %s)",
        typename(select("#", ...), code)), 2)
    end
    return setmetatable({ started = false }, Thread)
  end

  return M
end

-- every thread object has this metatable, and its number in a weak table
local proto = newproxy(true)
local mt = getmetatable(proto)
local ids = setmetatable({}, { __mode = "k" })
mt.__index = mt

-- the thread's number, or llthreads2's argument error
local function at(t, fname)
  local id = ids[t]
  if id == nil then
    error(format("bad argument #1 to '%s' (thread expected)", fname), 3)
  end
  return id
end

function M.new(...)
  local n = select("#", ...)
  local code = ...
  if type(code) == "number" then
    code = tostring(code)
  elseif type(code) ~= "string" then
    error(format("bad argument #1 to 'new' (string expected, got %s)", typename(n, code)), 2)
  end
  -- llthreads2 loads the code when the object is made, named by the code itself
  local chunk, why = loadstring(code, code)
  if chunk == nil then error(why, 0) end
  local id, message = host.thread_new(code, select(2, ...))
  if id == nil then error(message, 2) end
  local t = newproxy(proto)
  ids[t] = id
  return t
end

function mt.start(self, ...)
  local id = at(self, "start")
  local detached = (...) and true or false
  local joinable
  if select("#", ...) >= 2 then
    joinable = (select(2, ...)) and true or false
  else
    joinable = not detached
  end
  local ok, message = host.thread_start(id, detached, joinable)
  if not ok then return nil, message end
  return self
end

local function joined(kind, ...)
  if kind == "values" then return true, ...
  elseif kind == "discarded" then return true, 0
  elseif kind == "error" then return false, (...)
  end
  return nil, (...)
end

function mt.join(self, ...)
  local id = at(self, "join")
  local timeout = -1
  local given = ...
  if given ~= nil then
    local n = tonumber(given)
    if n == nil then
      -- luaL_argerror counts a method call's arguments without self
      local info = getinfo and getinfo(1, "n")
      local narg = (info and info.namewhat == "method") and 1 or 2
      error(format("bad argument #%d to 'join' (number expected, got %s)", narg,
        typename(select("#", ...) + 1, given)), 2)
    end
    -- luaL_optint: a whole number; a negative one is Windows' INFINITE
    if n ~= n then n = 0 end
    timeout = n < 0 and -1 or (n - n % 1)
  end
  return joined(host.thread_join(id, timeout))
end

function mt.alive(self)
  local id = at(self, "alive")
  local alive, message = host.thread_alive(id)
  if alive == nil then return nil, message end
  return alive
end

function mt.started(self)
  return (select(1, host.thread_flags(at(self, "started"))))
end

function mt.detached(self)
  return (select(2, host.thread_flags(at(self, "detached"))))
end

function mt.joinable(self)
  return (select(3, host.thread_flags(at(self, "joinable"))))
end

-- interrupt(false) withdraws the request
function mt.interrupt(self, flag)
  host.thread_interrupt(at(self, "interrupt"), flag ~= false)
end

function mt.__gc(self)
  local id = ids[self]
  if id ~= nil then
    ids[self] = nil
    host.thread_release(id)
  end
end

return M
`;

export const THREADS_MODULE: ReplacementModule = {
  source: THREADS_SOURCE,
  host: true,
  unbuilt: THREADS_UNBUILT,
};
