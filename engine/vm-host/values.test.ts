// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Values of every kind round-trip through `call`,
// including strings holding all 256 byte values, a string that is not valid
// UTF-8, nested tables, and numbers that are not integers. Also: what comes
// back for values that cannot cross, and what is refused going in.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LuaTable, LuaValue, VmHost, VmState } from "../api/vm.ts";
import { loadVmHost } from "./host.ts";
import { b, show, values } from "./testing.test.ts";

async function setup(): Promise<{ h: VmHost; s: VmState }> {
  const h = await loadVmHost();
  const s = h.createState("world");
  const r = h.run(
    s,
    b(`
function echo(...) return ... end
function count(...) return select("#", ...) end
function describe(v)
  if type(v) ~= "table" then return type(v) end
  local n = 0 for _ in pairs(v) do n = n + 1 end
  return "table:" .. n .. ":" .. #v
end
`),
    b("=setup"),
  );
  assert.equal(r.kind, "ok");
  return { h, s };
}

/** Tables compare with their keyed part in a fixed order (Lua's is not). */
function canon(v: LuaValue): unknown {
  if (v instanceof Uint8Array) return { bytes: [...v] };
  if (typeof v === "number") return Object.is(v, -0) ? "-0" : Number.isNaN(v) ? "NaN" : v;
  if (v === null || typeof v === "boolean") return v;
  if (v.kind === "placeholder") return { placeholder: v.what };
  const keyed = v.keyed.map(([k, x]) => [canon(k), canon(x)]);
  keyed.sort((p, q) => (JSON.stringify(p[0]) < JSON.stringify(q[0]) ? -1 : 1));
  return { array: v.array.map(canon), keyed };
}

const table = (array: LuaValue[], keyed: [LuaValue, LuaValue][] = []): LuaTable => ({
  kind: "table",
  array,
  keyed,
});

test("scalars round-trip: nil, booleans, integers and non-integers, -0, NaN, infinities", async () => {
  const { h, s } = await setup();
  const args: LuaValue[] = [
    null,
    true,
    false,
    0,
    -0,
    1,
    -1,
    0.1,
    1 / 3,
    -2.5e-300,
    2 ** 53,
    2 ** 53 + 2,
    Number.MAX_VALUE,
    Number.MIN_VALUE,
    Infinity,
    -Infinity,
    NaN,
    null,
  ];
  const got = values(h.call(s, b("echo"), args));
  assert.equal(got.length, args.length, "trailing nils are kept");
  assert.deepEqual(got.map(canon), args.map(canon));
  assert.deepEqual(values(h.call(s, b("count"), [null, null, null])), [3]);
});

test("strings are bytes: all 256 byte values, invalid UTF-8, empty, long", async () => {
  const { h, s } = await setup();
  const all = new Uint8Array(256).map((_, i) => i);
  const invalid = new Uint8Array([0xff, 0xfe, 0xc3, 0x28, 0xa0, 0xa1, 0xe2, 0x28, 0xa1, 0x00]);
  const cp1252 = new Uint8Array([0x93, 0x48, 0x69, 0x94, 0x20, 0x80]); // “Hi” € in Windows-1252
  const long = new Uint8Array(1 << 20).map((_, i) => (i * 7) & 0xff);
  const args = [all, invalid, cp1252, new Uint8Array(0), long];
  const got = values(h.call(s, b("echo"), args));
  assert.deepEqual(got.map(canon), args.map(canon));
  // Lua sees the same bytes
  assert.deepEqual(values(h.call(s, b("string.byte"), [all, 1, 256])), [...all]);
});

