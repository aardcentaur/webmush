// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Enumerating _G in a new state finds nothing of ours.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadVmHost } from "./host.ts";
import { b, t, values } from "./testing.test.ts";

// Lua 5.1's base library and standard libraries, then the libraries
// MUSHclient opens (lua_scripting.cpp): bit (LuaBitOp, then MUSHclient's own
// functions in the same table), rex, utils, bc, sqlite3, lpeg. The module's
// bc runs on bc 7.1.0's number code.
const STOCK_51 = [
  "_G",
  "_VERSION",
  "assert",
  "collectgarbage",
  "coroutine",
  "debug",
  "dofile",
  "error",
  "gcinfo",
  "getfenv",
  "getmetatable",
  "io",
  "ipairs",
  "load",
  "loadfile",
  "loadstring",
  "math",
  "module",
  "newproxy",
  "next",
  "os",
  "package",
  "pairs",
  "pcall",
  "print",
  "rawequal",
  "rawget",
  "rawset",
  "require",
  "select",
  "setfenv",
  "setmetatable",
  "string",
  "table",
  "tonumber",
  "tostring",
  "type",
  "unpack",
  "xpcall",
];
const MUSHCLIENT_LIBRARIES = ["bc", "bit", "lpeg", "rex", "sqlite3", "utils"];

const LIST = `local t = {}
for k, v in pairs(%s) do t[#t + 1] = tostring(k) end
table.sort(t)
return table.concat(t, " ")`;

test("a new state's globals are Lua 5.1's and MUSHclient's libraries, nothing else", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  const got = t(values(h.run(s, b(LIST.replace("%s", "_G")), b("=g")))[0] as Uint8Array);
  assert.deepEqual(got.split(" "), [...STOCK_51, ...MUSHCLIENT_LIBRARIES].sort());
});

test("bc works on the module engine/vm-host loads", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  const r = values(
    h.run(
      s,
      b('bc.digits(10) return tostring(bc.number("2") ^ 100), tostring(bc.div(1, 3)), bc.version'),
      b("=script"),
    ),
  );
  assert.equal(t(r[0] as Uint8Array), "1267650600228229401496703205376");
  assert.equal(t(r[1] as Uint8Array), "0.3333333333");
  assert.equal(t(r[2] as Uint8Array), "bc library for Lua 5.1 / Apr 2010 / based on bc 7.1.0");
});

test("no _webmush table, and package.loaded holds only libraries", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  assert.deepEqual(values(h.run(s, b("return _webmush, rawget(_G, '_webmush')"), b("=g"))), [
    null,
    null,
  ]);
  const loaded = t(
    values(h.run(s, b(LIST.replace("%s", "package.loaded")), b("=g")))[0] as Uint8Array,
  );
  assert.deepEqual(
    loaded.split(" "),
    [
      "_G",
      "coroutine",
      "debug",
      "io",
      "math",
      "os",
      "package",
      "string",
      "table",
      ...MUSHCLIENT_LIBRARIES,
    ].sort(),
  );
});

test("the start-up wrapper leaves os.setlocale's name, and only it changed", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  const r = values(
    h.run(
      s,
      b(`local n = 0 for k in pairs(os) do n = n + 1 end
return n, os.setlocale("pt_BR"), os.setlocale("C"), os.setlocale(),
  select(2, pcall(os.setlocale, "C", "bogus"))`),
      b("=g"),
    ),
  );
  assert.equal(r[0], 11, "os has its 11 functions");
  assert.equal(r[1], null, "a locale it cannot honour is refused");
  assert.equal(t(r[2] as Uint8Array), "C");
  assert.equal(t(r[3] as Uint8Array), "C");
  assert.match(t(r[4] as Uint8Array), /bad argument #2 to 'setlocale' \(invalid option 'bogus'\)/);
});
