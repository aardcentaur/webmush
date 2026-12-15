// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The main window's and world window's functions on a real world: what each
// returns and refuses as MUSHclient's code does, what reaches the page, and
// what the getters answer before and after a move; `Menu`'s list, default,
// answer, dismissal and stop; the worlds lists and the world object of
// `GetWorld`.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MenuAsk } from "../../../protocol/ask.ts";
import type { Effect } from "../../../protocol/session.ts";
import type { PageState } from "../../../protocol/startup.ts";
import { testWorld, worldXml } from "../world-testing.test.ts";
import { createWindowRegistry, menuDefault, menuItems, menuList, WindowPlaces } from "./windows.ts";
import { KEEPS_WORLD_OBJECT } from "./worlds.ts";

const PAGE: PageState = {
  output: { width: 800, height: 560, columns: 100, rows: 33 },
  font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 1,
  window: { width: 1280.4, height: 900 },
  frame: { width: 1007, height: 600.6 },
};

async function world(o: { page?: PageState | null; asker?: "none" } = {}) {
  const posted: Effect[] = [];
  const facts = { backgroundColour: -1 };
  const places = new WindowPlaces();
  const page = o.page === undefined ? PAGE : o.page;
  const w = await testWorld({
    files: { "worlds\\w.mcl": worldXml({}) },
    worldFile: "worlds\\w.mcl",
    ...(o.asker === undefined ? {} : { asker: o.asker }),
    setup: {
      sessionRegistries: (parts) => {
        // As the worker answers it from the same record.
        parts.provideInfo([271], () => facts.backgroundColour);
        return [
          createWindowRegistry({ facts, places, page: () => page, post: (e) => posted.push(e) }),
        ];
      },
    },
  });
  return { w, posted, facts, places };
}

const actions = (posted: Effect[]) =>
  posted.flatMap((e) => (e.effect === "window" ? [e.action] : []));

test("SetBackgroundColour returns the colour before, -1 at first, and tells the page", async () => {
  const { w, posted, facts } = await world();
  assert.deepEqual(w.lua(null, `return SetBackgroundColour (0x336699)`), [-1]);
  assert.equal(facts.backgroundColour, 0x336699);
  assert.deepEqual(w.lua(null, `return SetBackgroundColour (ColourNameToRGB ("red"))`), [0x336699]);
  // The colour is a C long: 0xFFFFFFFF is out of its range and becomes 0x80000000, as the
  // Windows compiler converts it, which is not NO_COLOUR; -1 is, the world's own background.
  assert.deepEqual(w.lua(null, `return SetBackgroundColour (0xFFFFFFFF)`), [0x0000ff]);
  assert.deepEqual(w.lua(null, `return SetBackgroundColour (-1)`), [-2147483648]);
  assert.deepEqual(w.lua(null, `return GetInfo (271)`), [-1]);
  assert.deepEqual(actions(posted), [
    { op: "outputBackground", colour: 0x336699 },
    { op: "outputBackground", colour: 0x0000ff },
    { op: "outputBackground", colour: 0 },
    { op: "outputBackground", colour: null },
  ]);
  assert.throws(
    () => w.lua(null, `SetBackgroundColour ()`),
    /bad argument #1 to 'SetBackgroundColour' \(number expected, got no value\)/,
  );
  assert.throws(() => w.lua(null, `SetBackgroundColour ("x")`), /number expected, got string/);
});

test("SetFrameBackgroundColour, FlashIcon, ActivateClient and Activate return nothing and tell the page", async () => {
  const { w, posted } = await world();
  assert.deepEqual(
    w.lua(
      null,
      `return select ("#", SetFrameBackgroundColour (0x00ff00)), select ("#", FlashIcon ()),
      select ("#", ActivateClient ()), select ("#", Activate ()), select ("#", SetFrameBackgroundColour (-1))`,
    ),
    [0, 0, 0, 0, 0],
  );
  assert.deepEqual(actions(posted), [
    { op: "frameBackground", colour: 0x00ff00 },
    { op: "flash" },
    { op: "activate" },
    { op: "activate" },
    { op: "frameBackground", colour: null },
  ]);
});

