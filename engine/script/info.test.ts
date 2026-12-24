// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// World options, GetInfo, the output buffer readers, the connection, random
// numbers, colours and small utilities, against the real VM and core, with
// MUSHclient's return codes and edge cases.

import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginXml, testWorld, worldXml } from "./world-testing.test.ts";
import { ANSWERED_SELECTORS, knownSelector, luaStringToNumber } from "./functions/info.ts";
import { MersenneTwister } from "./random.ts";

const P = "cccccccccccccccccccccccc";

async function world(clockStart?: number) {
  return await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["p.xml"] }),
      "worlds\\plugins\\p.xml": pluginXml({ name: "Pee", id: P, script: "x = 1" }),
    },
    worldFile: "worlds\\w.mcl",
    ...(clockStart === undefined ? {} : { clockStart }),
  });
}

test("GetOption, SetOption and their codes", async () => {
  const w = await world();
  assert.deepEqual(w.lua(null, `return GetOption ("wrap_column")`), [80]);
  assert.deepEqual(w.lua(null, `return GetOption ("  WRAP_Column ")`), [80]);
  assert.deepEqual(w.lua(null, `return GetOption ("no_such_option")`), [-1]);
  assert.deepEqual(w.lua(null, `return SetOption ("no_such_option", 1)`), [30025]);
  assert.deepEqual(w.lua(null, `return SetOption ("wrap_column", 100000)`), [30026]);
  assert.deepEqual(
    w.lua(null, `return SetOption ("wrap_column", "120"), GetOption ("wrap_column")`),
    [0, 120],
  );
  assert.deepEqual(
    w.lua(null, `return SetOption ("enable_timers", false), GetOption ("enable_timers")`),
    [0, 0],
  );
  assert.deepEqual(
    w.lua(null, `return SetOption ("enable_timers", nil), GetOption ("enable_timers")`),
    [0, 0],
  );
  assert.throws(
    () => w.lua(null, `return SetOption ("wrap_column", {})`),
    /bad argument #2 to 'SetOption' \(number expected, got table\)/,
  );
});

test("options a plugin may not read or write", async () => {
  const w = await world();
  // "id" may be read; "password" always reads as empty
  assert.deepEqual(w.lua(null, `return GetAlphaOption ("password")`), [""]);
  assert.deepEqual(w.lua(null, `return GetAlphaOption ("nonsense")`), [null]);
  assert.deepEqual(w.lua(null, `return SetAlphaOption ("nonsense", "x")`), [30025]);
  assert.deepEqual(
    w.lua(null, `return SetAlphaOption ("player", "Bob"), GetAlphaOption ("player")`),
    [0, "Bob"],
  );
  const specs = w.core.model.options.numericSpecs;
  const forbiddenWrite = specs.find((o) => (o.flags & 0x200000) !== 0);
  if (forbiddenWrite !== undefined) {
    assert.deepEqual(w.lua(P, `return SetOption ("${forbiddenWrite.name}", 0)`), [30032]);
  }
  const forbiddenRead = specs.find((o) => (o.flags & 0x100000) !== 0);
  if (forbiddenRead !== undefined) {
    assert.deepEqual(w.lua(P, `return GetOption ("${forbiddenRead.name}")`), [-1]);
    assert.notDeepEqual(w.lua(null, `return GetOption ("${forbiddenRead.name}")`), [-1]);
  }
});

test("the option lists are MUSHclient's tables, in order", async () => {
  const w = await world();
  const [n] = w.lua(null, `local t = GetOptionList (); return #t, t[1]`);
  assert.equal(n, w.core.model.options.numericSpecs.length);
  assert.deepEqual(w.lua(null, `return GetAlphaOptionList ()[1]`), [
    w.core.model.options.alphaSpecs[0]?.name,
  ]);
});

test("GetInfo: options, folders, counts, times, unknown and unbuilt selectors", async () => {
  const w = await world();
  assert.deepEqual(w.lua(null, `return GetInfo (1), GetInfo (2), GetInfo (28)`), [
    "mud.example",
    "Test World",
    "Lua",
  ]);
  assert.deepEqual(w.lua(null, `return GetInfo (57), GetInfo (58), GetInfo (60), GetInfo (85)`), [
    ".\\worlds\\",
    ".\\logs\\",
    ".\\worlds\\plugins\\",
    ".\\worlds\\plugins\\state\\",
  ]);
  assert.deepEqual(w.lua(null, `return GetInfo (0), GetInfo (90), GetInfo (116), GetInfo (311)`), [
    null,
    null,
    null,
    null,
  ]);
  assert.throws(
    () => w.lua(null, `return GetInfo (80)`),
    /selector 80 of GetInfo is not implemented in WebMUSH yet/,
  );
  w.lua(P, `SetVariable ("a", "1"); SetVariable ("b", "2")`);
  assert.deepEqual(w.lua(P, `return GetInfo (218)`), [2]);
  assert.deepEqual(w.lua(null, `return GetInfo (106), GetInfo (304)`), [
    true,
    Math.floor(w.clock.now() / 1000),
  ]);
  for (const n of ANSWERED_SELECTORS) assert.ok(knownSelector(n), `selector ${n}`);
});

