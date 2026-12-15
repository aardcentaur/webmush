// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The limited `ffi`: what a 32-bit Windows LuaJIT answers about itself, the
// integer types, arrays and pointers with LuaJIT's conversions, a pointer
// over a Lua string, the byte functions, the parts that are not built, and a
// SHA-1 written the way a hashing module for LuaJIT writes one, checked
// against the published test vectors.

import assert from "node:assert/strict";
import { test } from "node:test";
import { testWorld } from "../script/world-testing.test.ts";
import { FFI_UNBUILT } from "./ffi.ts";
import { PRODUCTION_MODULES } from "./index.ts";

const world = () => testWorld({ setup: { modules: PRODUCTION_MODULES } });
type W = Awaited<ReturnType<typeof world>>;
const lua = (w: W, src: string): unknown[] => w.lua(null, `local ffi = require "ffi"\n${src}`);

/** The message of the error `src` raises. */
function raised(w: W, src: string): string {
  const r = lua(w, `local ok, e = pcall(function () ${src} end) return ok, e`);
  assert.equal(r[0], false, `expected an error from: ${src}`);
  return String(r[1]);
}

test("ffi loads by name, adds no global, and there is no jit", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(null, `local f = require "ffi" return type(f), f == require "ffi", ffi, jit`),
    ["table", true, null, null],
  );
  const r = w.lua(null, `local ok, e = pcall(require, "jit") return ok, e`);
  assert.equal(r[0], false);
  assert.match(String(r[1]), /^module 'jit' not found:/);
});

test("abi answers as a 32-bit little-endian Windows build", async () => {
  const w = await world();
  assert.deepEqual(
    lua(
      w,
      `return ffi.abi("be"), ffi.abi("le"), ffi.abi("32bit"), ffi.abi("64bit"), ffi.abi("win"),
        ffi.abi("fpu"), ffi.abi("hardfp"), ffi.abi("softfp"), ffi.abi("eabi"), ffi.abi("uwp"),
        ffi.abi("gc64"), ffi.abi("anything"), ffi.os, ffi.arch`,
    ),
    [
      false,
      true,
      true,
      false,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      "Windows",
      "x86",
    ],
  );
  assert.match(
    raised(w, `ffi.abi()`),
    /bad argument #1 to 'abi' \(string expected, got no value\)/,
  );
});

test("types: names, sizes, identity", async () => {
  const w = await world();
  assert.deepEqual(
    lua(
      w,
      `return tostring(ffi.typeof("uint32_t*")), tostring(ffi.typeof("uint32_t [80]")),
        tostring(ffi.typeof("uint8_t[?]")), tostring(ffi.typeof("int")),
        tostring(ffi.typeof("const unsigned  char *")),
        ffi.typeof("uint32_t *") == ffi.typeof("unsigned int*"),
        ffi.typeof("int32_t") == ffi.typeof("int"),
        ffi.sizeof("uint8_t"), ffi.sizeof("int16_t"), ffi.sizeof("uint32_t"), ffi.sizeof("char"),
        ffi.sizeof("uint32_t[80]"), ffi.sizeof("uint8_t*"), ffi.sizeof("uint16_t[?]"),
        ffi.sizeof("uint16_t[?]", 5), ffi.sizeof(ffi.new("uint16_t[?]", 7))`,
    ),
    [
      "ctype<unsigned int *>",
      "ctype<unsigned int [80]>",
      "ctype<unsigned char [?]>",
      "ctype<int>",
      "ctype<unsigned char *>",
      true,
      true,
      1,
      2,
      4,
      1,
      320,
      4,
      null,
      10,
      14,
    ],
  );
});

test("arrays start at zero, start zeroed, and wrap on store to the type", async () => {
  const w = await world();
  const cases: [string, string, number][] = [
    ["uint8_t", "300", 44],
    ["uint8_t", "-1", 255],
    ["unsigned char", "256", 0],
    ["int8_t", "200", -56],
    ["char", "128", -128],
    ["uint16_t", "70000", 4464],
    ["int16_t", "40000", -25536],
    ["uint32_t", "-1", 4294967295],
    ["uint32_t", "2^32 + 5", 5],
    ["unsigned int", "2^40 + 7", 7],
    ["int32_t", "2^31", -2147483648],
    ["int", "4294967295", -1],
    ["uint32_t", "3.9", 3],
    ["int32_t", "-3.9", -3],
    ["uint32_t", "true", 1],
    ["uint32_t", "false", 0],
    ["uint32_t", "0/0", 0],
  ];
  for (const [type, value, want] of cases) {
    assert.deepEqual(
      lua(w, `local a = ffi.new("${type}[3]") a[1] = ${value} return a[0], a[1], a[2]`),
      [0, want, 0],
      `${type} = ${value}`,
    );
  }
});

