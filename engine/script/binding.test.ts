// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The binding against the real module, with the test
// registry (testing.test.ts), which implements real world functions with
// their real signatures in ways that show what arrived.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorldRegistry } from "../api/world.ts";
import { loadVmHostWith } from "../vm-host/host.ts";
import { PROBE_FACTORY } from "../vm-host/testing.test.ts";
import { bindWorldFunctions } from "./binding.ts";
import { b, boundHost, notes, ok, plain, states, t, TEST_REGISTRY } from "./testing.test.ts";

async function one() {
  const h = await boundHost();
  const s = h.host.createState("world");
  const run = (src: string) => h.host.run(s, b(src), b("=t"));
  return { ...h, s, run };
}

test("every argument kind: names, strings, numbers (numeric strings too), optional kinds and their defaults", async () => {
  const { run } = await one();
  // WindowCreate: a window name (interned) and seven numbers; a number is a string, a numeric string a number
  assert.deepEqual(plain(ok(run(`return WindowCreate(12, 1, 2.5, -3, "4", " 0x10 ", 6, 7)`))), [
    "name:12",
    1,
    2.5,
    -3,
    4,
    16,
    6,
    7,
  ]);
  // AddTrigger: optional string omitted -> "" (bytes), given -> itself; nil -> the default
  assert.deepEqual(plain(ok(run(`return AddTrigger("t", "m", "r", 1, 2, 3, "s")`))), [
    "t",
    "m",
    "r",
    1,
    2,
    3,
    "s",
    "",
  ]);
  assert.deepEqual(plain(ok(run(`return AddTrigger("t", "m", "r", 1, 2, 3, "s", nil)`))), [
    "t",
    "m",
    "r",
    1,
    2,
    3,
    "s",
    "",
  ]);
  assert.deepEqual(plain(ok(run(`return AddTrigger("t", "m", "r", 1, 2, 3, "s", 9)`))), [
    "t",
    "m",
    "r",
    1,
    2,
    3,
    "s",
    "9",
  ]);
  // WindowText: optional boolean (default false): nil, a boolean, a number, a numeric string
  const wt = (x: string) =>
    plain(ok(run(`return select(9, WindowText("w", "f", "x", 1, 2, 3, 4, 5${x}))`)))[0];
  assert.equal(wt(""), false);
  assert.equal(wt(", nil"), false);
  assert.equal(wt(", true"), true);
  assert.equal(wt(", 0"), false);
  assert.equal(wt(", 2"), true);
  assert.equal(wt(', "1"'), true);
  // utils.msgbox: stock luaL_ helpers, four defaults
  assert.deepEqual(plain(ok(run(`return utils.msgbox("hi")`))), ["hi", "MUSHclient", "ok", "!", 1]);
  assert.deepEqual(plain(ok(run(`return utils.msgbox("hi", nil, "yesno", nil, 2)`))), [
    "hi",
    "MUSHclient",
    "yesno",
    "!",
    2,
  ]);
  // utils.glyph_available: argument 2 a number (luaL_checknumber)
  assert.deepEqual(plain(ok(run(`return utils.glyph_available("Arial", "65")`))), ["Arial", 65]);
  // any: absent and nil are different
  assert.deepEqual(plain(ok(run(`return utils.utf8encode(1, nil, "x")`))), [1, null, "x"]);
  assert.deepEqual(plain(ok(run(`return SetOption("a")`))), ["a", "<absent>"]);
});

