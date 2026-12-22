// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Accelerator, AcceleratorTo, AcceleratorList and RestoreAccelerator on a
// real world. The tests cover the key strings MUSHclient accepts and refuses,
// what replaces what, the list as MUSHclient writes it (an unbound key still
// listed), the plugin that bound each key, and which keys can be restored.

import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILT_IN_KEYS, CANONICAL_KEY_NAMES, KEY_NAMES } from "../../../protocol/keys.ts";
import { pluginXml, testWorld, worldXml } from "../world-testing.test.ts";
import {
  AcceleratorTable,
  createAcceleratorRegistry,
  keyString,
  parseKey,
} from "./accelerators.ts";

test("key strings: parts trimmed and in any case; refusals as StringToKeyCode throws", () => {
  assert.equal(keyString(0x03 | 0x08, parseKey(" ctrl + f5 ")!.code), "Ctrl+F5");
  const p = parseKey("alt+SHIFT+ctrl+k")!;
  assert.equal(keyString(p.virt, p.code), "Shift+Ctrl+Alt+K");
  assert.equal(parseKey("Ctrl+Ctrl+A"), null);
  assert.equal(parseKey("A+B"), null);
  assert.equal(parseKey("Ctrl+"), null);
  assert.equal(parseKey("Hyper+A"), null);
  // An empty string, or modifiers alone, is a key with no code: accepted.
  assert.deepEqual(parseKey(""), { virt: 1, code: 0 });
  assert.equal(parseKey("Shift")!.code, 0);
  // Several names for one key: written with the first in MUSHclient's table.
  const kana = parseKey("Kana")!;
  assert.equal(keyString(kana.virt, kana.code), "Hangeul");
  for (const k of KEY_NAMES) assert.ok(parseKey(k.name) !== null, k.name);
});

test("the table: replace, unbind (still listed), refuse, count commands", () => {
  let changes = 0;
  const t = new AcceleratorTable(() => changes++);
  assert.equal(t.bind("F5", "look", 10, null), 0);
  assert.equal(t.bind("f5", "score", 12, "p1"), 0, "the same key replaces");
  assert.equal(t.bind("Ctrl+F5", "x", 0, null), 0);
  assert.deepEqual(
    t.bound().map((b) => [b.key, b.send, b.sendTo, b.plugin]),
    [
      ["F5", "score", 12, "p1"],
      ["Ctrl+F5", "x", 0, null],
    ],
  );
  assert.equal(t.bind("F5", "", 10, null), 0, "an empty send unbinds");
  assert.deepEqual(
    t.bound().map((b) => b.key),
    ["Ctrl+F5"],
  );
  assert.deepEqual(t.list(), ["F5 = score\t[12]", "Ctrl+F5 = x\t[0]"]);
  assert.equal(t.bind("F6", "x", 15, null), 30026);
  assert.equal(t.bind("F6", "x", -1, null), 30026);
  assert.equal(t.bind("Nope", "x", 10, null), 30046);
  assert.equal(changes, 4);
  const many = new AcceleratorTable();
  let code = 0;
  for (let i = 0; i < 1001 && code === 0; i++) {
    const k = KEY_NAMES[i % 60]!.name;
    const mods = [
      "",
      "Shift+",
      "Ctrl+",
      "Alt+",
      "Shift+Ctrl+",
      "Shift+Alt+",
      "Ctrl+Alt+",
      "Shift+Ctrl+Alt+",
    ][Math.floor(i / 60) % 8]!;
    code = many.bind(`${mods}${k}`, "x", 10, null);
  }
  assert.equal(code, 0, "480 different keys fit");
});

test("from a script: return codes, AcceleratorList, the binding plugin", async () => {
  const table = new AcceleratorTable();
  const P = "dddddddddddddddddddddddd";
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["k.xml"] }),
      "worlds\\plugins\\k.xml": pluginXml({
        name: "K",
        id: P,
        script: `codes = { Accelerator ("F2", "north"), AcceleratorTo ("Alt+Q", "x", 99) }`,
      }),
    },
    worldFile: "worlds\\w.mcl",
    setup: { sessionRegistries: () => [createAcceleratorRegistry(table)] },
  });
  assert.deepEqual(w.lua(P, `return unpack (codes)`), [0, 30026]);
  assert.deepEqual(w.lua(null, `return AcceleratorList ()`), [
    {
      kind: "table",
      array: [Uint8Array.from("F2 = north", (c) => c.charCodeAt(0))],
      keyed: [],
    },
  ]);
  assert.deepEqual(w.lua(null, `return AcceleratorTo ("Ctrl+K", "Note 'k'", 12)`), [0]);
  assert.deepEqual(
    table.bound().map((b) => [b.key, b.plugin]),
    [
      ["F2", P],
      ["Ctrl+K", null],
    ],
  );
  const empty = new AcceleratorTable();
  const w2 = await testWorld({
    setup: { sessionRegistries: () => [createAcceleratorRegistry(empty)] },
  });
  assert.deepEqual(w2.lua(null, `return AcceleratorList ()`), [null]);
});

