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
    [0, 30055, 1, true, false, 0, 30060, 30056, "w", null, null, 1, 0, true, false, false],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return ArrayDeleteKey ("a", "x"), ArrayDeleteKey ("b", "k"), ArrayDeleteKey ("a", "k"),
              ArraySize ("a"), ArrayClear ("b"), ArrayClear ("a"), ArrayDelete ("b"),
              ArrayDelete ("a"), ArrayCount ()`,
    ),
    [30061, 30056, 0, 0, 30056, 0, 30056, 0, 0],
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
    ["", 30059, 30059, 30056, 30056, 30059],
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
    [0, 30058, 30057, 30059, 30059, 30056, 30059, 0, 2, "x", 30058, "01,helen,nick"],
  );
  assert.deepEqual(
    w.lua(
      null,
      `ArrayCreate ("t")
       return ArrayImport ("t", { k = "v", n = 5 }), ArrayGet ("t", "n"),
              ArrayImport ("t", { k = "w" }), ArrayGet ("t", "k"), ArrayImport ("nope", {})`,
    ),
    [0, "5", 30058, "w", 30056],
  );
  assert.match(
    String(w.lua(null, `local ok, e = pcall (ArrayImport, "t", { "x" }) return e`)[0]),
    /table must have string keys/,
  );
  assert.match(
    String(w.lua(null, `local ok, e = pcall (ArrayImport, "t", { a = "1", b = {} }) return e`)[0]),
    /table values must be strings or numbers$/,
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

test("a table value that is not a string or number keeps the pairs before it", async () => {
  const w = await testWorld({});
  assert.deepEqual(
    w.lua(
      null,
      `ArrayCreate ("t")
       local t = {}
       for i = 1, 20 do t ["k" .. i] = "v" .. i end
       t.bad = true
       local before = {}
       for k in pairs (t) do
         if k == "bad" then break end
         before [#before + 1] = k
       end
       table.sort (before)
       local ok, e = pcall (ArrayImport, "t", t)
       local kept = ArrayListKeys ("t") or {}
       return ok, e, #before > 0, table.concat (kept, ",") == table.concat (before, ",")`,
    ),
    [false, "table values must be strings or numbers", true, true],
  );
});

test("the codes and their descriptions match error_code and error_desc", async () => {
  const w = await testWorld({});
  assert.deepEqual(
    w.lua(
      null,
      `ArrayCreate ("a") ArraySet ("a", "k", "v")
       local function same (got, name) return got == error_code [name] and error_desc [got] end
       return same (ArrayCreate ("a"), "eArrayAlreadyExists"),
              same (ArrayClear ("nope"), "eArrayDoesNotExist"),
              same (ArrayImport ("a", "x"), "eArrayNotEvenNumberOfValues"),
              same (ArrayImport ("a", "k,w"), "eImportedWithDuplicates"),
              same (ArrayExport ("a", "\\\\"), "eBadDelimiter"),
              same (ArraySet ("a", "k", "v"), "eSetReplacingExistingValue"),
              same (ArrayDeleteKey ("a", "nope"), "eKeyDoesNotExist")`,
    ),
    [
      "That array already exists",
      "That array does not exist",
      "Values to be imported into array are not in pairs",
      "Import succeeded, however some values were overwritten",
      "Import/export delimiter must be a single character, other than backslash",
      "Array element set, existing value overwritten",
      "Array key does not exist",
    ],
  );
});

test("an import with no free byte for an escaped delimiter returns 30062", async () => {
  const w = await testWorld({});
  assert.deepEqual(
    w.lua(
      null,
      `ArrayCreate ("a")
       local b = {}
       for i = 1, 255 do b [#b + 1] = string.char (i) end
       local r = ArrayImport ("a", "k\\\\,x," .. table.concat (b))
       return r, r == error_code.eCannotImport, error_desc [r], ArraySize ("a")`,
    ),
    [30062, true, "Cannot import because cannot find unused temporary character", 0],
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