test("strings holding all 256 byte values: whole where the source reads a length, cut at the first zero byte elsewhere", async () => {
  const { run } = await one();
  const all = `local t = {} for i = 0, 255 do t[#t + 1] = string.char(i) end local s = table.concat(t)`;
  // WindowLoadImageMemory argument 3 is length-aware: every byte arrives
  const r = ok(run(`${all} return select(3, WindowLoadImageMemory("w", "i", s, false))`));
  assert.deepEqual(
    [...(r[0] as Uint8Array)],
    Array.from({ length: 256 }, (_, i) => i),
  );
  // shifted so that the zero byte is in the middle: an ordinary string stops there
  const r2 = ok(
    run(
      `${all} s = s:sub(129) .. s:sub(1, 128) return select(2, AddTrigger("t", s, "r", 1, 2, 3, "s"))`,
    ),
  );
  assert.deepEqual(
    [...(r2[0] as Uint8Array)],
    Array.from({ length: 128 }, (_, i) => i + 128),
  );
  // "any" carries the string whole (SendPkt)
  const r3 = ok(run(`${all} return SendPkt(s)`));
  assert.equal((r3[0] as Uint8Array).length, 256);
  // and bytes that are not UTF-8 come back unchanged
  assert.deepEqual(
    [...(ok(run(`return select(2, SetOption("a", "\\255\\254\\0\\128"))`))[0] as Uint8Array)],
    [255, 254, 0, 128],
  );
});

test("a name seen twice is converted once (per state)", async () => {
  const { host, binding, run } = await one();
  const before = binding.nameConversions;
  ok(run(`for i = 1, 100 do SetVariable("hp", tostring(i)) end return GetVariable("hp")`));
  assert.equal(binding.nameConversions - before, 1, "one name, 101 calls, one conversion");
  ok(run(`SetVariable("mana", "1") GetVariable("mana") GetVariable("hp")`));
  assert.equal(binding.nameConversions - before, 2);
  const other = host.createState("plugin");
  ok(host.run(other, b(`return GetVariable("hp"), GetVariable("hp")`), b("=t")));
  assert.equal(binding.nameConversions - before, 3, "another state converts its own once");
  // a name with a zero byte is cut, as MUSHclient's C string is
  assert.deepEqual(
    plain(ok(run(`SetVariable("a\\0b", "x") return GetVariable("a"), GetVariable("a\\0c")`))),
    ["x", "x"],
  );
});

test("variadic arguments: joined (from 1 and from 2), groups of three, repeats, pass-through", async () => {
  const { run } = await one();
  notes.length = 0;
  ok(
    run(
      `Note("a", 1, nil, true, 2.5, setmetatable({}, {__tostring = function () return "T" end}))`,
    ),
  );
  assert.deepEqual(notes, [{ owner: "world", text: "a1niltrue2.5T" }]);
  // each piece is cut at its zero byte, as concatArgs's std::string += does
  ok(run(`Note("x\\0y", "z")`));
  assert.equal(notes[1]?.text, "xz");
  ok(run(`Note()`));
  assert.equal(notes[2]?.text, "");
  const e = run(`Note(setmetatable({}, {__tostring = function () return {} end}))`);
  assert.equal(e.kind, "error");
  assert.match(
    t((e as { message: Uint8Array }).message),
    /^t:1: 'tostring' must return a string to be concatenated$/,
  );
  // from 2: argument 1 is checked after the join ("2..", 1)
  assert.deepEqual(plain(ok(run(`return AppendToNotepad("title", "a", 1, "b")`))), [
    "title",
    "a1b",
  ]);
  // groups: text, background, foreground per group (the colours optional)
  assert.deepEqual(plain(ok(run(`return ColourNote("red", nil, "t1", "", "blue", "t2")`))), [
    "red",
    "",
    "t1",
    "",
    "blue",
    "t2",
  ]);
  // a trailing partial group: its text is missing
  const p = run(`return ColourNote("red", "", "t1", "green")`);
  assert.match(
    t((p as { message: Uint8Array }).message),
    /bad argument #6 to 'ColourNote' \(string expected, got no value\)/,
  );
  assert.deepEqual(plain(ok(run(`return ColourNote()`))), []);
  // repeat: every argument a number
  assert.equal(t(ok(run(`return ANSI(1, 2.7, "3")`))[0] as Uint8Array), "\x1b[1;2;3m");
  const a = run(`return ANSI(1, "x")`);
  assert.match(
    t((a as { message: Uint8Array }).message),
    /bad argument #2 to 'ANSI' \(number expected, got string\)/,
  );
});