test("buffer readers after notes", async () => {
  const w = await world();
  w.lua(null, `ColourNote ("red", "blue", "hello ", "white", "", "world")`);
  w.lua(null, `Hyperlink ("go north", "north", "walk", "", "")`);
  w.lua(null, `Note ("")`);
  const count = w.core.buffer.count();
  assert.deepEqual(w.lua(null, `return GetLinesInBufferCount ()`), [count]);
  // find the line with "hello world"
  const n = w.lines().indexOf("hello world") + 1;
  assert.ok(n > 0, w.lines().join("|"));
  assert.deepEqual(
    w.lua(null, `return GetLineInfo (${n}, 1), GetLineInfo (${n}, 4), GetLineInfo (${n}, 11)`),
    ["hello world", true, 2],
  );
  assert.deepEqual(w.lua(null, `return GetLineInfo (${n}, 99)`), [null]);
  assert.deepEqual(w.lua(null, `return select ("#", GetLineInfo (100000))`), [0]);
  assert.deepEqual(w.lua(null, `return GetLineInfo (100000, 1)`), [null]);
  assert.deepEqual(w.lua(null, `local t = GetLineInfo (${n}); return t.text, t.note, t.styles`), [
    "hello world",
    true,
    2,
  ]);
  assert.deepEqual(
    w.lua(
      null,
      `return GetStyleInfo (${n}, 1, 1), GetStyleInfo (${n}, 1, 14), GetStyleInfo (${n}, 1, 15), GetStyleInfo (${n}, 2, 3)`,
    ),
    ["hello ", 0x0000ff, 0xff0000, 7],
  );
  assert.deepEqual(w.lua(null, `return GetStyleInfo (${n}, 3, 1)`), [null]);
  assert.deepEqual(w.lua(null, `local t = GetStyleInfo (${n}, 0, 1); return #t, t[1], t[2]`), [
    2,
    "hello ",
    "world",
  ]);
  assert.deepEqual(w.lua(null, `local t = GetStyleInfo (${n}, 2); return t.text, t.column`), [
    "world",
    7,
  ]);
  const h = w.lines().indexOf("north") + 1;
  assert.deepEqual(
    w.lua(
      null,
      `return GetStyleInfo (${h}, 1, 4), GetStyleInfo (${h}, 1, 5), GetStyleInfo (${h}, 1, 6), GetStyleInfo (${h}, 1, 9)`,
    ),
    [1, "go north", "walk", true],
  );
  w.lua(null, `DeleteOutput ()`);
  assert.deepEqual(w.lua(null, `return GetLinesInBufferCount ()`), [1]);
});

test("connection facts", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(null, `return IsConnected (), WorldName (), WorldAddress (), WorldPort ()`),
    [false, "Test World", "mud.example", 4000],
  );
  assert.deepEqual(w.lua(null, `return Disconnect ()`), [30002]);
  w.core.submit({ kind: "connected" });
  w.loop.run();
  assert.deepEqual(w.lua(null, `return IsConnected (), Connect ()`), [true, 30001]);
  assert.deepEqual(w.lua(null, `return Disconnect ()`), [0]);
});

test("MtSrand and MtRand: MUSHclient's Mersenne Twister", async () => {
  const w = await world();
  const vals = w.lua(
    null,
    `MtSrand (42); local t = {}; for i = 1, 5 do t[i] = MtRand () end; return unpack (t)`,
  );
  // MUSHclient's sequence for seed 42
  assert.deepEqual(
    vals,
    [
      0.7965429779073613, 0.18343479857913114, 0.7796910067199757, 0.5968501657047641,
      0.44583274656561966,
    ],
  );
  const m = new MersenneTwister();
  m.seedArray([1, 2, 3]);
  assert.deepEqual(w.lua(null, `MtSrand ({1, 2, 3}); return MtRand ()`), [m.real()]);
  assert.throws(() => w.lua(null, `MtSrand ({})`), /MtSrand table must not be empty/);
  assert.throws(() => w.lua(null, `MtSrand ({"x"})`), /MtSrand table must consist of numbers/);
  assert.throws(
    () => w.lua(null, `MtSrand ()`),
    /bad argument #1 to 'MtSrand' \(number expected, got no value\)/,
  );
});

