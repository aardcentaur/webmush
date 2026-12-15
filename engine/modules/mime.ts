// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `mime.core`: the compiled part of LuaSocket's MIME support, beneath the
// `mime.lua` a MUSHclient install carries, written from LuaSocket's reference
// manual. It offers Base64 (`b64`, `unb64`) with LuaSocket's calling
// convention for filters: `A, B = mime.b64(C [, D])` encodes as much of
// C..D as can be encoded unambiguously and returns the rest as B; without
// D, the end of C is padded and B is nil. `unb64` is the same in reverse
// and ignores characters that are not Base64. A first argument of nil (the
// end of a stream) returns nil, nil, and so does an empty result at the end.
//
// The other filters (`qp`, `unqp`, `qpwrp`, `wrp`, `eol`, `dot`) raise the
// named error. As LuaSocket's C module does, it registers its table as
// `mime` in `package.loaded` and in the globals, so that `mime.lua`'s
// `module("mime")` extends the same table.

import type { ReplacementModule } from "../script/preload.ts";

/** Members of `mime.core` that are not built. */
export const MIME_UNBUILT: readonly string[] = ["qp", "unqp", "qpwrp", "wrp", "eol", "dot"];

export const MIME_SOURCE = String.raw`
local type, tostring, error, getfenv = type, tostring, error, getfenv
local floor = math.floor
local sbyte, schar, ssub, sgsub, format = string.byte, string.char, string.sub, string.gsub,
  string.format
local concat = table.concat

local G = getfenv(0)
local loaded = package.loaded
local mime = loaded.mime
if type(mime) ~= "table" then
  mime = G.mime
  if mime == nil then
    mime = {}
    G.mime = mime
  elseif type(mime) ~= "table" then
    error("name conflict for module 'mime'", 0)
  end
  loaded.mime = mime
end

mime._VERSION = "MIME 1.0.2"

-- a string argument that may be absent (nil); numbers become strings
local function optString(v, n, fname)
  local t = type(v)
  if t == "string" or v == nil then return v end
  if t == "number" then return tostring(v) end
  error(format("bad argument #%d to '%s' (string expected, got %s)", n, fname, t), 3)
end

local ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local ENC, DEC = {}, {}
for i = 0, 63 do
  local c = ssub(ALPHABET, i + 1, i + 1)
  ENC[i] = c
  DEC[sbyte(c)] = i
end
local PAD = 61 -- "="
DEC[PAD] = 0

function mime.b64(c, d)
  c = optString(c, 1, "b64")
  if c == nil then return nil, nil end
  d = optString(d, 2, "b64")
  local s = d and (c .. d) or c
  local n = #s
  local full = n - n % 3
  local out = {}
  for i = 1, full, 3 do
    local a, b, e = sbyte(s, i, i + 2)
    local v = a * 65536 + b * 256 + e
    out[#out + 1] = ENC[floor(v / 262144)] .. ENC[floor(v / 4096) % 64] ..
      ENC[floor(v / 64) % 64] .. ENC[v % 64]
  end
  local rest = ssub(s, full + 1)
  if d ~= nil then return concat(out), rest end
  if #rest == 1 then
    local v = sbyte(rest) * 65536
    out[#out + 1] = ENC[floor(v / 262144)] .. ENC[floor(v / 4096) % 64] .. "=="
  elseif #rest == 2 then
    local a, b = sbyte(rest, 1, 2)
    local v = a * 65536 + b * 256
    out[#out + 1] = ENC[floor(v / 262144)] .. ENC[floor(v / 4096) % 64] ..
      ENC[floor(v / 64) % 64] .. "="
  end
  local r = concat(out)
  if r == "" then return nil, nil end
  return r, nil
end

function mime.unb64(c, d)
  c = optString(c, 1, "unb64")
  if c == nil then return nil, nil end
  d = optString(d, 2, "unb64")
  local s = sgsub(d and (c .. d) or c, "[^A-Za-z0-9%+/=]", "")
  local n = #s
  local full = n - n % 4
  local out = {}
  for i = 1, full, 4 do
    local a, b, e, f = sbyte(s, i, i + 3)
    local v = DEC[a] * 262144 + DEC[b] * 4096 + DEC[e] * 64 + DEC[f]
    local x, y, z = floor(v / 65536), floor(v / 256) % 256, v % 256
    if e == PAD then
      out[#out + 1] = schar(x)
    elseif f == PAD then
      out[#out + 1] = schar(x, y)
    else
      out[#out + 1] = schar(x, y, z)
    end
  end
  local rest = ssub(s, full + 1)
  if d ~= nil then return concat(out), rest end
  local r = concat(out)
  if r == "" then return nil, nil end
  return r, nil
end

return mime
`;

/** LuaSocket's compiled MIME core: Base64 only. */
export const MIME_CORE_MODULE: ReplacementModule = { source: MIME_SOURCE, unbuilt: MIME_UNBUILT };
