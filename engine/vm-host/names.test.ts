// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Dotted names, missing names, `has` and `lookup`, with
// MUSHclient's lookup (Utilities.cpp, GetNestedFunction).

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadVmHost } from "./host.ts";
import { b, show, values } from "./testing.test.ts";

test("dotted names, missing names and has", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  assert.equal(
    h.run(
      s,
      b(`calls = 0
function top(x) calls = calls + 1 return "top", x end
a = { b = { c = function (...) calls = calls + 1 return "abc", ... end }, n = 5 }
a[""] = { f = function () return "empty part" end }
m = setmetatable({}, { __index = function (t, k) return function () return k end end })
s = "str"`),
      b("=setup"),
    ).kind,
    "ok",
  );
  const found: [string, unknown[]][] = [
    ["top", ["<top>", 1]],
    ["a.b.c", ["<abc>", 1]],
    [" a . b . c ", ["<abc>", 1]],
    ["\ta.b.c\r\n", ["<abc>", 1]],
    ["a..f", ["<empty part>"]],
    ["m.anything", ["<anything>"]],
    ["string.len", [1]],
    ["a.b.c\0ignored", ["<abc>", 1]],
  ];
  for (const [name, want] of found) {
    assert.equal(h.has(s, b(name)), true, `has ${JSON.stringify(name)}`);
    assert.deepEqual(show(values(h.call(s, b(name), [1]))), want, name);
  }
  const missing = [
    "nope",
    "",
    "   ",
    "a",
    "a.b",
    "a.n",
    "a.b.c.d",
    "top.x",
    "s.len",
    "a.nope.c",
    "string.nope",
    ".top",
    "top.",
  ];
  for (const name of missing) {
    assert.equal(h.has(s, b(name)), false, `has ${JSON.stringify(name)}`);
    assert.deepEqual(show(h.call(s, b(name), [1])), { kind: "missing" }, name);
  }
  // has never calls the function; missing is not an error and runs nothing
  const [calls] = values(h.run(s, b("return calls"), b("=x")));
  assert.equal(calls, 5, "only the calls of the five found names that count");
});

test("an error inside a lookup is an error outcome for call and false for has", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  h.run(s, b("bad = setmetatable({}, { __index = function () error('no index') end })"), b("=x"));
  assert.equal(h.has(s, b("bad.x")), false);
  const r = h.call(s, b("bad.x"));
  assert.equal(r.kind, "error");
});

test("lookup tells a function found, a name not found, and an error with its value", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  h.run(
    s,
    b(`bad = setmetatable({}, { __index = function () error('no index') end })
odd = setmetatable({}, { __index = function () error({}) end })
num = setmetatable({}, { __index = function () error(7, 0) end })
via = setmetatable({}, { __index = function () return print end })`),
    b("=x"),
  );
  assert.deepEqual(h.lookup(s, b("print")), { kind: "found" });
  assert.deepEqual(h.lookup(s, b("via.anything")), { kind: "found" });
  assert.deepEqual(h.lookup(s, b("nope")), { kind: "missing" });
  assert.deepEqual(h.lookup(s, b("bad.x")), { kind: "error", message: b("x:1: no index") });
  assert.deepEqual(h.lookup(s, b("odd.x")), { kind: "error", message: null });
  assert.deepEqual(h.lookup(s, b("num.x")), { kind: "error", message: b("7") });
  assert.equal(h.has(s, b("bad.x")), false);
  assert.equal(h.has(s, b("odd.x")), false);
});
