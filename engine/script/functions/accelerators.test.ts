// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Accelerator, AcceleratorTo and AcceleratorList on a real world: the key
// strings MUSHclient accepts and refuses, what replaces what, the list as
// MUSHclient writes it (an unbound key still listed), and the plugin that
// bound each key.

import assert from "node:assert/strict";
import { test } from "node:test";
import { KEY_NAMES } from "../../../protocol/keys.ts";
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

test("RestoreAccelerator: the table removes a binding, refuses what Accelerator refuses", () => {
  let changes = 0;
  const t = new AcceleratorTable(() => changes++);
  assert.equal(t.bind("PageUp", "north", 10, null), 0);
  assert.equal(t.bind("Ctrl+PageDown", "south", 10, null), 0);
  assert.equal(changes, 2);
  assert.equal(t.restore("pageup"), 0, "key names are compared without regard to case");
  assert.deepEqual(
    t.bound().map((b) => b.key),
    ["Ctrl+PageDown"],
  );
  assert.equal(changes, 3, "the page is told");
  assert.equal(t.restore("PageDown"), 0, "another modifier set is another key");
  assert.deepEqual(
    t.bound().map((b) => b.key),
    ["Ctrl+PageDown"],
  );
  assert.equal(t.restore("PageUp"), 0, "nothing bound: success");
  assert.equal(changes, 3, "and nothing to tell");
  assert.equal(t.restore("Nope"), 30046);
  assert.equal(t.restore("Ctrl+Ctrl+A"), 30046);
  assert.equal(t.restore("A+B"), 30046);
  // what the key was last bound to is still listed, as after an empty Send
  assert.deepEqual(t.list(), ["PageUp = north", "Ctrl+PageDown = south"]);
  // the key can be bound again
  assert.equal(t.bind("PageUp", "again", 10, null), 0);
  assert.deepEqual(
    t.bound().map((b) => b.send),
    ["again", "south"],
  );
});

test("RestoreAccelerator from a script, after Accelerator and AcceleratorTo", async () => {
  const seen: string[][] = [];
  const table = new AcceleratorTable(() => seen.push(table.bound().map((b) => b.key)));
  const w = await testWorld({
    setup: { sessionRegistries: () => [createAcceleratorRegistry(table)] },
  });
  // a plugin written for both builds asserts it exists, then calls it
  assert.deepEqual(
    w.lua(null, `return type (RestoreAccelerator), type (world.RestoreAccelerator)`),
    ["function", "function"],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return Accelerator ("PageUp", "north"), AcceleratorTo ("PageDown", "Note 'x'", 12),
              AcceleratorTo ("Ctrl+K", "k", 0)`,
    ),
    [0, 0, 0],
  );
  assert.deepEqual(seen.at(-1), ["PageUp", "PageDown", "Ctrl+K"]);
  const before = seen.length;
  assert.deepEqual(
    w.lua(null, `return RestoreAccelerator ("PageUp"), RestoreAccelerator ("PageDown")`),
    [0, 0],
  );
  assert.equal(seen.length, before + 2, "the page was told once per removed key");
  assert.deepEqual(seen.at(-1), ["Ctrl+K"]);
  assert.deepEqual(
    table.bound().map((b) => b.key),
    ["Ctrl+K"],
  );
  // unbound keys are still listed, with what they were last bound to
  assert.deepEqual(w.lua(null, `local l = AcceleratorList () return #l, l[1], l[2], l[3]`), [
    3,
    "PageUp = north",
    "PageDown = Note 'x'\t[12]",
    "Ctrl+K = k\t[0]",
  ]);
  // nothing bound, and bad key names
  assert.deepEqual(
    w.lua(null, `return RestoreAccelerator ("F9"), RestoreAccelerator ("")`),
    [0, 0],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return RestoreAccelerator ("NoSuchKey"), RestoreAccelerator ("Ctrl+Ctrl+A"), RestoreAccelerator ("A+B")`,
    ),
    [30046, 30046, 30046],
  );
  // the same refusals as Accelerator gives
  assert.deepEqual(w.lua(null, `return Accelerator ("NoSuchKey", "x")`), [30046]);
});
