// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// GetInfo's folder and file selectors as a MUSHclient installed in the
// install folder answers them, selectors another part of the engine
// answers, and ANSI, Save and SetBufferedRepaintPaused.

import assert from "node:assert/strict";
import { test } from "node:test";
import { INSTALL, pluginXml, testWorld, worldXml } from "./world-testing.test.ts";
import { WORLD_SIGNATURES } from "./world-table.ts";
import { bytes, text } from "./bytes.ts";
import { createStorageRegistry } from "../storage/registry.ts";

const P = "abababababababababababab";

async function world(o: { worldFile?: boolean; extra?: string } = {}) {
  return await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({
        plugins: ["p.xml"],
        ...(o.extra === undefined ? {} : { extra: o.extra }),
      }),
      "worlds\\plugins\\p.xml": pluginXml({ name: "Pee", id: P, saveState: true }),
      "scripts\\placeholder.txt": "",
    },
    ...(o.worldFile === false ? {} : { worldFile: "worlds\\w.mcl" }),
    // ChangeDir is the store's
    setup: {
      sessionRegistries: (parts) => [createStorageRegistry({ storage: parts.session.storage! })],
    },
  });
}

test("GetInfo: the program's folder and the paths found from it", async () => {
  const w = await world();
  const sel = [54, 56, 59, 64, 66, 67, 68, 69, 74, 84];
  assert.deepEqual(w.lua(P, `return ${sel.map((n) => `GetInfo (${n})`).join(", ")}`), [
    `${INSTALL}worlds\\w.mcl`,
    INSTALL,
    "C:\\MUSHclient",
    INSTALL,
    INSTALL,
    `${INSTALL}worlds\\`,
    INSTALL,
    `${INSTALL}locale\\EN.lua`,
    `${INSTALL}sounds\\`,
    INSTALL,
  ]);
  // ChangeDir moves the current folder (64) and MUSHclient's record of it (68), not 84
  assert.deepEqual(
    w.lua(
      P,
      `return ChangeDir ("C:\\\\MUSHclient\\\\scripts"), GetInfo (64), GetInfo (68), GetInfo (84)`,
    ),
    [1, `${INSTALL}scripts\\`, `${INSTALL}scripts\\`, INSTALL],
  );
});

test("GetInfo (67) for a world never saved is the current folder, written relatively", async () => {
  const w = await world({ worldFile: false });
  assert.deepEqual(w.lua(null, `return GetInfo (54), GetInfo (67)`), ["", ".\\"]);
});

test("the text rectangle's selectors come from whoever holds it", async () => {
  const w = await world();
  assert.throws(
    () => w.lua(null, `return GetInfo (272)`),
    /selector 272 of GetInfo is not implemented in WebMUSH yet/,
  );
  const held = new Map([
    [272, 6],
    [273, 147],
    [274, -1],
    [275, 554],
  ]);
  const w2 = await testWorld({
    setup: {
      sessionRegistries: (parts) => {
        parts.provideInfo([...held.keys()], (n) => held.get(n) ?? 0);
        // a selector the script host answers is not taken from elsewhere
        parts.provideInfo([66], () => bytes("elsewhere"));
        return [];
      },
    },
  });
  assert.deepEqual(
    w2.lua(null, `return GetInfo (272), GetInfo (273), GetInfo (274), GetInfo (275), GetInfo (66)`),
    [6, 147, -1, 554, INSTALL],
  );
});

test("ANSI: ESC [ the arguments as integers joined by ; then m", async () => {
  const w = await world();
  assert.deepEqual(w.lua(null, `return ANSI (1, 31), ANSI (), ANSI ("42", 3.9, -2.5)`), [
    "\x1b[1;31m",
    "\x1b[m",
    "\x1b[42;3;-2m",
  ]);
  assert.throws(
    () => w.lua(null, `return ANSI (1, "x")`),
    /bad argument #2 to 'ANSI' \(number expected, got string\)/,
  );
});

test("Save writes the world and the plugins that save state, and answers false", async () => {
  const w = await world({ extra: `on_world_save="saving"` });
  w.lua(null, `function saving () saved_by_handler = true end`);
  w.lua(P, `SetVariable ("kept", "yes")`);
  w.lua(null, `SetVariable ("worldvar", "here")`);
  assert.deepEqual(w.lua(null, `return Save ()`), [false]);
  assert.deepEqual(w.lua(null, `return saved_by_handler`), [true]);
  const file = w.storage.readFile(`${INSTALL}worlds\\w.mcl`);
  assert.ok(file instanceof Uint8Array);
  assert.match(text(file), /worldvar/);
  const states = w.storage.readFile(
    `${INSTALL}worlds\\plugins\\state\\${w.core.model.worldId}-${P}-state.xml`,
  );
  assert.ok(states instanceof Uint8Array);
  assert.match(text(states), /kept/);
  // its own file by name, in any case and either separator
  assert.deepEqual(w.lua(null, `return Save ("c:/mushclient/WORLDS/w.mcl")`), [false]);
  assert.deepEqual(w.lua(null, `return Save ("", false)`), [false]);
  assert.throws(
    () => w.lua(null, `return Save ("C:\\\\elsewhere.mcl")`),
    /Save to a file other than the world's own is not implemented in WebMUSH yet/,
  );
  assert.throws(
    () => w.lua(null, `return Save (nil, true)`),
    /bad argument #1 to 'Save' \(string expected, got nil\)/,
  );
  assert.throws(
    () => w.lua(null, `return Save ({})`),
    /bad argument #1 to 'Save' \(string expected, got table\)/,
  );
});

test("Save of a world never saved needs the save dialog: not saved", async () => {
  const w = await world({ worldFile: false });
  assert.deepEqual(w.lua(null, `return Save ()`), [true]);
});

test("SetBufferedRepaintPaused takes an optional boolean and returns nothing", async () => {
  const w = await world();
  const outcome = (call: string): string =>
    `(function () local r local ok, e = pcall (function () r = select ("#", ${call}) end) if ok then return r end return e end) ()`;
  const calls = [
    "SetBufferedRepaintPaused ()",
    "SetBufferedRepaintPaused (nil)",
    "SetBufferedRepaintPaused (true)",
    "SetBufferedRepaintPaused (false)",
    "SetBufferedRepaintPaused (0)",
    'SetBufferedRepaintPaused ("1")',
    'SetBufferedRepaintPaused ("x")',
    "SetBufferedRepaintPaused ({})",
  ];
  const type = (got: string) =>
    `test:1: bad argument #1 to 'SetBufferedRepaintPaused' (number expected, got ${got})`;
  assert.deepEqual(w.lua(null, `return ${calls.map(outcome).join(", ")}`), [
    0,
    0,
    0,
    0,
    0,
    0,
    type("string"),
    type("table"),
  ]);
  const signature = WORLD_SIGNATURES.find((g) => g.name === "SetBufferedRepaintPaused");
  assert.deepEqual(signature?.args, [{ kind: "optional boolean", default: false }]);
});
