// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `llthreads2`, written from that library's README: `new(code, ...)` makes a
// thread object with `start`, `alive` and `join`. WebMUSH runs no second Lua
// thread, so a thread is never run: `start` succeeds, `alive` is false at
// once (the thread has finished), and `join` reports failure as llthreads2
// reports a thread whose code failed, `false` and a message. A caller that
// starts work in a thread and waits for it therefore takes its own error
// path. `set_logger` raises the named error.
//
// A real implementation would run the thread's code in a second worker with
// its own Lua state, passing the arguments across and the results back.

import type { ReplacementModule } from "../script/preload.ts";

/** What `join` returns after `false`. */
export const NO_THREADS = "WebMUSH cannot run a background thread, so the thread did not run";

/** Members of `llthreads2` that are not built. */
export const THREADS_UNBUILT: readonly string[] = ["set_logger"];

export const THREADS_SOURCE = String.raw`
local type, error, setmetatable, getmetatable = type, error, setmetatable, getmetatable
local format = string.format
local REASON = ${JSON.stringify(NO_THREADS)}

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

local llthreads = {}

function llthreads.new(code, ...)
  if type(code) ~= "string" then
    error(format("bad argument #1 to 'new' (string expected, got %s)",
      code == nil and "no value" or type(code)), 2)
  end
  return setmetatable({ started = false }, Thread)
end

return llthreads
`;

/** Background threads that never run. */
export const THREADS_MODULE: ReplacementModule = {
  source: THREADS_SOURCE,
  unbuilt: THREADS_UNBUILT,
};