test("the window positions: the page's sizes at 0, 0, then what a move set", async () => {
  const { w, places } = await world();
  const pos = (call: string) =>
    w.lua(null, `local t = ${call} return t.left, t.top, t.width, t.height`);
  assert.deepEqual(pos("GetMainWindowPosition ()"), [0, 0, 1280, 900]);
  assert.deepEqual(pos("GetMainWindowPosition (true)"), [0, 0, 1280, 900]);
  assert.deepEqual(pos("GetWorldWindowPosition ()"), [0, 0, 1007, 601]);
  assert.deepEqual(pos("GetWorldWindowPosition (1, true, true)"), [0, 0, 1007, 601]);
  // Only window 1 exists: any other is nil.
  assert.deepEqual(w.lua(null, `return GetWorldWindowPosition (2)`), []);
  assert.deepEqual(w.lua(null, `return select ("#", GetWorldWindowPosition (0))`), [0]);
  assert.deepEqual(w.lua(null, `return select ("#", MoveMainWindow (10, 20.9, 640, 480))`), [0]);
  assert.deepEqual(pos("GetMainWindowPosition ()"), [10, 20, 640, 480]);
  // Window 2 does not exist: nothing moves.
  w.lua(null, `MoveWorldWindow (1, 2, 3, 4, 2)`);
  assert.equal(places.world, null);
  w.lua(null, `MoveWorldWindow (-5, 6, 300, 200)`);
  assert.deepEqual(pos("GetWorldWindowPosition ()"), [-5, 6, 300, 200]);
  // The keys are MUSHclient's, nothing else.
  assert.deepEqual(
    w.lua(null, `local n = 0 for k in pairs (GetMainWindowPosition ()) do n = n + 1 end return n`),
    [4],
  );
  assert.throws(
    () => w.lua(null, `MoveMainWindow (1, 2, 3)`),
    /bad argument #4 to 'MoveMainWindow' \(number expected, got no value\)/,
  );
});

test("the window positions before the page reported its sizes are 0 by 0", async () => {
  const { w } = await world({ page: null });
  assert.deepEqual(
    w.lua(null, `local t = GetWorldWindowPosition () return t.left, t.top, t.width, t.height`),
    [0, 0, 0, 0],
  );
});

test("SetToolBarPosition: MUSHclient's refusals, then the place sent to the page", async () => {
  const { w, posted } = await world();
  const r = (args: string) => w.lua(null, `return SetToolBarPosition (${args})`)[0];
  assert.equal(r("0, false, 1, 0, 0"), 30046, "no bar 0");
  assert.equal(r("5, false, 1, 0, 0"), 30046, "no bar 5");
  assert.equal(r("1, true, 2, 0, 0"), 30046, "floating at the bottom");
  assert.equal(r("1, true, 4, 0, 0"), 30046, "floating at the right");
  assert.equal(r("1, false, 5, 0, 0"), 30046, "docked at side 5");
  assert.equal(r("1, false, -1, 0, 0"), 30046, "docked at side -1");
  assert.equal(actions(posted).length, 0);
  assert.equal(r("1, true, 3, 40, 50"), 0);
  assert.equal(r("4, false, 0, 7, 8"), 0);
  assert.equal(r("2, nil, 2, 7, 8"), 0, "Float defaults to false");
  assert.deepEqual(actions(posted), [
    { op: "toolbar", which: 1, float: true, side: 3, top: 40, left: 50 },
    { op: "toolbar", which: 4, float: false, side: 0, top: 7, left: 8 },
    { op: "toolbar", which: 2, float: false, side: 2, top: 7, left: 8 },
  ]);
});

test("SetUnseenLines sets what GetInfo (202) reads", async () => {
  const { w } = await world();
  assert.deepEqual(w.lua(null, `return select ("#", SetUnseenLines (12))`), [0]);
  assert.deepEqual(w.lua(null, `return GetInfo (202)`), [12]);
  w.lua(null, `SetUnseenLines (0)`);
  assert.deepEqual(w.lua(null, `return GetInfo (202)`), [0]);
});

test("SetWorldWindowStatus accepts every value and returns nothing", async () => {
  const { w } = await world();
  assert.deepEqual(
    w.lua(
      null,
      `return select ("#", SetWorldWindowStatus (1)), select ("#", SetWorldWindowStatus (2))`,
    ),
    [0, 0],
  );
  assert.throws(
    () => w.lua(null, `SetWorldWindowStatus ()`),
    /bad argument #1 to 'SetWorldWindowStatus'/,
  );
});

// --- Menu ------------------------------------------------------------------------------

test("Menu's items: split at |, trimmed, no repeats, in byte order", () => {
  assert.deepEqual(menuItems(""), []);
  assert.deepEqual(menuItems("  \t "), []);
  assert.deepEqual(menuItems(" north | south |east"), ["north", "south", "east"]);
  assert.deepEqual(menuItems("a||b|"), ["a", "", "b", ""]);
  assert.deepEqual(menuList("south|north|South|north|apple"), ["South", "apple", "north", "south"]);
  assert.equal(menuDefault(["South", "apple", "north"], "NO"), 3);
  assert.equal(menuDefault(["South", "apple", "north"], "s"), 1);
  assert.equal(menuDefault(["South", "apple", "north"], ""), undefined);
  assert.equal(menuDefault(["South", "apple", "north"], "x"), undefined);
});