test('"any" arguments with nested tables, and several return values of every kind', async () => {
  const { run } = await one();
  const tbl = plain(
    ok(run(`return select(2, SetOption("a", {1, {2, {3}}, k = "v", [true] = false}))`)),
  )[0] as {
    array: unknown[];
    keyed: unknown[];
  };
  assert.deepEqual(tbl.array, [
    1,
    {
      kind: "table",
      array: [2, { kind: "table", array: [3], keyed: [] }],
      keyed: [],
    },
  ]);
  assert.equal(tbl.keyed.length, 2);
  // functions inside a table arrive as placeholders (the echo shows them as text)
  assert.deepEqual(plain(ok(run(`return select(2, SetOption("a", {print}))`))), [
    { kind: "table", array: ["<placeholder function>"], keyed: [] },
  ]);
  // GetInfo (test registry): number, string, boolean, nil, table, and the argument count
  assert.deepEqual(
    plain(
      ok(
        run(`local a, b, c, d, e, f = GetInfo(5, 6, 7)
return a, b, c, d, type(e), e[1], e[2], e.k, f, select("#", GetInfo(1))`),
      ),
    ),
    [5, "two", true, null, "table", 1, "two", true, 3, 6],
  );
});

test("a raised error, a thrown exception contained, and the state afterwards", async () => {
  const { run, log } = await one();
  const r = run(`return Hash("x")`);
  assert.equal(r.kind, "error");
  assert.equal(t((r as { message: Uint8Array }).message), "t:1: boom");
  assert.deepEqual(plain(ok(run(`return pcall(Hash, "x")`))), [false, "boom"]);
  const e = run(`local ok, m = pcall(Trim, "x") return ok, m`);
  assert.deepEqual(plain(ok(e)), [false, "internal error in Trim"]);
  const ex = log.find((x) => x.kind === "exception");
  assert.equal(ex?.name, "Trim");
  assert.match(String((ex as { error: Error }).error.message), /a deliberate bug/);
  // the module and the state are fine
  assert.deepEqual(
    plain(
      ok(
        run(
          `local n = 0 for i = 1, 1000 do n = n + select(2, pcall(Trim, "x")):len() end return n, (WindowCreate("w", 1, 2, 3, 4, 5, 6, 7))`,
        ),
      ),
    ),
    [22000, "name:w"],
  );
});

test("the calling plugin is identified, with two states calling in turn", async () => {
  const { host } = await boundHost();
  const A = host.createState("world");
  const B = host.createState("plugin-b");
  notes.length = 0;
  for (let i = 0; i < 3; i++) {
    ok(host.run(A, b(`SetVariable("who", "A${i}") Note("from A")`), b("=a")));
    ok(host.run(B, b(`SetVariable("who", "B${i}") Note("from B")`), b("=b")));
  }
  assert.deepEqual(plain(ok(host.run(A, b(`return GetVariable("who")`), b("=a")))), ["A2"]);
  assert.deepEqual(plain(ok(host.run(B, b(`return GetVariable("who")`), b("=b")))), ["B2"]);
  assert.deepEqual(
    notes.map((n) => n.owner),
    ["world", "plugin-b", "world", "plugin-b", "world", "plugin-b"],
  );
  // from a coroutine, the call is still its state's
  ok(host.run(B, b(`coroutine.wrap(function () SetVariable("who", "co") end)()`), b("=b")));
  assert.deepEqual(plain(ok(host.run(B, b(`return GetVariable("who")`), b("=b")))), ["co"]);
  assert.deepEqual(plain(ok(host.run(A, b(`return GetVariable("who")`), b("=a")))), ["A2"]);
});