test("MtRand: each session's generator is seeded with its clock in whole seconds", async () => {
  const at = Date.UTC(2026, 3, 5, 6, 7, 8);
  const first = async (ms: number) => (await world(ms)).lua(null, `return MtRand (), MtRand ()`);
  const a = await first(at);
  const sameSecond = await first(at + 999);
  const nextSecond = await first(at + 1000);
  const nextDay = await first(at + 86400e3);
  const m = new MersenneTwister();
  m.seed(at / 1000);
  assert.deepEqual(a, [m.real(), m.real()]);
  assert.deepEqual(sameSecond, a);
  assert.notDeepEqual(nextSecond, a);
  assert.notDeepEqual(nextDay, a);
  assert.notDeepEqual(nextDay, nextSecond);
  // not the twister's default seed, which an unseeded generator would use
  const unseeded = new MersenneTwister();
  assert.notDeepEqual(a, [unseeded.real(), unseeded.real()]);
  // MtSrand still reseeds it, whatever the clock read
  const w = await world(at + 5000);
  assert.deepEqual(w.lua(null, `MtSrand (42); return MtRand ()`), [0.7965429779073613]);
});

test("colours and small utilities", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(
      null,
      `return ColourNameToRGB ("red"), ColourNameToRGB ("#102030"), ColourNameToRGB ("nope")`,
    ),
    [0x0000ff, 0x302010, -1],
  );
  assert.deepEqual(w.lua(null, `return RGBColourToName (255), RGBColourToName (0x302010)`), [
    "red",
    "#102030",
  ]);
  assert.deepEqual(
    w.lua(null, `return GetNormalColour (0), GetNormalColour (2), GetBoldColour (9)`),
    [0, 0x000080, 0],
  );
  assert.deepEqual(w.lua(null, `return Trim ("  a b \\t\\r\\n"), Version (), GetInfo (72)`), [
    "a b",
    "5.07-pre",
    "5.07-pre",
  ]);
  assert.deepEqual(w.lua(null, `return ErrorDesc (30005), ErrorDesc (12345)`), [
    "The specified trigger name does not exist",
    "12345",
  ]);
  const [id] = w.lua(null, `return GetUniqueID ()`);
  assert.match(String(id), /^[0-9a-f]{24}$/);
  const [guid] = w.lua(null, `return CreateGUID ()`);
  assert.match(String(guid), /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/);
  const [a, b] = w.lua(null, `return GetUniqueNumber (), GetUniqueNumber ()`) as number[];
  assert.equal(b, (a as number) + 1);
  w.lua(null, `SetStatus ("hp ", 10)`);
  assert.ok(w.trace.includes("status hp 10"), w.trace.join("|"));
  const [t] = w.lua(null, `return utils.timer ()`);
  assert.equal(typeof t, "number");
  assert.deepEqual(w.lua(null, `return Redraw ()`), []);
});

test("Lua's reading of numbers in strings", () => {
  assert.equal(luaStringToNumber(" 12 "), 12);
  assert.equal(luaStringToNumber("0x1F"), 31);
  assert.equal(luaStringToNumber("1e3"), 1000);
  assert.equal(luaStringToNumber("12a"), null);
  assert.equal(luaStringToNumber(""), null);
});

