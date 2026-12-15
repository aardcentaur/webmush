// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A limited stand-in for LuaJIT's `ffi` module, written from LuaJIT's own
// documentation of the module's interface and conversion rules.
//
// It gives what a hashing module written for LuaJIT uses and nothing more:
// the fixed-width integer types, arrays of them (fixed length or a length
// given at run time) and pointers to them, with the integer conversions
// LuaJIT applies when a value is stored, pointer arithmetic, and a pointer
// made from a Lua string that reads its bytes as little-endian values (the
// answers are those of a 32-bit little-endian Windows build, the build the
// recorded MUSHclient is). Structures, declarations, calls into native
// libraries, callbacks, metatypes and 64-bit types raise the named error a
// missing function raises, so a plugin that needs them is counted.
//
// Where LuaJIT leaves a result undefined (reading or writing outside an
// array, reading past the end of a string, a NULL pointer), this module
// raises an error instead, because it has no memory beyond what it made.
// Values cross as Lua numbers; types and cdata objects are userdata here,
// where LuaJIT's `type` would say "cdata".

import type { ReplacementModule } from "../script/preload.ts";

/** Members of LuaJIT's `ffi` that are not built: each raises the named error when called. */
export const FFI_UNBUILT: readonly string[] = [
  "cdef",
  "load",
  "metatype",
  "gc",
  "errno",
  "offsetof",
  "alignof",
];