test("a re-entry is charged with the table's weight, and capped with C stack overflow", async () => {
  // the test build, for _webmush.nccalls() (the running thread's nesting count)
  const host = await loadVmHostWith(PROBE_FACTORY);
  bindWorldFunctions(host, { registries: [TEST_REGISTRY], log: () => {} });
  const A = host.createState("world");
  const B = host.createState("plugin-b");
  states.set("world", A);
  states.set("plugin-b", B);
  const src = `function count() return _webmush.nccalls() end
function probe()
  local before = _webmush.nccalls()
  local code, nested = CallPlugin("world", "count")
  return before, code, nested, _webmush.nccalls()
end
function deeper(n) local r = CallPlugin("world", "deeper", n + 1) if type(r) ~= "number" then return n end return r end
function deeper2(n) local code, v = CallPlugin("world", "deeper2", n + 1) if code ~= 0 then return n end return v end`;
  ok(host.run(A, b(src), b("=s")));
  ok(host.run(B, b(src), b("=s")));
  const [before, code, nested, after] = ok(host.call(A, b("probe"))) as number[];
  assert.equal(code, 0);
  assert.equal(
    nested,
    (before as number) + host.limits.reentryWeight,
    "each nested re-entry is charged the limits table's re-entry weight",
  );
  assert.equal(after, before, "the charge is undone");
  // recursion through CallPlugin: each level re-enters Lua from the world
  // function; past the cap of nested re-entries the host refuses and the
  // world function raises "C stack overflow" in the script that called it
  const countBefore = ok(host.call(A, b("count")))[0];
  const direct = host.run(
    A,
    b(`local depth, err = 0, nil
function rec()
  depth = depth + 1
  local ok, e = pcall(CallPlugin, "world", "rec")
  if not ok then err = e end
  return 0
end
rec()
return depth, err`),
    b("=r"),
  );
  const [depth, msg] = plain(ok(direct)) as [number, unknown];
  console.log(`re-entry recursion: depth ${depth}, ${JSON.stringify(msg)}`);
  assert.equal(depth, host.limits.reentryCap + 1);
  assert.equal(msg, "C stack overflow");
  // the state is usable afterwards
  assert.equal(ok(host.call(A, b("count")))[0], countBefore);
});

test("context: owner, name as the script sees it, argument count, host", async () => {
  const seen: unknown[] = [];
  const reg: WorldRegistry = {
    owner: "test",
    functions: {
      "world.GetInfo": {
        status: "done",
        implementation: (c) => (seen.push([c.owner, c.name, c.argumentCount, c.state.id]), 0),
      },
      "utils.info": {
        status: "done",
        implementation: (c) => (seen.push([c.owner, c.name, c.argumentCount]), 0),
      },
    },
  };
  const { host } = await boundHost([reg]);
  const s = host.createState("plugin-x");
  ok(host.run(s, b(`GetInfo(1, nil, nil) utils.info()`), b("=t")));
  assert.deepEqual(seen, [
    ["plugin-x", "GetInfo", 3, s.id],
    ["plugin-x", "utils.info", 0],
  ]);
});

test("a module death inside a world function's re-entry is a death, not an internal error", async () => {
  // the test build with its depth limits switched off, so that deep recursion
  // exhausts the module's stack and kills it
  const host = await loadVmHostWith(
    PROBE_FACTORY,
    {},
    {
      limitsOverride: { luaNesting: 50000, parserNesting: 50000 },
    },
  );
  const log: unknown[] = [];
  bindWorldFunctions(host, { registries: [TEST_REGISTRY], log: (e) => log.push(e) });
  const A = host.createState("world");
  states.set("world", A);
  ok(
    host.run(
      A,
      b(
        `function deep() local function g(n) return (string.gsub("x", "x", function () return g(n + 1) end)) end return g(1) end`,
      ),
      b("=s"),
    ),
  );
  assert.throws(
    () => host.run(A, b(`return CallPlugin("world", "deep")`), b("=d")),
    (e: unknown) => (e as Error).name === "VmDeadError",
  );
  assert.ok(host.death !== null);
  assert.equal(host.death?.nesting.length, 2, "the run and the nested call");
  assert.deepEqual(log, [], "not logged as an exception");
});