test("every line has at least one style run: an empty line, the new last line, a colour change at the end", async () => {
  const w = await world();
  w.lua(null, `Simulate ("\\27[31mred\\27[0m\\n\\nplain\\n")`);
  w.loop.run();
  const lines = w.lines();
  const red = lines.indexOf("red") + 1;
  const empty = red + 1;
  const last = lines.length;
  assert.equal(lines[empty - 1], "");
  assert.equal(lines[last - 1], "");
  for (const n of [empty, last]) {
    assert.deepEqual(
      w.lua(null, `return GetLineInfo (${n}, 11), GetLineInfo (${n}).styles`),
      [1, 1],
    );
    assert.deepEqual(
      w.lua(
        null,
        `return #GetStyleInfo (${n}), GetStyleInfo (${n}, 1, 1), GetStyleInfo (${n}, 1, 2)`,
      ),
      [1, "", 0],
    );
    const fields = w.lua(
      null,
      `local t = GetStyleInfo (${n})[1]
       local names = { "text", "length", "column", "actiontype", "action", "hint", "variable",
         "bold", "ul", "blink", "inverse", "changed", "starttag", "textcolour", "backcolour" }
       local out = {}
       for _, k in ipairs (names) do out[#out + 1] = k .. "=" .. type (t[k]) .. ":" .. tostring (t[k]) end
       local count = 0
       for _ in pairs (t) do count = count + 1 end
       return table.concat (out, " "), count`,
    );
    assert.deepEqual(fields, [
      "text=string: length=number:0 column=number:1 actiontype=number:0 action=string: " +
        "hint=string: variable=string: bold=boolean:false ul=boolean:false blink=boolean:false " +
        "inverse=boolean:false changed=boolean:false starttag=boolean:false " +
        "textcolour=number:12632256 backcolour=number:0",
      15,
    ]);
    assert.deepEqual(w.lua(null, `local t = GetStyleInfo (${n}, 1); return t.text, t.column`), [
      "",
      1,
    ]);
  }
  // The colour went back to normal after the text and before the line feed:
  // MUSHclient keeps that change as a second style with no text.
  assert.deepEqual(w.lua(null, `return GetLineInfo (${red}, 11)`), [2]);
  assert.deepEqual(
    w.lua(
      null,
      `return GetStyleInfo (${red}, 1, 14), GetStyleInfo (${red}, 2, 1), GetStyleInfo (${red}, 2, 2), GetStyleInfo (${red}, 2, 3), GetStyleInfo (${red}, 2, 14)`,
    ),
    [0x000080, "", 0, 4, 0xc0c0c0],
  );
  // Out of range: nothing for the table forms, nil for one value.
  const beyond = w.core.buffer.count() + 1;
  for (const n of [0, beyond]) {
    assert.deepEqual(w.lua(null, `return select ("#", GetStyleInfo (${n}))`), [0]);
    assert.deepEqual(w.lua(null, `return select ("#", GetStyleInfo (${n}, 1))`), [0]);
    assert.deepEqual(w.lua(null, `return GetStyleInfo (${n}, 1, 1)`), [null]);
  }
  assert.deepEqual(w.lua(null, `return select ("#", GetStyleInfo (${empty}, 2))`), [0]);
  assert.deepEqual(w.lua(null, `return GetStyleInfo (${empty}, 2, 1)`), [null]);
});

test("a colour changed twice with no text between leaves one style, not an empty one between", async () => {
  const w = await world();
  w.lua(null, `Simulate ("abc\\27[32m\\27[33mdef\\27[34m\\27[0m\\n")`);
  w.loop.run();
  const n = w.lines().indexOf("abcdef") + 1;
  assert.deepEqual(
    w.lua(
      null,
      `local out = {}
       for _, s in ipairs (GetStyleInfo (${n})) do out[#out + 1] = s.column .. ":" .. s.text end
       return table.concat (out, " ")`,
    ),
    ["1:abc 4:def 7:"],
  );
});

test("a trigger's styles table has one run for an empty line, and the empty run at a line's end", async () => {
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["p.xml"] }),
      "worlds\\plugins\\p.xml": pluginXml({
        name: "Pee",
        id: P,
        items: `<triggers><trigger enabled="y" match="*" script="seen" sequence="100" keep_evaluating="y"></trigger></triggers>`,
        script: `seen_runs = {}
function seen (name, line, wildcards, styles)
  local out = {}
  for _, s in ipairs (styles) do out[#out + 1] = s.length .. "/" .. s.text end
  seen_runs[#seen_runs + 1] = table.concat (out, " ")
end`,
      }),
    },
    worldFile: "worlds\\w.mcl",
  });
  w.lua(null, `Simulate ("\\n\\27[31mred\\27[0m\\nab\\27[1m\\27[22mcd\\n")`);
  w.loop.run();
  assert.deepEqual(w.lua(P, `return table.concat (seen_runs, "|")`), ["0/|3/red 0/|4/abcd"]);
});

test("GetInfo (232) is the high-performance timer in seconds, the clock utils.timer reads", async () => {
  const w = await world();
  const before = performance.now() / 1000;
  const [a, t, b] = w.lua(
    null,
    `local a = GetInfo (232); local t = utils.timer (); local b = GetInfo (232); return a, t, b`,
  ) as number[];
  const after = performance.now() / 1000;
  for (const v of [a, t, b]) {
    assert.equal(typeof v, "number");
    assert.ok(v! >= before && v! <= after, `${before} <= ${v} <= ${after}`);
  }
  assert.ok(a! <= t! && t! <= b!);
});