/** The module's Lua: the loader's body, given the module name as `...`. */
export const FFI_SOURCE = String.raw`
local type, tostring, tonumber, select, error = type, tostring, tonumber, select, error
local setmetatable, getmetatable, newproxy = setmetatable, getmetatable, newproxy
local floor, ceil, huge = math.floor, math.ceil, math.huge
local sbyte, schar, ssub, sgsub, smatch, sformat, srep = string.byte, string.char, string.sub,
  string.gsub, string.match, string.format, string.rep
local concat, unpack = table.concat, unpack

local ffi = {}
local NOT_BUILT = " is not implemented in WebMUSH yet"

-- ------------------------------------------------------------------ types

-- The integer types, as a 32-bit Windows build of LuaJIT has them: char is
-- signed, int is 32 bits. Display names follow LuaJIT's, which shows the
-- type a fixed-width name stands for.
local INT = {}
local function int(name, size, signed, cname)
  INT[name] = { kind = "int", size = size, signed = signed, bits = size * 8, cname = cname,
    key = (signed and "s" or "u") .. size }
end
int("uint8_t", 1, false, "unsigned char")
int("unsigned char", 1, false, "unsigned char")
int("int8_t", 1, true, "char")
int("char", 1, true, "char")
int("uint16_t", 2, false, "unsigned short")
int("int16_t", 2, true, "short")
int("uint32_t", 4, false, "unsigned int")
int("unsigned int", 4, false, "unsigned int")
int("int32_t", 4, true, "int")
int("int", 4, true, "int")

local POINTER_SIZE = 4
local LIMIT = 0x7fffff00 -- the largest object LuaJIT makes on a 32-bit build, in bytes

-- One spec (and one ctype object) per distinct type.
local SPECS = {}
local CTYPE = setmetatable({}, { __mode = "k" }) -- ctype object -> spec
local ctproto = newproxy(true)
local CTM = getmetatable(ctproto)

local function intern(key, make)
  local s = SPECS[key]
  if s == nil then
    s = make()
    s.key = key
    local ct = newproxy(ctproto)
    CTYPE[ct] = s
    s.ctype = ct
    SPECS[key] = s
  end
  return s
end

local function intSpec(base)
  return intern(base.key, function ()
    return { kind = "int", size = base.size, signed = base.signed, bits = base.bits,
      cname = base.cname }
  end)
end

local function arraySpec(elem, n)
  local key = "a" .. (n or "?") .. ":" .. elem.key
  return intern(key, function ()
    return { kind = "array", elem = elem, n = n,
      cname = elem.cname .. " [" .. (n and tostring(n) or "?") .. "]" }
  end)
end

local function pointerSpec(elem)
  return intern("p:" .. elem.key, function ()
    return { kind = "ptr", elem = elem, cname = elem.cname .. " *" }
  end)
end

-- A C declaration of one of the supported types, or nil.
local function parse(decl)
  local s = sgsub(decl, "%s+", " ")
  s = sgsub(s, "^ ", "")
  s = sgsub(s, " $", "")
  s = sgsub(s, " ?([%*%[%]%?]) ?", "%1")
  s = sgsub(s, "^const ", "")
  s = sgsub(s, " const%*", "*")
  s = sgsub(s, " const$", "")
  local base, n = smatch(s, "^([%w_ ]+)%[(%d+)%]$")
  if base then
    local b = INT[base]
    n = tonumber(n)
    if b == nil or n * b.size > LIMIT then return nil end
    return arraySpec(intSpec(b), n)
  end
  base = smatch(s, "^([%w_ ]+)%[%?%]$")
  if base then
    local b = INT[base]
    return b and arraySpec(intSpec(b), nil)
  end
  base = smatch(s, "^([%w_ ]+)%*$")
  if base then
    local b = INT[base]
    return b and pointerSpec(intSpec(b))
  end
  local b = INT[s]
  return b and intSpec(b)
end

-- ------------------------------------------------------------------ cdata

-- Every array and pointer is a userdata; what it refers to is kept here.
-- A block is the memory an array was made with ({ elem, n, data, addr },
-- elements stored as numbers in the element type's range, missing ones
-- zero) or the bytes of a Lua string ({ str, len, addr }, read-only).
local CD = setmetatable({}, { __mode = "k" })
local cdproto = newproxy(true)
local CDM = getmetatable(cdproto)
local nextAddress = 0x00a00000

local function newAddress(size)
  local a = nextAddress
  nextAddress = nextAddress + size + 16 - size % 16
  return a
end

local function cdata(spec, block, off)
  local u = newproxy(cdproto)
  CD[u] = { spec = spec, block = block, off = off }
  return u
end

local STRING_BLOCKS = setmetatable({}, { __mode = "v" })
local function stringBlock(s)
  local b = STRING_BLOCKS[s]
  if b == nil then
    b = { str = s, len = #s, addr = newAddress(#s + 1) }
    STRING_BLOCKS[s] = b
  end
  return b
end

local function typeName(v)
  local d = CD[v]
  if d then return d.spec.cname end
  local t = CTYPE[v]
  if t then return "ctype<" .. t.cname .. ">" end
  return type(v)
end

local function trunc(x)
  if x >= 0 then return floor(x) end
  return ceil(x)
end

-- A Lua value converted to an integer type: truncated towards zero and
-- wrapped to the type's width, as an unsigned value. Booleans give 0 or 1.
local function toBits(v, t, level)
  local tv = type(v)
  if tv == "number" then
    if v ~= v or v == huge or v == -huge then return 0 end
    return trunc(v) % 2 ^ t.bits
  elseif tv == "boolean" then
    return v and 1 or 0
  end
  error(sformat("cannot convert '%s' to '%s'", typeName(v), t.cname), level)
end

-- An unsigned value as the type reads it.
local function asType(u, t)
  if t.signed and u >= 2 ^ (t.bits - 1) then return u - 2 ^ t.bits end
  return u
end

local function outside(spec, level)
  error(sformat("access outside the memory of '%s' (undefined in LuaJIT)", spec.cname), level)
end

local function nullAccess(level)
  error("attempt to access memory through a NULL pointer", level)
end

-- The byte at offset o of a block (offsets already checked).
local function byteAt(block, o)
  local str = block.str
  if str then
    if o < block.len then return sbyte(str, o + 1) end
    return 0
  end
  local e = block.elem
  local es = e.size
  local v = block.data[floor(o / es)] or 0
  if v < 0 then v = v + 2 ^ e.bits end
  if es == 1 then return v end
  return floor(v / 256 ^ (o % es)) % 256
end

local function setByte(block, o, b)
  local e = block.elem
  local es = e.size
  local i = floor(o / es)
  if es == 1 then
    block.data[i] = asType(b, e)
    return
  end
  local v = block.data[i] or 0
  if v < 0 then v = v + 2 ^ e.bits end
  local p = 256 ^ (o % es)
  local old = floor(v / p) % 256
  block.data[i] = asType(v + (b - old) * p, e)
end

-- How many bytes of a block may be read and written from offset 0.
local function readLimit(block)
  if block.str then return block.len + 1 end
  return block.n * block.elem.size
end

-- Reads a value of type t at byte offset o of a block.
local function readAt(block, o, t, spec, level)
  if block == nil then nullAccess(level + 1) end
  local s = t.size
  if o < 0 or o + s > readLimit(block) then outside(spec, level + 1) end
  local e = block.elem
  if e and e.size == s and o % s == 0 then
    local v = block.data[o / s] or 0
    if e.signed == t.signed then return v end
    if v < 0 then v = v + 2 ^ e.bits end
    return asType(v, t)
  end
  local u = 0
  for k = s - 1, 0, -1 do u = u * 256 + byteAt(block, o + k) end
  return asType(u, t)
end

-- Writes a Lua value as type t at byte offset o of a block.
local function writeAt(block, o, t, v, spec, level)
  if block == nil then nullAccess(level + 1) end
  if block.str then
    error("cannot write through a pointer into a Lua string (undefined in LuaJIT)", level)
  end
  local s = t.size
  local u = toBits(v, t, level + 1)
  if o < 0 or o + s > readLimit(block) then outside(spec, level + 1) end
  local e = block.elem
  if e.size == s and o % s == 0 then
    block.data[o / s] = asType(u, e)
    return
  end
  for k = 0, s - 1 do setByte(block, o + k, floor(u / 256 ^ k) % 256) end
end

local function newArray(spec, n)
  return { elem = spec.elem, n = n, data = {}, addr = newAddress(n * spec.elem.size) }
end

-- The integer an index key gives, or an error naming the key.
local function indexOf(d, k, level)
  if type(k) == "number" then return trunc(k) end
  if type(k) == "string" then
    error(sformat("'%s' has no member named '%s'", d.spec.cname, k), level)
  end
  error(sformat("'%s' cannot be indexed with '%s'", d.spec.cname, typeName(k)), level)
end

CDM.__index = function (u, k)
  local d = CD[u]
  local i = indexOf(d, k, 3)
  local spec = d.spec
  local e = spec.elem
  if spec.kind == "array" then
    if i < 0 or i >= d.block.n then outside(spec, 3) end
    return d.block.data[i] or 0
  end
  return readAt(d.block, d.off + i * e.size, e, spec, 3)
end

CDM.__newindex = function (u, k, v)
  local d = CD[u]
  local i = indexOf(d, k, 3)
  local spec = d.spec
  local e = spec.elem
  if spec.kind == "array" then
    if i < 0 or i >= d.block.n then outside(spec, 3) end
    d.block.data[i] = asType(toBits(v, e, 3), e)
    return
  end
  writeAt(d.block, d.off + i * e.size, e, v, spec, 3)
end

-- The pointer an array or pointer stands for in arithmetic.
local function asPointer(d)
  return d.block, d.off, d.spec.elem
end

local function arith(op, a, b)
  error(sformat("attempt to perform arithmetic on '%s' and '%s'", typeName(a), typeName(b)), 3)
end

CDM.__add = function (a, b)
  local p, n = a, b
  if CD[p] == nil then p, n = b, a end
  local d = CD[p]
  if type(n) ~= "number" then arith("+", a, b) end
  local block, off, e = asPointer(d)
  return cdata(pointerSpec(e), block, off + trunc(n) * e.size)
end

CDM.__sub = function (a, b)
  local da, db = CD[a], CD[b]
  if da and type(b) == "number" then
    local block, off, e = asPointer(da)
    return cdata(pointerSpec(e), block, off - trunc(b) * e.size)
  end
  if da and db and da.spec.elem.key == db.spec.elem.key then
    if da.block ~= db.block then
      error("difference of pointers into different objects (undefined in LuaJIT)", 2)
    end
    return trunc((da.off - db.off) / da.spec.elem.size)
  end
  arith("-", a, b)
end

local function address(d)
  if d.block == nil then return 0 end
  return d.block.addr + d.off
end

CDM.__eq = function (a, b)
  local da, db = CD[a], CD[b]
  if da == nil or db == nil then return false end
  return da.block == db.block and da.off == db.off
end

local function compare(a, b)
  local da, db = CD[a], CD[b]
  if da == nil or db == nil or da.block ~= db.block then
    error(sformat("attempt to compare '%s' with '%s'", typeName(a), typeName(b)), 3)
  end
  return da.off, db.off
end
CDM.__lt = function (a, b)
  local x, y = compare(a, b)
  return x < y
end
CDM.__le = function (a, b)
  local x, y = compare(a, b)
  return x <= y
end

CDM.__len = function (u)
  error(sformat("attempt to get length of '%s'", CD[u].spec.cname), 2)
end

CDM.__call = function (u)
  error(sformat("'%s' is not callable", CD[u].spec.cname), 2)
end

CDM.__tostring = function (u)
  local d = CD[u]
  if d.spec.kind == "ptr" and d.block == nil then return "cdata<" .. d.spec.cname .. ">: NULL" end
  return sformat("cdata<%s>: 0x%08x", d.spec.cname, address(d))
end

CTM.__tostring = function (ct)
  return "ctype<" .. CTYPE[ct].cname .. ">"
end

-- ------------------------------------------------------------------ the module

-- The spec a ctype argument names: a declaration, a ctype, or a cdata's type.
local function specOf(ct, fname, member, level)
  if type(ct) == "string" then
    if smatch(ct, "%$") then error(member .. " of a parameterised type" .. NOT_BUILT, level) end
    local s = parse(ct)
    if s == nil then
      error(sformat("%s of '%s'%s", member, ct, NOT_BUILT), level)
    end
    return s
  end
  local s = CTYPE[ct]
  if s then return s end
  local d = CD[ct]
  if d then return d.spec end
  error(sformat("bad argument #1 to '%s' (C type expected, got %s)", fname, type(ct)), level)
end

local function fillArray(spec, block, level, ...)
  local e = spec.elem
  local n = block.n
  local data = block.data
  local count = select("#", ...)
  if count == 0 then return end
  local first = ...
  if count == 1 and type(first) == "string" and e.size == 1 then
    -- a byte array from a string: its bytes and a terminating zero, as far as they fit
    local len = #first
    for i = 0, n - 1 do
      if i >= len then break end
      data[i] = asType(sbyte(first, i + 1), e)
    end
    return
  end
  local put = 0
  if count == 1 and type(first) == "table" and CD[first] == nil then
    -- a table: from index 0 if it has one, else from 1, up to the first nil
    local i = first[0] ~= nil and 0 or 1
    while first[i] ~= nil do
      if put >= n then error(sformat("too many initializers for '%s'", spec.cname), level) end
      data[put] = asType(toBits(first[i], e, level + 1), e)
      put = put + 1
      i = i + 1
    end
  else
    if count > n then error(sformat("too many initializers for '%s'", spec.cname), level) end
    for i = 1, count do
      data[put] = asType(toBits((select(i, ...)), e, level + 1), e)
      put = put + 1
    end
  end
  if put == 1 then
    -- a single initializer fills every element
    local v = data[0]
    for i = 1, n - 1 do data[i] = v end
  end
end

function ffi.new(ct, ...)
  local spec = specOf(ct, "new", "ffi.new", 3)
  if spec.kind ~= "array" then
    error(sformat("ffi.new of '%s'%s", spec.cname, NOT_BUILT), 2)
  end
  local n = spec.n
  if n == nil then
    local count = ...
    if type(count) ~= "number" then
      error(sformat("bad argument #2 to 'new' (number expected, got %s)",
        select("#", ...) == 0 and "no value" or type(count)), 2)
    end
    count = trunc(count)
    if count < 0 or count * spec.elem.size > LIMIT then
      error("size of C type is unknown or too large", 2)
    end
    local block = newArray(spec, count)
    fillArray(spec, block, 3, select(2, ...))
    return cdata(spec, block, 0)
  end
  local block = newArray(spec, n)
  fillArray(spec, block, 3, ...)
  return cdata(spec, block, 0)
end

-- Calling a ctype makes an object of it, as ffi.new does.
CTM.__call = function (ct, ...)
  return ffi.new(ct, ...)
end

function ffi.cast(ct, v)
  local spec = specOf(ct, "cast", "ffi.cast", 3)
  if spec.kind == "int" then
    error(sformat("ffi.cast to '%s'%s", spec.cname, NOT_BUILT), 2)
  end
  if spec.kind ~= "ptr" then
    error(sformat("cannot convert '%s' to '%s'", typeName(v), spec.cname), 2)
  end
  local tv = type(v)
  if tv == "string" then return cdata(spec, stringBlock(v), 0) end
  local d = CD[v]
  if d then return cdata(spec, d.block, d.off) end
  if v == nil or v == 0 then return cdata(spec, nil, 0) end
  if tv == "number" then
    error(sformat("ffi.cast of an address to '%s'%s", spec.cname, NOT_BUILT), 2)
  end
  error(sformat("cannot convert '%s' to '%s'", typeName(v), spec.cname), 2)
end

function ffi.typeof(ct, ...)
  if select("#", ...) > 0 then error("ffi.typeof of a parameterised type" .. NOT_BUILT, 2) end
  return specOf(ct, "typeof", "ffi.typeof", 3).ctype
end

local function sizeOf(spec, n)
  if spec.kind == "int" then return spec.size end
  if spec.kind == "ptr" then return POINTER_SIZE end
  n = n or spec.n
  if n == nil then return nil end
  return n * spec.elem.size
end

function ffi.sizeof(ct, nelem)
  local d = CD[ct]
  if d and d.spec.kind == "array" then return d.block.n * d.spec.elem.size end
  local spec = specOf(ct, "sizeof", "ffi.sizeof", 3)
  if nelem ~= nil and spec.kind == "array" and spec.n == nil then
    if type(nelem) ~= "number" then
      error(sformat("bad argument #2 to 'sizeof' (number expected, got %s)", type(nelem)), 2)
    end
    return sizeOf(spec, trunc(nelem))
  end
  return sizeOf(spec)
end

function ffi.istype(ct, obj)
  local spec = specOf(ct, "istype", "ffi.istype", 3)
  local d = CD[obj]
  if d == nil then return false end
  return d.spec == spec
end

-- The block and offset a pointer argument gives (an array or a pointer).
local function pointerArg(v, n, fname, level)
  local d = CD[v]
  if d == nil then
    error(sformat("bad argument #%d to '%s' (cannot convert '%s' to 'const char *')", n, fname,
      typeName(v)), level)
  end
  if d.block == nil then nullAccess(level + 1) end
  return d.block, d.off, d.spec
end

-- Bytes [o, o + len) of a block as a string.
local function bytesOf(block, o, len, spec, level)
  if o < 0 or o + len > readLimit(block) then outside(spec, level + 1) end
  if block.str then
    local s = ssub(block.str, o + 1, o + len)
    if #s < len then s = s .. "\0" end
    return s
  end
  local out, chunk = {}, {}
  local k = 0
  for i = 0, len - 1 do
    k = k + 1
    chunk[k] = byteAt(block, o + i)
    if k == 4096 then
      out[#out + 1] = schar(unpack(chunk, 1, k))
      k = 0
    end
  end
  if k > 0 then out[#out + 1] = schar(unpack(chunk, 1, k)) end
  return concat(out)
end

function ffi.string(p, len)
  local block, off, spec = pointerArg(p, 1, "string", 3)
  if len == nil then
    local limit = readLimit(block)
    local i = off
    while true do
      if i < 0 or i >= limit then outside(spec, 3) end
      if byteAt(block, i) == 0 then break end
      i = i + 1
    end
    return bytesOf(block, off, i - off, spec, 3)
  end
  if type(len) ~= "number" then
    error(sformat("bad argument #2 to 'string' (number expected, got %s)", type(len)), 2)
  end
  len = trunc(len)
  if len < 0 then len = 0 end
  return bytesOf(block, off, len, spec, 3)
end

local function writeBytes(block, off, s, spec, level)
  if block.str then
    error("cannot write through a pointer into a Lua string (undefined in LuaJIT)", level)
  end
  local len = #s
  if off < 0 or off + len > readLimit(block) then outside(spec, level + 1) end
  for i = 1, len do setByte(block, off + i - 1, sbyte(s, i)) end
end

function ffi.copy(dst, src, len)
  local block, off, spec = pointerArg(dst, 1, "copy", 3)
  local s
  if type(src) == "string" then
    if len == nil then
      s = src .. "\0"
    else
      if type(len) ~= "number" then
        error(sformat("bad argument #3 to 'copy' (number expected, got %s)", type(len)), 2)
      end
      len = trunc(len)
      if len > #src + 1 then
        error("ffi.copy reads past the end of the string (undefined in LuaJIT)", 2)
      end
      s = ssub(src .. "\0", 1, len)
    end
  else
    local sb, so, sspec = pointerArg(src, 2, "copy", 3)
    if type(len) ~= "number" then
      error(sformat("bad argument #3 to 'copy' (number expected, got %s)", type(len)), 2)
    end
    s = bytesOf(sb, so, trunc(len), sspec, 3)
  end
  writeBytes(block, off, s, spec, 3)
end

function ffi.fill(dst, len, c)
  local block, off, spec = pointerArg(dst, 1, "fill", 3)
  if type(len) ~= "number" then
    error(sformat("bad argument #2 to 'fill' (number expected, got %s)", type(len)), 2)
  end
  local b = 0
  if c ~= nil then
    if type(c) ~= "number" then
      error(sformat("bad argument #3 to 'fill' (number expected, got %s)", type(c)), 2)
    end
    b = trunc(c) % 256
  end
  len = trunc(len)
  if len <= 0 then return end
  writeBytes(block, off, srep(schar(b), len), spec, 3)
end

-- What a 32-bit little-endian Windows build of LuaJIT answers.
local ABI = { ["32bit"] = true, le = true, fpu = true, hardfp = true, win = true }
function ffi.abi(param)
  local t = type(param)
  if t == "number" then param = tostring(param)
  elseif t ~= "string" then
    error(sformat("bad argument #1 to 'abi' (string expected, got %s)",
      param == nil and "no value" or t), 2)
  end
  return ABI[param] == true
end

ffi.os = "Windows"
ffi.arch = "x86"

-- The C library namespace: every symbol is a native function or variable.
ffi.C = setmetatable({}, {
  __index = function (_, k)
    error("ffi.C." .. tostring(k) .. NOT_BUILT, 2)
  end,
  __newindex = function (_, k)
    error("ffi.C." .. tostring(k) .. NOT_BUILT, 2)
  end,
})

return ffi
`;

/** LuaJIT's `ffi`, limited to integer arrays and pointers. */
export const FFI_MODULE: ReplacementModule = { source: FFI_SOURCE, unbuilt: FFI_UNBUILT };