test("initializers: one fills all, several fill the front, tables, strings, run-time lengths", async () => {
  const w = await world();
  assert.deepEqual(
    lua(w, `local a = ffi.new("uint32_t[4]", 7) return a[0], a[1], a[2], a[3]`),
    [7, 7, 7, 7],
  );
  assert.deepEqual(
    lua(w, `local a = ffi.new("int16_t[4]", 1, -2) return a[0], a[1], a[2], a[3]`),
    [1, -2, 0, 0],
  );
  assert.deepEqual(
    lua(w, `local a = ffi.new("uint8_t[4]", {9, 8, 7}) return a[0], a[1], a[2], a[3]`),
    [9, 8, 7, 0],
  );
  assert.deepEqual(
    lua(w, `local a = ffi.new("uint8_t[3]", {[0] = 1, 2, 3}) return a[0], a[1], a[2]`),
    [1, 2, 3],
  );
  assert.deepEqual(
    lua(w, `local a = ffi.new("uint8_t[3]", {5}) return a[0], a[1], a[2]`),
    [5, 5, 5],
  );
  assert.deepEqual(
    lua(w, `local a = ffi.new("char[4]", "hi") return a[0], a[1], a[2], a[3]`),
    [104, 105, 0, 0],
  );
  assert.deepEqual(
    lua(w, `local a = ffi.new("uint8_t[2]", "hello") return a[0], a[1]`),
    [104, 101],
  );
  assert.deepEqual(
    lua(w, `local a = ffi.new("uint32_t[?]", 3, 1, 2) return a[0], a[1], a[2], ffi.sizeof(a)`),
    [1, 2, 0, 12],
  );
  assert.deepEqual(
    lua(w, `local t = ffi.typeof("uint8_t[2]") local a = t(3, 4) return a[0], a[1]`),
    [3, 4],
  );
  assert.match(
    raised(w, `ffi.new("uint8_t[2]", 1, 2, 3)`),
    /too many initializers for 'unsigned char \[2\]'/,
  );
  assert.match(raised(w, `ffi.new("uint8_t[2]", {1, 2, 3})`), /too many initializers/);
  assert.match(
    raised(w, `ffi.new("uint32_t[2]", "ab")`),
    /cannot convert 'string' to 'unsigned int'/,
  );
  assert.match(
    raised(w, `ffi.new("uint8_t[?]")`),
    /bad argument #2 to 'new' \(number expected, got no value\)/,
  );
  assert.match(raised(w, `ffi.new("uint8_t[?]", -1)`), /size of C type is unknown or too large/);
});

test("what LuaJIT raises on, and what WebMUSH raises on where LuaJIT is undefined", async () => {
  const w = await world();
  const a = `local a = ffi.new("uint32_t[2]")`;
  assert.match(raised(w, `${a} a[0] = nil`), /cannot convert 'nil' to 'unsigned int'/);
  assert.match(raised(w, `${a} a[0] = "1"`), /cannot convert 'string' to 'unsigned int'/);
  assert.match(raised(w, `${a} a[0] = {}`), /cannot convert 'table' to 'unsigned int'/);
  assert.match(raised(w, `${a} return a.x`), /'unsigned int \[2\]' has no member named 'x'/);
  assert.match(raised(w, `${a} return #a`), /attempt to get length of 'unsigned int \[2\]'/);
  assert.match(raised(w, `${a} a()`), /'unsigned int \[2\]' is not callable/);
  assert.match(raised(w, `${a} return a + a`), /attempt to perform arithmetic/);
  // outside the array: undefined in LuaJIT, an error here
  assert.match(raised(w, `${a} return a[2]`), /access outside the memory of 'unsigned int \[2\]'/);
  assert.match(raised(w, `${a} return a[-1]`), /access outside the memory/);
  assert.match(raised(w, `${a} a[2] = 1`), /access outside the memory/);
  // the error points at the script's line
  assert.match(raised(w, `${a} return a[5]`), /^test:\d+: /);
});

