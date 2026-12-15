// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// MUSHclient's arrays through the real VM: every function, its codes for a
// missing array, a missing key, a bad delimiter and an odd count, the key
// order (numbers as numbers, before text), escaped delimiters, the table
// form of ArrayImport, and that each plugin has arrays of its own.

import assert from "node:assert/strict";
import { test } from "node:test";
import { compareKeys } from "./functions/arrays.ts";
import { pluginXml, testWorld, worldXml } from "./world-testing.test.ts";

test("keys order as MUSHclient's array_less", () => {
  const keys = ["b", "10", "a", "2", "-5", "+3", "B", "", "1x"];
  keys.sort(compareKeys);
  assert.deepEqual(keys, ["-5", "2", "+3", "10", "", "1x", "B", "a", "b"]);
  assert.equal(compareKeys("1", "01"), 0);
  assert.equal(compareKeys("99999999999999999999", "9223372036854775807"), 0);
});

test("create, set, get, sizes and the codes for what is missing", async () => {
  const w = await testWorld({});
  assert.deepEqual(
    w.lua(
      null,
      `return ArrayCreate ("a"), ArrayCreate ("a"), ArrayCount (), ArrayExists ("a"),
              ArrayExists ("b"), ArraySet ("a", "k", "v"), ArraySet ("a", "k", "w"),
              ArraySet ("b", "k", "v"), ArrayGet ("a", "k"), ArrayGet ("a", "x"),
              ArrayGet ("b", "k"), ArraySize ("a"), ArraySize ("b"),
              ArrayKeyExists ("a", "k"), ArrayKeyExists ("a", "x"), ArrayKeyExists ("b", "k")`,
    ),
    [0, 30056, 1, true, false, 0, 30061, 30057, "w", null, null, 1, 0, true, false, false],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return ArrayDeleteKey ("a", "x"), ArrayDeleteKey ("b", "k"), ArrayDeleteKey ("a", "k"),
              ArraySize ("a"), ArrayClear ("b"), ArrayClear ("a"), ArrayDelete ("b"),
              ArrayDelete ("a"), ArrayCount ()`,
    ),
    [30062, 30057, 0, 0, 30057, 0, 30057, 0, 0],
  );
});

test("lists, first and last keys, in key order; nil when empty or missing", async () => {
  const w = await testWorld({});
  w.lua(
    null,
    `ArrayCreate ("z") ArrayCreate ("10") ArrayCreate ("9")
     ArraySet ("z", "b", "2") ArraySet ("z", "10", "ten") ArraySet ("z", "9", "nine")
     ArraySet ("z", "a", "1") ArraySet ("z", "09", "again")`,
  );
  assert.deepEqual(
    w.lua(
      null,
      `local function j (t) return t and table.concat (t, "|") or "nil" end
       return j (ArrayListAll ()), j (ArrayListKeys ("z")), j (ArrayListValues ("z")),
              ArrayGetFirstKey ("z"), ArrayGetLastKey ("z"), j (ArrayListKeys ("9")),
              j (ArrayListKeys ("nope")), ArrayGetFirstKey ("9"), ArrayGetLastKey ("nope"),
              ArrayGet ("z", "9")`,
    ),
    ["9|10|z", "9|10|a|b", "again|ten|1|2", "9", "b", "nil", "nil", null, null, "again"],
  );
  assert.deepEqual(
    w.lua(
      null,
      `local t = ArrayList ("z") local n = 0 for _ in pairs (t) do n = n + 1 end
       return n, t ["9"], t.a, select ("#", ArrayList ("nope"))`,
    ),
    [4, "again", "1", 0],
  );
});

test("export escapes backslashes and the delimiter; import reverses it", async () => {
  const w = await testWorld({});
  w.lua(
    null,
    `ArrayCreate ("a")
     ArraySet ("a", "nick,has a \\\\in his house", " with,fish,and\\\\,chips ")
     ArraySet ("a", "z", "oh, nothing")`,
  );
  const exported = w.lua(null, `return ArrayExport ("a", ","), ArrayExportKeys ("a")`);
  assert.deepEqual(exported, [
    "nick\\,has a \\\\in his house, with\\,fish\\,and\\\\\\,chips ,z,oh\\, nothing",
    "nick\\,has a \\\\in his house,z",
  ]);
  assert.deepEqual(
    w.lua(
      null,
      `ArrayCreate ("b")
       local r = ArrayImport ("b", ArrayExport ("a", "|"), "|")
       return r, ArrayExport ("b", "|") == ArrayExport ("a", "|"), ArrayGet ("b", "z")`,
    ),
    [0, true, "oh, nothing"],
  );
  assert.deepEqual(
    w.lua(
      null,
      `ArrayCreate ("e")
       return ArrayExport ("e", "||"), ArrayExport ("a", "||"), ArrayExport ("a", "\\\\"),
              ArrayExport ("nope"), ArrayExportKeys ("nope", ","), ArrayExportKeys ("a", "")`,
    ),
    ["", 30060, 30060, 30057, 30057, 30060],
  );
});

test("import: pairs, duplicates, odd counts, bad delimiters, missing arrays, tables", async () => {
  const w = await testWorld({});
  w.lua(null, `ArrayCreate ("a")`);
  assert.deepEqual(
    w.lua(
      null,
      `return ArrayImport ("a", "nick,blah,helen,aaaa"), ArrayImport ("a", "nick,x", ","),
              ArrayImport ("a", "a,b,c"), ArrayImport ("a", "a;b", ";;"),
              ArrayImport ("a", "a\\\\b", "\\\\"), ArrayImport ("nope", "a,b"),
              ArrayImport ("nope", "a,b", "xx"), ArrayImport ("a", ""), ArraySize ("a"),
              ArrayGet ("a", "nick"), ArrayImport ("a", "01,one,1,uno"), ArrayExportKeys ("a")`,
    ),
    [0, 30059, 30058, 30060, 30060, 30057, 30060, 0, 2, "x", 30059, "01,helen,nick"],
  );
  assert.deepEqual(
    w.lua(
      null,
      `ArrayCreate ("t")
       return ArrayImport ("t", { k = "v", n = 5 }), ArrayGet ("t", "n"),
              ArrayImport ("t", { k = "w" }), ArrayGet ("t", "k"), ArrayImport ("nope", {})`,
    ),
    [0, "5", 30059, "w", 30057],
  );
  assert.match(
    String(w.lua(null, `local ok, e = pcall (ArrayImport, "t", { "x" }) return e`)[0]),
    /table must have string keys/,
  );
  assert.match(
    String(w.lua(null, `local ok, e = pcall (ArrayImport, "t", true) return e`)[0]),
    /bad argument #2 to '.*' \(string expected, got boolean\)/,
  );
  assert.match(
    String(w.lua(null, `local ok, e = pcall (ArrayImport, "t", true, {}) return e`)[0]),
    /bad argument #3 to '.*' \(string expected, got table\)/,
  );
  assert.match(
    String(w.lua(null, `local ok, e = pcall (ArrayCreate) return e`)[0]),
    /bad argument #1 to '.*' \(string expected, got no value\)/,
  );
});

test("each plugin has its own arrays, and the world its own", async () => {
  const id = "a1a1a1a1a1a1a1a1a1a1a1a1";
  const w = await testWorld({
    worldFile: "worlds\\w.mcl",
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["p.xml"] }),
      "worlds\\plugins\\p.xml": pluginXml({ name: "p", id, script: "x = 1" }),
    },
  });
  w.lua(null, `ArrayCreate ("shared")`);
  assert.deepEqual(w.lua(id, `return ArrayExists ("shared"), ArrayCreate ("shared")`), [false, 0]);
  assert.deepEqual(w.lua(null, `return ArrayCount ()`), [1]);
  assert.deepEqual(w.lua(id, `return ArrayCount ()`), [1]);
});