test("the built-in keys are 203 distinct key strings, each written back unchanged", () => {
  assert.equal(BUILT_IN_KEYS.length, 203);
  assert.equal(new Set(BUILT_IN_KEYS).size, 203);
  for (const k of BUILT_IN_KEYS) {
    const p = parseKey(k);
    assert.ok(p !== null && p.code !== 0, k);
    assert.equal(keyString(p.virt, p.code), k);
  }
  const present = [
    "PageUp",
    "PageDown",
    "Ctrl+PageUp",
    "Shift+F1",
    "F12",
    "Ctrl+F1",
    "Alt+0",
    "Shift+Ctrl+9",
    "Numpad5",
    "Ctrl+Numpad5",
    "Add",
    "Ctrl+Divide",
    "Decimal",
    "Esc",
    "Tab",
    "Shift+Tab",
    "Alt+Enter",
    "Ctrl+Space",
    "Ctrl+Alt+Space",
    "Ctrl+Backspace",
    "Alt+Backspace",
    "Shift+Delete",
    "Ctrl+Insert",
    "Shift+Insert",
    "Alt+Home",
    "Ctrl+End",
    "Alt+Up",
    "Ctrl+Down",
    "Ctrl+D",
    "Shift+Ctrl+Alt+K",
  ];
  for (const k of present) assert.ok(BUILT_IN_KEYS.includes(k), k);
  const absent = [
    "Ctrl+F4",
    "Ctrl+O",
    "Ctrl+Alt+O",
    "Ctrl+1",
    "Ctrl+Y",
    "Alt+Right",
    "Alt+PageUp",
    "Enter",
    "A",
    "F13",
    "Shift+Ctrl+F1",
  ];
  for (const k of absent) assert.ok(!BUILT_IN_KEYS.includes(k), k);
});

test("RestoreAccelerator gives back only built-in keys and removes the binding entirely", () => {
  let changes = 0;
  const t = new AcceleratorTable(() => changes++);
  assert.equal(t.bind("PageUp", "north", 10, null), 0);
  assert.equal(t.bind("Ctrl+PageDown", "south", 10, "p1"), 0);
  assert.equal(t.bind("Alt+Right", "east", 10, null), 0);
  assert.equal(changes, 3);
  assert.equal(t.restore("pageup"), 0, "case does not matter");
  assert.equal(changes, 4, "the page is told once");
  assert.deepEqual(t.list(), ["Ctrl+PageDown = south", "Alt+Right = east"]);
  assert.equal(t.restore(" Ctrl + pagedown "), 0, "spaces do not matter");
  assert.equal(t.restore("Alt+Right"), 30061, "a key that is not built in is refused");
  assert.equal(changes, 5);
  assert.deepEqual(
    t.bound().map((b) => b.key),
    ["Alt+Right"],
  );
  assert.deepEqual(t.list(), ["Alt+Right = east"]);
  assert.equal(t.restore("F5"), 0, "a built-in key no script bound is accepted");
  assert.equal(changes, 5, "and the page is not told");
  assert.equal(t.restore(""), 30061);
  assert.equal(t.restore("Ctrl"), 30061);
  for (const bad of ["Ctrl+Foo", "Ctrl+Ctrl+A", "A+B", "Ctrl+"]) {
    assert.equal(t.restore(bad), 30046, bad);
  }
  assert.equal(changes, 5);
});

test("RestoreAccelerator removes a listed key that is unbound without telling the page", () => {
  let changes = 0;
  const t = new AcceleratorTable(() => changes++);
  assert.equal(t.bind("F5", "look", 10, null), 0);
  assert.equal(t.bind("F5", "", 10, null), 0);
  assert.equal(changes, 2);
  assert.deepEqual(t.list(), ["F5 = look"]);
  assert.equal(t.restore("F5"), 0);
  assert.deepEqual(t.list(), []);
  assert.equal(changes, 2, "the keys bound now did not change");
});