test("a pointer over a Lua string reads its bytes as little-endian values", async () => {
  const w = await world();
  assert.deepEqual(
    lua(
      w,
      `local p = ffi.cast("uint32_t*", "abcdefgh")
       local q = ffi.cast("uint16_t *", "\\1\\2\\255\\255")
       local s = ffi.cast("int16_t*", "\\1\\2\\255\\255")
       local b = ffi.cast(ffi.typeof("uint8_t*"), "xyz")
       return p[0], p[1], (p + 1)[0], (p + 1)[-1], q[0], q[1], s[1], b[3], bit.tohex(p[0])`,
    ),
    [0x64636261, 0x68676665, 0x68676665, 0x64636261, 0x0201, 0xffff, -1, 0, "64636261"],
  );
  // the terminating zero may be read, nothing after it
  assert.match(
    raised(w, `local p = ffi.cast("uint32_t*", "abcde") return p[1]`),
    /access outside the memory of 'unsigned int \*'/,
  );
  assert.match(
    raised(w, `local p = ffi.cast("uint8_t*", "abc") p[0] = 1`),
    /cannot write through a pointer into a Lua string/,
  );
  assert.match(raised(w, `local p = ffi.cast("uint8_t*", nil) return p[0]`), /NULL pointer/);
  assert.match(
    raised(w, `return ffi.cast("uint8_t*", {})`),
    /cannot convert 'table' to 'unsigned char \*'/,
  );
});

test("pointers into arrays: aliasing, arithmetic, comparison", async () => {
  const w = await world();
  assert.deepEqual(
    lua(
      w,
      `local a = ffi.new("uint32_t[2]")
       local b = ffi.cast("uint8_t*", a)
       b[0], b[1], b[2], b[3], b[4] = 0x78, 0x56, 0x34, 0x12, 0xff
       local p = ffi.cast("uint32_t*", a)
       local q = p + 1
       q[0] = -2
       local w16 = ffi.cast("uint16_t*", a)
       return a[0], a[1], b[4], b[5], w16[1], q - p, p - q, q == p + 1, p < q, q <= p,
         ffi.cast("uint32_t*", a) == p, tostring(ffi.cast("uint8_t*", nil))`,
    ),
    [
      0x12345678,
      0xfffffffe,
      0xfe,
      0xff,
      0x1234,
      1,
      -1,
      true,
      true,
      false,
      true,
      "cdata<unsigned char *>: NULL",
    ],
  );
});