test("nested tables round-trip, with array and keyed parts", async () => {
  const { h, s } = await setup();
  const inner = table([b("x"), 2.5], [[b("deep"), table([table([true])])]]);
  const arg = table(
    [1, b("two"), inner, false],
    [
      [b("name"), b("\xff")],
      [10, b("ten")],
      [1.5, b("one and a half")],
      [-1, b("minus one")],
      [true, b("true key")],
      [table([1]), b("a table as key")],
      [b(""), b("empty-string key")],
    ],
  );
  const got = values(h.call(s, b("echo"), [arg]));
  assert.deepEqual(canon(got[0] as LuaValue), canon(arg));
  // Lua sees 4 array entries and 11 pairs in all
  assert.deepEqual(show(values(h.call(s, b("describe"), [arg]))), ["<table:11:4>"]);
});

test("a table built in Lua comes back in two parts", async () => {
  const { h, s } = await setup();
  const r = h.run(
    s,
    b("local t = { 'a', 'b', nil, 'd', x = 1 } t[2.5] = 'f' return t, {}, { [1] = 1, [3] = 3 }"),
    b("=t"),
  );
  const [t1, t2, t3] = values(r).map(canon);
  assert.deepEqual(t1, {
    array: [{ bytes: [97] }, { bytes: [98] }],
    keyed: [
      [2.5, { bytes: [102] }],
      [4, { bytes: [100] }],
      [{ bytes: [120] }, 1],
    ],
  });
  assert.deepEqual(t2, { array: [], keyed: [] });
  assert.deepEqual(t3, { array: [1], keyed: [[3, 3]] });
});

test("values that cannot cross come back as placeholders", async () => {
  const { h, s } = await setup();
  const r = h.run(
    s,
    b(`local cyc = {} cyc.self = cyc
local deep = {} local d = deep for i = 1, 150 do d[1] = {} d = d[1] end
local shared = { 1 }
return print, coroutine.create(function () end), io.stdout, newproxy(), cyc, deep,
  { shared, shared }`),
    b("=t"),
  );
  const v = values(r);
  assert.deepEqual(v.slice(0, 4).map(canon), [
    { placeholder: "function" },
    { placeholder: "thread" },
    { placeholder: "userdata" },
    { placeholder: "userdata" },
  ]);
  assert.deepEqual(canon(v[4] as LuaValue), {
    array: [],
    keyed: [[{ bytes: [...b("self")] }, { placeholder: "cycle" }]],
  });
  // depth: the top table is level 0; the table at level 100 is a placeholder
  let d = v[5] as LuaValue;
  let levels = 0;
  while (d !== null && typeof d === "object" && !(d instanceof Uint8Array) && d.kind === "table") {
    d = d.array[0] ?? null;
    levels++;
  }
  assert.equal(levels, 100);
  assert.deepEqual(canon(d), { placeholder: "deep" });
  // a table met twice (not a cycle) is copied twice
  assert.deepEqual(canon(v[6] as LuaValue), {
    array: [
      { array: [1], keyed: [] },
      { array: [1], keyed: [] },
    ],
    keyed: [],
  });
});

test("arguments that cannot cross are refused before anything runs", async () => {
  const { h, s } = await setup();
  const cyc: { kind: "table"; array: LuaValue[]; keyed: [] } = {
    kind: "table",
    array: [],
    keyed: [],
  };
  cyc.array.push(cyc);
  let deep: LuaTable = table([]);
  for (let i = 0; i < 100; i++) deep = table([deep]);
  const refused: [string, LuaValue][] = [
    ["placeholder", { kind: "placeholder", what: "function" }],
    ["cycle", cyc],
    ["101 levels", deep],
    ["nil key", table([], [[null, 1]])],
    ["NaN key", table([], [[NaN, 1]])],
  ];
  for (const [name, v] of refused) {
    assert.throws(() => h.call(s, b("echo"), [v]), TypeError, name);
  }
  let ok: LuaTable = table([]);
  for (let i = 0; i < 99; i++) ok = table([ok]);
  assert.equal(h.call(s, b("echo"), [ok]).kind, "ok", "100 levels cross");
  assert.equal(h.run(s, b("return 1"), b("=t")).kind, "ok");
});
