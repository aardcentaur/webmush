// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The `utils` functions about the program, the page and the filter picker,
// through the real VM, core and store, each return value against
// lua_utils.cpp: utils.info, colourcube,
// filterpicker (its arguments, its asks and answers, and the script's own
// filter and preparing functions run between asks).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { FilterAsk } from "../../protocol/ask.ts";
import { defaultColourTables, defaultDecoderSettings, rgb, setColourCube } from "../net/colours.ts";
import { pluginXml, type TestWorld, testWorld, worldXml } from "./world-testing.test.ts";

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const PLUGIN = "aaaaaaaaaaaaaaaaaaaaaaaa";

async function world(o: Parameters<typeof testWorld>[0] = {}): Promise<TestWorld> {
  return await testWorld({
    files: { "worlds\\w.mcl": worldXml({}) },
    worldFile: "worlds\\w.mcl",
    ...o,
  });
}

/** Runs Lua and gives its error message (with the position Lua adds), or fails if it ran. */
function luaError(w: TestWorld, source: string): string {
  try {
    w.lua(null, source);
  } catch (e) {
    const m = /"message":"((?:[^"\\]|\\.)*)"/.exec(String((e as Error).message));
    return m === null ? String(e) : JSON.parse(`"${m[1]}"`);
  }
  assert.fail("no error");
}

// ------------------------------------------------------------------ utils.info

test("utils.info: every field, as GetInfo gives the same fact", async () => {
  const w = await world();
  const [t] = w.lua(
    null,
    `local i = utils.info ()
     local names = {}
     for k in pairs (i) do names [#names + 1] = k end
     table.sort (names)
     return table.concat (names, ",")`,
  );
  assert.equal(
    t,
    "app_directory,current_directory,fixed_pitch_font,fixed_pitch_font_size,locale," +
      "log_files_directory,plugins_directory,startup_directory,state_files_directory," +
      "translator_file,world_files_directory",
  );
  assert.deepEqual(
    w.lua(
      null,
      `local i = utils.info ()
       return i.app_directory, i.world_files_directory, i.state_files_directory,
         i.log_files_directory, i.plugins_directory, i.locale, i.translator_file,
         i.current_directory, i.startup_directory,
         i.app_directory == GetInfo (66), i.startup_directory == GetInfo (68),
         i.current_directory == GetInfo (64), type (i.fixed_pitch_font_size)`,
    ),
    [
      "C:\\MUSHclient\\",
      ".\\worlds\\",
      ".\\worlds\\plugins\\state\\",
      ".\\logs\\",
      ".\\worlds\\plugins\\",
      "EN",
      "C:\\MUSHclient\\locale\\EN.lua",
      "C:\\MUSHclient\\",
      "C:\\MUSHclient\\",
      true,
      true,
      true,
      "number",
    ],
  );
  // Without the page's facts the fixed-pitch font is MUSHclient's default.
  assert.deepEqual(
    w.lua(null, `local i = utils.info () return i.fixed_pitch_font, i.fixed_pitch_font_size`),
    ["FixedSys", 9],
  );
});

// ------------------------------------------------------------------ colourcube