test("string, copy, fill and istype", async () => {
  const w = await world();
  assert.deepEqual(
    lua(
      w,
      `local a = ffi.new("uint8_t[8]")
       ffi.copy(a, "hey")
       local s1 = ffi.string(a)
       ffi.fill(a, 2, 65)
       local s2 = ffi.string(a, 4)
       ffi.fill(a + 4, 4)
       local w = ffi.new("uint16_t[2]", 0x4241, 0x4443)
       local s3 = ffi.string(w, 4)
       local b = ffi.new("uint8_t[4]")
       ffi.copy(b, w, 3)
       ffi.copy(b + 3, "Zq", 1)
       return s1, s2, s3, ffi.string(b, 4), ffi.string(ffi.cast("uint8_t*", "abc") + 1),
         ffi.istype("uint8_t[8]", a), ffi.istype("uint8_t[4]", a), ffi.istype("uint16_t[?]", w),
         ffi.istype("uint8_t*", a), ffi.istype("uint8_t[8]", "x"), ffi.istype(ffi.typeof(w), w)`,
    ),
    ["hey", "AAy\0", "ABCD", "ABCZ", "bc", true, false, false, false, false, true],
  );
  assert.equal(
    lua(w, `local v = ffi.new("uint8_t[?]", 3) return ffi.istype("uint8_t[?]", v)`)[0],
    true,
  );
  assert.match(raised(w, `ffi.string(nil)`), /bad argument #1 to 'string'/);
  assert.match(raised(w, `local a = ffi.new("uint8_t[2]") ffi.copy(a, "abc")`), /access outside/);
  assert.match(
    raised(w, `local a = ffi.new("uint8_t[2]", 1) return ffi.string(a)`),
    /access outside/,
  );
});

test("what is not built raises the named error", async () => {
  const w = await world();
  for (const name of FFI_UNBUILT) {
    assert.match(
      raised(w, `ffi.${name}("x")`),
      new RegExp(`^test:\\d+: ffi\\.${name} is not implemented in WebMUSH yet$`),
    );
  }
  assert.match(
    raised(w, `return ffi.C.CreateDirectoryA`),
    /ffi\.C\.CreateDirectoryA is not implemented in WebMUSH yet$/,
  );
  assert.match(
    raised(w, `return ffi.new("struct _WIN32_FIND_DATAA")`),
    /ffi\.new of 'struct _WIN32_FIND_DATAA' is not implemented in WebMUSH yet$/,
  );
  assert.match(
    raised(w, `return ffi.typeof("uint64_t")`),
    /ffi\.typeof of 'uint64_t' is not implemented in WebMUSH yet$/,
  );
  assert.match(
    raised(w, `return ffi.typeof("int (*)(int)")`),
    /is not implemented in WebMUSH yet$/,
  );
  assert.match(
    raised(w, `return ffi.typeof("uint8_t[$]", 3)`),
    /parameterised type is not implemented/,
  );
  assert.match(
    raised(w, `return ffi.new("uint32_t", 1)`),
    /ffi\.new of 'unsigned int' is not implemented/,
  );
  assert.match(
    raised(w, `return ffi.new("uint32_t*")`),
    /ffi\.new of 'unsigned int \*' is not implemented/,
  );
  assert.match(
    raised(w, `return ffi.cast("uint32_t", 1)`),
    /ffi\.cast to 'unsigned int' is not implemented/,
  );
  assert.match(raised(w, `return ffi.cast("uint8_t*", 4096)`), /ffi\.cast of an address/);
});

/** SHA-1 written as a hashing module for LuaJIT would: the input read as words through a cast pointer, a schedule of 80 words. */
const SHA1 = `
local ffi = require "ffi"
local band, bor, bxor, bnot, rol, bswap, tohex = bit.band, bit.bor, bit.bxor, bit.bnot, bit.rol,
  bit.bswap, bit.tohex
local words = ffi.typeof("uint32_t*")
local big = ffi.abi("be")
local function be32(x)
  return string.char(math.floor(x / 16777216) % 256, math.floor(x / 65536) % 256,
    math.floor(x / 256) % 256, x % 256)
end
function sha1(msg)
  local h = ffi.new("uint32_t[5]", {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0})
  local w = ffi.new("uint32_t[80]")
  local t = ffi.new("uint32_t[1]")
  local bits = #msg * 8
  local data = msg .. "\\128" .. string.rep("\\0", (55 - #msg) % 64) ..
    be32(math.floor(bits / 4294967296)) .. be32(bits % 4294967296)
  local p = ffi.cast(words, data)
  for block = 0, #data / 64 - 1 do
    for i = 0, 15 do
      local v = p[block * 16 + i]
      if not big then v = bswap(v) end
      w[i] = v
    end
    for i = 16, 79 do w[i] = rol(bxor(w[i - 3], w[i - 8], w[i - 14], w[i - 16]), 1) end
    local a, b, c, d, e = h[0], h[1], h[2], h[3], h[4]
    for i = 0, 79 do
      local f, k
      if i < 20 then f, k = bor(band(b, c), band(bnot(b), d)), 0x5A827999
      elseif i < 40 then f, k = bxor(b, c, d), 0x6ED9EBA1
      elseif i < 60 then f, k = bor(band(b, c), band(b, d), band(c, d)), 0x8F1BBCDC
      else f, k = bxor(b, c, d), 0xCA62C1D6 end
      t[0] = rol(a, 5) + f + e + k + w[i]
      e, d, c, b, a = d, c, rol(b, 30), a, t[0]
    end
    h[0], h[1], h[2], h[3], h[4] = h[0] + a, h[1] + b, h[2] + c, h[3] + d, h[4] + e
  end
  return tohex(h[0]) .. tohex(h[1]) .. tohex(h[2]) .. tohex(h[3]) .. tohex(h[4])
end
`;

test("a SHA-1 on these operations gives the published test vectors", async () => {
  const w = await world();
  w.lua(null, SHA1);
  const vectors: [string, string][] = [
    ["", "da39a3ee5e6b4b0d3255bfef95601890afd80709"],
    ["abc", "a9993e364706816aba3e25717850c26c9cd0d89d"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "84983e441c3bd26ebaae4aa1f95129e5e54670f1",
    ],
    [
      "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
      "a49b2446a02c645bf419f995b67091253a04a259",
    ],
    ["The quick brown fox jumps over the lazy dog", "2fd4e1c67a2d28fced849ee1bb76e7391b93eb12"],
  ];
  for (const [msg, digest] of vectors) {
    assert.equal(w.lua(null, `return sha1("${msg}")`)[0], digest, msg);
  }
  // a million "a": many blocks
  assert.equal(
    w.lua(null, `return sha1(string.rep("a", 1000000))`)[0],
    "34aa973cd4c4daa4f61eeb2bdbad27316534016f",
  );
});
