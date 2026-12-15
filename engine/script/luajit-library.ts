// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// LuaJIT's library extensions over Lua 5.1, in Lua, for every state a world
// or plugin script runs in. The VM is standard Lua 5.1; plugins written for
// the LuaJIT build of MUSHclient call a few library functions in ways only
// LuaJIT accepts, so these wrap the standard functions to behave as LuaJIT
// 2.1's do:
//
// - `load (chunk [, chunkname [, mode [, env]]])`: `chunk` a string (or a
//   number) as well as a reader function; `mode` "t", "b" or "bt" (any
//   string: the chunk's kind must be one of its letters, else the result is
//   nil and "attempt to load chunk with wrong mode"); `env` a table to be the
//   chunk's environment. `loadstring` is the same function under its own
//   name, as in LuaJIT.
// - `loadfile ([filename [, mode [, env]]])`: the same mode and environment.
// - `xpcall (f, handler, ...)`: the extra arguments are passed to `f`.
// - `math.log (x [, base])`: the logarithm in that base, worked out as
//   LuaJIT does (log2 (x) times 1 / log2 (base)), with a base-2 logarithm
//   correctly rounded but for rare cases within a hair of halfway between
//   two doubles, so powers of the base come out exact where LuaJIT's do.
// - `string.rep (s, n [, sep])`: the copies joined by `sep`.
// - `os.exit ([code])`: `true` is 0 and `false` is 1; anything else as
//   before.
//
// The standard functions are kept in locals when this runs, so a script that
// replaces `loadstring` or `string.rep` later changes nothing here. The plain
// Lua 5.1 forms of `math.log` and `string.rep` with arguments of the right
// type go straight to the standard function after a type test. Bad
// arguments raise Lua's own messages, named as the caller named the function
// and placed at the caller's line, as a function written in C reports them.
// The wrappers are Lua functions, which shows: `debug.getinfo` calls them
// "Lua", not "C", `string.dump` accepts them, a traceback taken inside
// `xpcall`'s function shows the wrapper's frames, and a wrapper called in a
// tail position (`return s:rep (n)`) has lost its caller's frame, so its
// message has no position and counts a method call's arguments as a plain
// call's (a C function keeps its caller's frame).

/** The chunk name the extensions are installed under. */
export const LUAJIT_LIBRARY_CHUNK = "=WebMUSH LuaJIT library";