test("utils.colourcube: 1 xterm's cube, 2 evenly spaced, the program's table, nothing returned", async () => {
  const w = await world();
  const xterm = defaultColourTables().xterm;
  try {
    assert.equal(xterm[16 + 36 + 6 + 1], rgb(95, 95, 95));
    assert.equal(defaultDecoderSettings().colours.xterm, xterm, "every decoder reads this table");
    assert.deepEqual(w.lua(null, `return select ("#", utils.colourcube (2))`), [0]);
    assert.equal(xterm[16 + 36 + 6 + 1], rgb(51, 51, 51));
    assert.equal(xterm[231], rgb(255, 255, 255));
    assert.equal(xterm[16 + 2 * 36 + 3 * 6 + 4], rgb(102, 153, 204));
    assert.equal(xterm[15], rgb(255, 255, 255), "the 16 basic colours stay");
    assert.equal(xterm[232], rgb(8, 8, 8), "the greys stay");
    w.lua(null, `utils.colourcube (1.9)`);
    assert.equal(xterm[16 + 36 + 6 + 1], rgb(95, 95, 95), "1.9 is read as 1");
    assert.equal(luaError(w, `utils.colourcube (3)`), "test:1: Unknown option");
    assert.equal(luaError(w, `utils.colourcube (0)`), "test:1: Unknown option");
    assert.match(luaError(w, `utils.colourcube ()`), /bad argument #1 to 'colourcube'/);
  } finally {
    setColourCube(1);
  }
});

// ------------------------------------------------------------------ filterpicker

const CHOICES = `{ s = "Sword", [2] = "axe", d = "Dagger", l = "Longsword", e = "" }`;

const filterAsks = (w: TestWorld): FilterAsk[] =>
  w.asker.asked.map((a) => a.request).filter((r): r is FilterAsk => r.type === "filter");

/** The index in an ask's choices of the choice shown as `value`. */
function indexOf(r: FilterAsk, value: string): number {
  const i = r.choices.findIndex((c) => String.fromCharCode(...c.value) === value);
  assert.ok(i >= 0, value);
  return i;
}

test("utils.filterpicker: what the page is asked, with MUSHclient's defaults", async () => {
  const w = await world();
  w.asker.answers.push({ status: "cancelled" });
  assert.deepEqual(w.lua(null, `return utils.filterpicker (${CHOICES})`), [null]);
  const [r] = filterAsks(w);
  assert.ok(r);
  assert.equal(String.fromCharCode(...r.title), "Filter");
  assert.deepEqual(r.filter, enc(""));
  assert.equal(r.noSort, false);
  assert.equal(r.shown, null);
  assert.equal(r.round, 0);
  assert.deepEqual(r.choices.map((c) => String.fromCharCode(...c.value)).sort(), [
    "",
    "Dagger",
    "Longsword",
    "Sword",
    "axe",
  ]);
  w.asker.answers.push({ status: "cancelled" });
  w.lua(null, `utils.filterpicker ({ "a" }, "Pick a thing", "sw", true)`);
  const r2 = filterAsks(w)[1]!;
  assert.equal(String.fromCharCode(...r2.title), "Pick a thing");
  assert.deepEqual(r2.filter, enc("sw"));
  assert.equal(r2.noSort, true);
});

test("utils.filterpicker: the chosen key, a number key as a number, nil for an empty value", async () => {
  const w = await world();
  const pick = (value: string) => (r: unknown) => ({
    status: "answered" as const,
    value: indexOf(r as FilterAsk, value),
  });
  w.asker.answers.push(pick("Dagger"), pick("axe"), pick(""));
  assert.deepEqual(
    w.lua(
      null,
      `local a = utils.filterpicker (${CHOICES})
       local b = utils.filterpicker (${CHOICES})
       local c = utils.filterpicker (${CHOICES})
       return a, b, type (b), c`,
    ),
    ["d", 2, "number", null],
  );
  // Keys and values are C strings: they end at a zero byte.
  w.asker.answers.push(pick("ab"));
  assert.deepEqual(w.lua(null, `return utils.filterpicker ({ ["k\\0x"] = "ab\\0cd" })`), ["k"]);
});

test("utils.filterpicker: a new filter told by the page is asked again in the next round", async () => {
  const w = await world();
  w.asker.answers.push({ status: "answered", value: enc(" sw") }, (r) => ({
    status: "answered",
    value: indexOf(r as FilterAsk, "Longsword"),
  }));
  assert.deepEqual(w.lua(null, `return utils.filterpicker (${CHOICES})`), ["l"]);
  const asks = filterAsks(w);
  assert.equal(asks.length, 2);
  assert.deepEqual(asks[1]!.filter, enc(" sw"));
  assert.equal(asks[1]!.round, 1);
  assert.equal(asks[1]!.shown, null);
});

test("utils.filterpicker: argument errors, in MUSHclient's order and words", async () => {
  const w = await world();
  assert.equal(
    luaError(w, `utils.filterpicker ({}, string.rep ("x", 101))`),
    "test:1: title too long (max 100 characters)",
  );
  assert.equal(
    luaError(w, `utils.filterpicker ("x", string.rep ("x", 101))`),
    "test:1: title too long (max 100 characters)",
    "the title is checked before the table",
  );
  assert.equal(
    luaError(w, `utils.filterpicker ("x")`),
    "test:1: must have table of choices as first argument",
  );
  assert.equal(
    luaError(w, `utils.filterpicker ()`),
    "test:1: must have table of choices as first argument",
  );
  assert.equal(
    luaError(w, `utils.filterpicker ({ [true] = "x" })`),
    "test:1: table must have string or number keys",
  );
  assert.equal(
    luaError(w, `utils.filterpicker ({ "a", {} })`),
    "test:1: table must have string or number values",
  );
  assert.equal(
    luaError(w, `utils.filterpicker ({ "a" }, nil, nil, nil, "f")`),
    "test:1: bad argument #5 to 'filterpicker' (function expected, got string)",
  );
  assert.equal(
    luaError(w, `utils.filterpicker ({ "a" }, nil, nil, nil, nil, {})`),
    "test:1: bad argument #6 to 'filterpicker' (function expected, got table)",
  );
  assert.match(
    luaError(w, `utils.filterpicker ({ "a" }, {})`),
    /bad argument #2 to 'filterpicker' \(string expected, got table\)/,
  );
  assert.equal(filterAsks(w).length, 0, "nothing was asked");
});

test("utils.filterpicker: the script's filter runs on each change, with the trimmed filter, key and value", async () => {
  const w = await world();
  w.asker.answers.push({ status: "answered", value: enc("  o ") }, (r) => ({
    status: "answered",
    value: indexOf(r as FilterAsk, "Sword"),
  }));
  const [result, calls] = w.lua(
    null,
    `local calls = {}
     local function keep (filter, key, value)
       calls [#calls + 1] = filter .. "|" .. tostring (key) .. "|" .. type (key) .. "|" .. value
       return #value > 3 and string.find (value:lower (), filter, 1, true)
     end
     local r = utils.filterpicker (${CHOICES}, "T", "", false, keep)
     table.sort (calls)
     return r, table.concat (calls, ";")`,
  );
  assert.equal(result, "s");
  assert.equal(
    calls,
    [
      "o|2|number|axe",
      "o|d|string|Dagger",
      "o|e|string|",
      "o|l|string|Longsword",
      "o|s|string|Sword",
      "|2|number|axe",
      "|d|string|Dagger",
      "|e|string|",
      "|l|string|Longsword",
      "|s|string|Sword",
    ]
      .sort()
      .join(";"),
  );
  const asks = filterAsks(w);
  assert.equal(asks.length, 2);
  const shown = (r: FilterAsk) => r.shown!.map((i) => String.fromCharCode(...r.choices[i]!.value));
  assert.deepEqual(shown(asks[0]!).sort(), ["Dagger", "Longsword", "Sword"]);
  assert.deepEqual(asks[0]!.round, 0);
  assert.deepEqual(asks[1]!.filter, enc("  o "), "the box as the player left it");
  assert.equal(asks[1]!.round, 1);
  assert.deepEqual(shown(asks[1]!).sort(), ["Longsword", "Sword"]);
});

test("utils.filterpicker: the preparing function runs first, then the dialog's own filter", async () => {
  const w = await world();
  w.asker.answers.push({ status: "answered", value: enc("DAG") }, { status: "cancelled" });
  const [result, seen] = w.lua(
    null,
    `local seen = {}
     local r = utils.filterpicker (${CHOICES}, nil, "x", nil, nil,
       function (filter) seen [#seen + 1] = filter end)
     return r, table.concat (seen, ",")`,
  );
  assert.equal(result, null);
  assert.equal(seen, "x,DAG");
  const asks = filterAsks(w);
  const first = asks[0]!;
  assert.deepEqual(
    first.shown!.map((i) => String.fromCharCode(...first.choices[i]!.value)),
    ["axe"],
  );
  const r = asks[1]!;
  assert.deepEqual(
    r.shown!.map((i) => String.fromCharCode(...r.choices[i]!.value)),
    ["Dagger"],
  );
});

test("utils.filterpicker: an error in the script's functions is told once a round and keeps nothing", async () => {
  const w = await world();
  w.asker.answers.push({ status: "answered", value: enc("a") }, { status: "cancelled" });
  w.lua(
    null,
    `utils.filterpicker ({ "one", "two" }, nil, nil, nil,
       function (f, k, v) if v == "two" then error ("no " .. v, 0) end return true end)`,
  );
  const errors = w.output.notices.filter((n) => n.notice === "scriptError");
  assert.equal(errors.length, 2, "one for each round");
  const first = errors[0]!;
  assert.ok(first.notice === "scriptError");
  assert.equal(String.fromCharCode(...first.message), "no two");
  assert.equal(String.fromCharCode(...first.source.item.name), "filterpicker");
  const r = filterAsks(w)[0]!;
  assert.deepEqual(
    r.shown!.map((i) => String.fromCharCode(...r.choices[i]!.value)),
    ["one"],
  );
});

test("utils.filterpicker: in a plugin, with a filter, and without a page to ask", async () => {
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["p.xml"] }),
      "worlds\\plugins\\p.xml": pluginXml({ name: "P", id: PLUGIN }),
    },
    worldFile: "worlds\\w.mcl",
  });
  w.asker.answers.push((r) => ({ status: "answered", value: indexOf(r as FilterAsk, "b") }));
  assert.deepEqual(
    w.lua(
      PLUGIN,
      `return utils.filterpicker ({ x = "a", y = "b" }, nil, nil, nil, function () return true end)`,
    ),
    ["y"],
  );
  assert.equal(w.asker.asked[0]!.from.plugin?.id, PLUGIN);
  const none = await world({ asker: "none" });
  assert.match(luaError(none, `utils.filterpicker ({ "a" })`), /cannot wait for the player/);
  assert.match(
    luaError(none, `utils.filterpicker ({ "a" }, nil, nil, nil, function () end)`),
    /cannot wait for the player/,
  );
});

test("utils.filterpicker: a script replacing it breaks nothing; a stop ends the run", async () => {
  const w = await world();
  w.asker.answers.push({ status: "stopped" });
  assert.throws(() =>
    w.lua(null, `utils.filterpicker ({ "a" }, nil, nil, nil, function () return true end)`),
  );
  w.asker.answers.push((r) => ({ status: "answered", value: indexOf(r as FilterAsk, "a") }));
  assert.deepEqual(
    w.lua(
      null,
      `local f = utils.filterpicker utils.filterpicker = nil
      return f ({ "a" }, nil, nil, nil, function () return true end)`,
    ),
    [1],
  );
});

test("utils.filterpicker: a stop while the script's filter runs ends the dialog", async () => {
  const w = await world();
  w.asker.answers.push({ status: "answered", value: enc("a") });
  w.asker.during = () => w.host()!.requestStop();
  assert.throws(
    () =>
      w.lua(
        null,
        `utils.filterpicker ({ "a" }, nil, nil, nil,
           function (f) if f == "a" then while true do end end return true end)`,
      ),
    /stopped/,
  );
  assert.equal(filterAsks(w).length, 1, "not asked again");
});