test("after a restore a released command is reused and commands in use are skipped", () => {
  const t = new AcceleratorTable();
  assert.equal(t.bind("F1", "one", 10, null), 0);
  assert.equal(t.bind("F2", "two", 10, null), 0);
  assert.equal(t.bind("F3", "three", 10, null), 0);
  assert.equal(t.restore("F1"), 0);
  assert.equal(t.bind("F4", "four", 10, null), 0);
  assert.equal(t.bind("F5", "five", 10, null), 0);
  assert.deepEqual(t.list(), ["F2 = two", "F3 = three", "F4 = four", "F5 = five"]);
  // A pressed key runs what `find` gives for it.
  for (const [key, send] of [
    ["F2", "two"],
    ["F3", "three"],
    ["F4", "four"],
    ["F5", "five"],
  ]) {
    assert.equal(t.find(key!)?.send, send, key);
  }
  assert.equal(t.find("F1"), undefined);
  assert.equal(t.bind("F1", "again", 10, null), 0, "a restored key can be bound again");
  assert.equal(t.find("F1")?.send, "again");
  assert.deepEqual(t.list(), ["F1 = again", "F2 = two", "F3 = three", "F4 = four", "F5 = five"]);
});

test("the 1,000 command limit holds, and a restore frees room for one more", () => {
  const mods = ["", "Shift+", "Ctrl+", "Alt+", "Shift+Ctrl+", "Shift+Alt+", "Ctrl+Alt+"];
  const keys = mods.flatMap((m) =>
    CANONICAL_KEY_NAMES.filter((n) => n !== "Shift").map((n) => `${m}${n}`),
  );
  assert.ok(keys.length > 1002);
  const t = new AcceleratorTable();
  for (let i = 0; i < 1000; i++) assert.equal(t.bind(keys[i]!, "x", 10, null), 0, keys[i]);
  assert.ok(keys.indexOf("PageUp") < 1000);
  assert.equal(t.bind(keys[1000]!, "x", 10, null), 30046);
  assert.equal(t.bind("PageUp", "y", 10, null), 0, "a key already bound keeps its command");
  assert.equal(t.restore("PageUp"), 0);
  assert.equal(t.bind(keys[1000]!, "x", 10, null), 0);
  assert.equal(t.bind(keys[1001]!, "x", 10, null), 30046);
  assert.equal(t.list().length, 1000);
});

test("RestoreAccelerator from a script", async () => {
  const seen: string[][] = [];
  const table = new AcceleratorTable(() => seen.push(table.bound().map((b) => b.key)));
  const P = "eeeeeeeeeeeeeeeeeeeeeeee";
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["r.xml"] }),
      "worlds\\plugins\\r.xml": pluginXml({ name: "R", id: P, script: "" }),
    },
    worldFile: "worlds\\w.mcl",
    setup: { sessionRegistries: () => [createAcceleratorRegistry(table)] },
  });
  assert.deepEqual(
    w.lua(null, `return type (RestoreAccelerator), type (world.RestoreAccelerator)`),
    ["function", "function"],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return Accelerator ("PageUp", "north"), AcceleratorTo ("PageDown", "Note 'x'", 12),
              Accelerator ("Alt+Right", "east"), Accelerator ("5", "five")`,
    ),
    [0, 0, 0, 0],
  );
  const before = seen.length;
  assert.deepEqual(
    w.lua(P, `return RestoreAccelerator ("PageUp")`),
    [0],
    "a plugin restores the world's key",
  );
  assert.equal(seen.length, before + 1, "the page is told once");
  assert.deepEqual(seen.at(-1), ["PageDown", "5", "Alt+Right"]);
  assert.deepEqual(
    w.lua(null, `return RestoreAccelerator ("Alt+Right"), RestoreAccelerator (5)`),
    [30061, 30061],
  );
  assert.deepEqual(
    w.lua(null, `return RestoreAccelerator (""), RestoreAccelerator ("Ctrl")`),
    [30061, 30061],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return RestoreAccelerator ("Ctrl+Foo"), RestoreAccelerator ("Ctrl+Ctrl+A"),
              RestoreAccelerator ("A+B"), RestoreAccelerator ("Ctrl+")`,
    ),
    [30046, 30046, 30046, 30046],
  );
  assert.deepEqual(w.lua(null, `local l = AcceleratorList () return #l, l[1], l[2], l[3]`), [
    3,
    "PageDown = Note 'x'\t[12]",
    "5 = five",
    "Alt+Right = east",
  ]);
  for (const args of ["", ", nil", ", true", ", {}"]) {
    const [okay, message] = w.lua(null, `return pcall (RestoreAccelerator${args})`);
    assert.equal(okay, false, args);
    assert.match(String(message), /bad argument #1/, args);
  }
  assert.equal(seen.length, before + 1);
});