export const LUAJIT_LIBRARY_SOURCE = `
local type, select, tostring, tonumber, error, setfenv, unpack =
  type, select, tostring, tonumber, error, setfenv, unpack
local getinfo = debug.getinfo
local byte, sub, find, concat = string.byte, string.sub, string.find, table.concat
local floor, ceil, frexp = math.floor, math.ceil, math.frexp
local std_load, std_loadstring, std_loadfile = load, loadstring, loadfile
local std_xpcall, std_log, std_rep = xpcall, math.log, string.rep
local std_exit = os.exit
local io_open = io and io.open

local WRONG_MODE = "attempt to load chunk with wrong mode"

-- The name each wrapper gives itself when its caller's frame is gone.
local OWN = {}

-- luaL_argerror, for a wrapper that is "depth" frames above this function.
local function argerror (depth, narg, message)
  local ar = getinfo (depth + 2, "nf")
  local name = ar and ar.name
  if ar and name == nil then
    -- Called in a tail position: the level above is Lua's "(tail call)" mark.
    local up = getinfo (depth + 3, "S")
    if up and up.what == "tail" then name = OWN[ar.func] end
  end
  if ar and ar.namewhat == "method" then
    narg = narg - 1
    if narg == 0 then
      error ("calling '" .. tostring (name) .. "' on bad self (" .. message .. ")", depth + 3)
    end
  end
  error ("bad argument #" .. narg .. " to '" .. (name or "?") .. "' (" .. message .. ")",
    depth + 3)
end

local function typeerror (depth, narg, expected, n, v)
  argerror (depth + 1, narg,
    expected .. " expected, got " .. (narg > n and "no value" or type (v)))
end

-- luaL_optstring: nil (or nothing) gives nil; a number is turned into a string.
local function optstring (depth, narg, n, v)
  if v == nil then return nil end
  local t = type (v)
  if t == "string" then return v end
  if t == "number" then return tostring (v) end
  typeerror (depth + 1, narg, "string", n, v)
end

local function checknumber (depth, narg, n, v)
  local x = tonumber (v)
  if x == nil or (type (v) ~= "number" and type (v) ~= "string") then
    typeerror (depth + 1, narg, "number", n, v)
  end
  return x
end

-- C's conversion of a double to int: towards zero; not a number gives 0
-- (LuaJIT's conversion gives the most negative int, which counts as none).
local function toint (x)
  if x >= 0 then return floor (x) end
  if x < 0 then return ceil (x) end
  return 0
end

local function modeallows (mode, binary)
  return mode == nil or find (mode, binary and "b" or "t", 1, true) ~= nil
end

local function result (fn, message, env)
  if fn == nil then return nil, message end
  if type (env) == "table" then setfenv (fn, env) end
  return fn
end

-- load and loadstring: one body, two functions, as in LuaJIT. The checks
-- are made in the function itself so that a bad argument is reported as
-- the caller named it.
local function makeloader ()
  return function (...)
    local n = select ("#", ...)
    local chunk, chunkname, mode, env = ...
    chunkname = optstring (0, 2, n, chunkname)
    mode = optstring (0, 3, n, mode)
    local t = type (chunk)
    if t == "string" or t == "number" then
      chunk = tostring (chunk)
      if not modeallows (mode, byte (chunk, 1) == 27) then return nil, WRONG_MODE end
      local fn, message = std_loadstring (chunk, chunkname)
      return result (fn, message, env)
    end
    if t ~= "function" then typeerror (0, 1, "function", n, chunk) end
    -- The reader is always wrapped, so that its own error (a piece that is
    -- not a string) names the caller's line as Lua's does, not this one.
    local first = true
    local function reader ()
      local piece = chunk ()
      local p = type (piece)
      if piece ~= nil and p ~= "string" and p ~= "number" then
        -- levels: this reader, the standard load, the wrapper, its caller.
        -- When the wrapper was called in a tail position the fourth level
        -- is Lua's "(tail call)" mark and the message has no position,
        -- where Lua's own load, written in C, gives the caller's line.
        error ("reader function must return a string", 4)
      end
      if first then
        first = false
        local binary = piece ~= nil and byte (tostring (piece), 1) == 27
        if not modeallows (mode, binary) then error (WRONG_MODE, 0) end
      end
      return piece
    end
    local fn, message = std_load (reader, chunkname)
    return result (fn, message, env)
  end
end

load = makeloader ()
loadstring = makeloader ()
OWN[load] = "load"
OWN[loadstring] = "loadstring"

function loadfile (...)
  local n = select ("#", ...)
  local filename, mode, env = ...
  filename = optstring (0, 1, n, filename)
  mode = optstring (0, 2, n, mode)
  if mode ~= nil and filename ~= nil and io_open ~= nil then
    local f = io_open (filename, "rb")
    if f ~= nil then
      local text = f:read ("*a") or ""
      f:close ()
      if sub (text, 1, 3) == "\\239\\187\\191" then text = sub (text, 4) end
      if sub (text, 1, 1) == "#" then
        local eol = find (text, "\\n", 1, true)
        text = eol and sub (text, eol + 1) or ""
      end
      if not modeallows (mode, byte (text, 1) == 27) then return nil, WRONG_MODE end
    end
  end
  local fn, message = std_loadfile (filename)
  return result (fn, message, env)
end

OWN[loadfile] = "loadfile"

-- A copy of a compiled function without its debugging information (line
-- numbers, local and upvalue names), from string.dump's output; nil when
-- the output is not laid out as this expects. A function without line
-- numbers has no position: an error raised one level above it reads as
-- one raised above a C function.
local function strip (d)
  if sub (d, 1, 6) ~= "\\27Lua\\81\\0" or byte (d, 7) ~= 1 then return nil end
  local si, ss, sinstr, snum = byte (d, 8, 11)
  local pos, out = 13, { sub (d, 1, 12) }
  local function int (size)
    local v = 0
    for i = size, 1, -1 do v = v * 256 + byte (d, pos + i - 1) end
    pos = pos + size
    return v
  end
  local function skip (count) pos = pos + count end
  local function str () skip (int (ss)) end
  local none = string.rep ("\\0", si)
  local function func ()
    local start = pos
    str () -- source
    pos = pos + 2 * si + 4 -- first and last line, upvalues, parameters, vararg, stack
    skip (int (si) * sinstr)
    for _ = 1, int (si) do
      local t = byte (d, pos)
      pos = pos + 1
      if t == 1 then pos = pos + 1 elseif t == 3 then pos = pos + snum elseif t == 4 then str () end
    end
    local protos = int (si)
    out[#out + 1] = sub (d, start, pos - 1)
    for _ = 1, protos do func () end
    skip (int (si) * si) -- line numbers
    for _ = 1, int (si) do str () pos = pos + 2 * si end -- locals
    for _ = 1, int (si) do str () end -- upvalue names
    out[#out + 1] = none .. none .. none
  end
  func ()
  if pos ~= #d + 1 then return nil end
  return concat (out)
end

local function packn (...) return { n = select ("#", ...), ... } end

-- The function xpcall runs when there are extra arguments: it calls f with
-- them, not as a tail call, so f's caller is a real level (getfenv (2) and
-- setfenv (2) work), and without line numbers, so an error raised at level 2
-- inside f has no position, as under the C xpcall.
local function makecall (f, args, count, unpack, packn)
  return function () return packn (f (unpack (args, 1, count))) end
end
do
  local stripped = strip (string.dump (makecall))
  local loaded = stripped and std_loadstring (stripped, "=xpcall")
  if loaded then makecall = loaded end
end

local function finish (ok, ...)
  if ok then
    local r = ...
    return true, unpack (r, 1, r.n)
  end
  return false, ...
end

function xpcall (...)
  local n = select ("#", ...)
  if n < 2 then argerror (0, 2, "value expected") end
  local f, handler = ...
  if n == 2 then return std_xpcall (f, handler) end
  local call = makecall (f, { select (3, ...) }, n - 2, unpack, packn)
  return finish (std_xpcall (call, handler))
end
OWN[xpcall] = "xpcall"

-- log2 (x), correctly rounded except within a hair of halfway between two
-- doubles: x = m * 2^e with m in [sqrt(1/2), sqrt(2)), and log2 (m) from
-- the series 2 atanh (s) / ln 2, s = (m - 1) / (m + 1), with s and the
-- product by 2 / ln 2 carried in two doubles (Dekker's exact products).
local SPLIT = 134217729
local K_HI, K_LO = 2.8853900817779268, 4.0710547481862066e-17
local K_HH = SPLIT * K_HI - (SPLIT * K_HI - K_HI)
local K_HL = K_HI - K_HH
local LN2 = std_log (2)
local function log2 (x)
  if not (x > 0 and x < 1 / 0) then return std_log (x) / LN2 end
  local m, e = frexp (x)
  if m < 0.7071067811865476 then m, e = m * 2, e - 1 end
  local num = m - 1
  local dh = m + 1
  local db = dh - m
  local dl = (m - (dh - db)) + (1 - db)
  local q = num / dh
  local c = SPLIT * q
  local qh = c - (c - q)
  local ql = q - qh
  c = SPLIT * dh
  local dhh = c - (c - dh)
  local dhl = dh - dhh
  local p = q * dh
  local pe = ((qh * dhh - p) + qh * dhl + ql * dhh) + ql * dhl
  local qlo = (((num - p) - pe) - q * dl) / dh
  local t = q * q
  local u = 1 / 25
  for k = 23, 3, -2 do u = 1 / k + t * u end
  local r = q * K_HI
  local re = ((qh * K_HH - r) + qh * K_HL + ql * K_HH) + ql * K_HL
  local rl = re + q * K_LO + (qlo + q * t * u) * K_HI
  local s = e + r
  local sb = s - e
  return s + (((e - (s - sb)) + (r - sb)) + rl)
end

function math.log (...)
  local x, base = ...
  -- An explicit nil base is no base, as in Lua 5.1 (LuaJIT raises): it
  -- spares the plain form a count of its arguments.
  if base == nil and type (x) == "number" then return std_log (x) end
  local n = select ("#", ...)
  if base == nil and n > 1 then n = 1 end
  x = checknumber (0, 1, n, x)
  if n < 2 then return std_log (x) end
  base = checknumber (0, 2, n, base)
  -- Two steps, not log2 (x) / log2 (base): LuaJIT's arithmetic exactly.
  local lb = 1 / log2 (base)
  return log2 (x) * lb
end
OWN[math.log] = "log"

function string.rep (...)
  local s, count, sep = ...
  if sep == nil and type (s) == "string" and type (count) == "number" then
    return std_rep (s, count)
  end
  local n = select ("#", ...)
  local ts = type (s)
  if ts == "number" then
    s = tostring (s)
  elseif ts ~= "string" then
    typeerror (0, 1, "string", n, s)
  end
  count = toint (checknumber (0, 2, n, count))
  sep = optstring (0, 3, n, sep)
  if sep == nil or sep == "" then return std_rep (s, count) end
  if count <= 0 then return "" end
  return s .. std_rep (sep .. s, count - 1)
end
OWN[string.rep] = "rep"

if std_exit ~= nil then
  function os.exit (...)
    local n = select ("#", ...)
    local code = ...
    if type (code) == "boolean" then
      code = code and 0 or 1
    elseif code ~= nil then
      code = toint (checknumber (0, 1, n, code))
    end
    return std_exit (code)
  end
  OWN[os.exit] = "exit"
end
`;