test("Menu asks the page by the input line and returns the item chosen", async () => {
  const { w } = await world();
  w.asker.answers.push({ status: "answered", value: 2 });
  assert.deepEqual(w.lua(null, `return Menu ("west|east|north", "NOR")`), ["north"]);
  const asked = w.asker.asked[0]!.request as MenuAsk;
  assert.equal(asked.type, "menu");
  assert.equal(asked.place, "input");
  assert.equal(asked.selected, 2);
  assert.deepEqual(
    asked.entries.map((e) => (e.type === "item" ? new TextDecoder().decode(e.label) : e.type)),
    ["east", "north", "west"],
  );
  assert.ok(asked.entries.every((e) => e.type === "item" && !e.checked && !e.disabled));
  // Dismissed: an empty string.
  assert.deepEqual(w.lua(null, `return Menu ("a|b")`), [""]);
  assert.equal((w.asker.asked[1]!.request as MenuAsk).selected, undefined);
  // An answer out of range is no choice.
  w.asker.answers.push({ status: "answered", value: 3 });
  assert.deepEqual(w.lua(null, `return Menu ("a|b")`), [""]);
  // No items: nothing is asked.
  assert.deepEqual(w.lua(null, `return Menu ("  ")`), [""]);
  assert.equal(w.asker.asked.length, 3);
  assert.throws(
    () => w.lua(null, `Menu ()`),
    /bad argument #1 to 'Menu' \(string expected, got no value\)/,
  );
});

test("Menu: the stop control ends the wait; without shared memory it raises", async () => {
  const { w } = await world();
  w.asker.answers.push({ status: "stopped" });
  const r = w.core.runAs(null, () => w.scripts.run(null, `Menu ("a|b") return 1`, "=test"));
  assert.equal(r.kind, "stopped");
  const none = await world({ asker: "none" });
  assert.throws(() => none.w.lua(null, `Menu ("a|b")`), /Menu cannot wait for the player/);
});

// --- Worlds ----------------------------------------------------------------------------

test("GetWorldList and GetWorldIdList hold the open world", async () => {
  const { w } = await world();
  assert.deepEqual(w.lua(null, `local t = GetWorldList () return #t, t[1]`), [1, "Test World"]);
  assert.deepEqual(w.lua(null, `local t = GetWorldIdList () return #t, t[1] == GetWorldID ()`), [
    1,
    true,
  ]);
});

test("GetWorld and GetWorldById: the world object for the open world, nil for any other", async () => {
  const { w } = await world();
  assert.deepEqual(
    w.lua(
      null,
      `local a, b = GetWorld ("tEST wORLD"), GetWorld ("Test World")
      return type (a), tostring (a), rawequal (a, b), GetWorld ("Elsewhere"), select ("#", GetWorld ("x"))`,
    ),
    ["userdata", "world", true, null, 0],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return rawequal (GetWorldById (GetWorldID ():upper ()), GetWorld ("Test World")),
      GetWorldById ("ffffffffffffffffffffffff") == nil`,
    ),
    [true, true],
  );
  // Its methods are the world functions, acting on this world.
  w.lua(null, `local h = GetWorld ("Test World") h:Note ("from the object") h.Note ("plain call")`);
  assert.deepEqual(
    w
      .lines()
      .filter((l) => l !== "")
      .slice(-2),
    ["from the object", "plain call"],
  );
  assert.deepEqual(
    w.lua(
      null,
      `local h = GetWorld ("Test World") return h:GetInfo (2), h:SetVariable ("v", "1"), h:GetVariable ("v")`,
    ),
    ["Test World", 0, "1"],
  );
  // Functions MUSHclient runs without taking the object off keep it as their first argument.
  assert.throws(
    () => w.lua(null, `local h = GetWorld ("Test World") return h:GetWorld ("x")`),
    /bad argument #1 to 'GetWorld' \(string expected, got userdata\)/,
  );
  assert.deepEqual(KEEPS_WORLD_OBJECT.length, 4);
  // A number is a string to my_checkstring; no argument is refused where the script called it.
  assert.deepEqual(w.lua(null, `return select ("#", GetWorld (12))`), [0]);
  assert.throws(
    () => w.lua(null, `GetWorld ()`),
    /^.*test:1: bad argument #1 to 'GetWorld' \(string expected, got no value\)/,
  );
  // A plugin gets the same in its own state.
  assert.deepEqual(w.lua(null, `return type (world.GetWorld ("Test World"))`), ["userdata"]);
});
