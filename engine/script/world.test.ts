// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A small world with two plugins, loaded from XML on the store into the real
// core and VM: triggers that call script functions that call world
// functions, the order of loading, variables, saving and loading back.

import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginXml, testWorld, WORLD_ID, worldXml } from "./world-testing.test.ts";

const A = "aaaaaaaaaaaaaaaaaaaaaaa1";
const B = "bbbbbbbbbbbbbbbbbbbbbbb2";

const pluginA = pluginXml({
  name: "Alpha",
  id: A,
  saveState: true,
  items: `<triggers>
<trigger name="hp_trigger" enabled="y" match="^hp (\\d+)$" regexp="y" script="on_hp" sequence="100" />
</triggers>
<variables><variable name="declared">from file</variable></variables>`,
  script: `
order = (order or "") .. "A-script "
function OnPluginInstall () Note ("A installed as " .. GetPluginName ()) end
function on_hp (name, line, wc)
  SetVariable ("hp", wc[1])
  Note ("A saw hp " .. wc[1] .. " via " .. name)
end
function shout (who, n) return "hello " .. who, n * 2 end`,
});

const pluginB = pluginXml({
  name: "Beta",
  id: B,
  sequence: 100,
  script: `
function OnPluginInstall ()
  Note ("B installed; A installed: " .. tostring (IsPluginInstalled ("${A}")))
end
function ask_a ()
  return CallPlugin ("${A}", "shout", "B", 21)
end`,
});

async function twoPlugins() {
  return await testWorld({
    files: {
      "worlds\\test.mcl": worldXml({
        plugins: ["alpha.xml", "beta.xml"],
        items: `<variables><variable name="greeting">hi</variable></variables>`,
      }),
      "worlds\\plugins\\alpha.xml": pluginA,
      "worlds\\plugins\\beta.xml": pluginB,
    },
    worldFile: "worlds\\test.mcl",
    connect: true,
  });
}

test("a world and two plugins load in MUSHclient's order, each with its own state", async () => {
  const w = await twoPlugins();
  // listed by sequence: Beta (100) before Alpha (5000)
  assert.deepEqual(
    w.core.model.plugins.map((p) => p.header.name),
    ["Beta", "Alpha"],
  );
  const lines = w.lines();
  assert.ok(lines.includes("A installed as Alpha"), lines.join("|"));
  // A was loaded first, so B's install saw it
  assert.ok(lines.includes("B installed; A installed: true"), lines.join("|"));
  assert.equal(w.core.model.variables.get("greeting"), "hi");
  assert.equal(w.core.model.plugin(A)?.variables.get("declared"), "from file");
  // each plugin has its own globals
  assert.deepEqual(w.lua(A, "return order"), ["A-script "]);
  assert.deepEqual(w.lua(B, "return order"), [null]);
});

test("a trigger calls a script function that calls world functions", async () => {
  const w = await twoPlugins();
  w.core.submit({ kind: "data", bytes: new TextEncoder().encode("hp 42\r\n") });
  w.loop.run();
  assert.equal(w.core.model.plugin(A)?.variables.get("hp"), "42");
  assert.ok(
    w.lines().some((l) => l === "A saw hp 42 via hp_trigger"),
    w.lines().join("|"),
  );
});

test("CallPlugin passes several values each way", async () => {
  const w = await twoPlugins();
  assert.deepEqual(w.lua(B, "return ask_a ()"), [0, "hello B", 42]);
  assert.deepEqual(w.lua(B, `return CallPlugin ("${A}", "nope")`), [
    30036,
    `No function 'nope' in plugin 'Alpha' (${A})`,
  ]);
  assert.deepEqual(w.lua(B, `return CallPlugin ("${A}", "shout", {})`), [
    30046,
    "Cannot pass argument #3 (table type) to CallPlugin",
  ]);
  assert.deepEqual(w.lua(B, `return CallPlugin ("000000000000000000000000", "x")`), [
    30034,
    "Plugin ID (000000000000000000000000) is not installed",
  ]);
  assert.deepEqual(w.lua(B, `return GetPluginID (), GetPluginName ()`), [B, "Beta"]);
  assert.deepEqual(w.lua(null, `return GetPluginID (), GetPluginName ()`), ["", ""]);
});

test("saving writes files the loader reads back", async () => {
  const w = await twoPlugins();
  w.lua(A, `SetVariable ("kept", "yes")`);
  w.lua(null, `SetVariable ("worldvar", "w1")`);
  assert.equal(w.core.saveWorld(), 0);
  const state = w.storage.readFile(
    `C:\\MUSHclient\\worlds\\plugins\\state\\${WORLD_ID}-${A}-state.xml`,
  );
  assert.ok(state instanceof Uint8Array, "the state file was written");
  // a second engine on the same store reads both back
  const files: Record<string, string> = {};
  const read = (p: string) => {
    const f = w.storage.readFile("C:\\MUSHclient\\" + p);
    return f instanceof Uint8Array ? String.fromCharCode(...f) : "";
  };
  files["worlds\\test.mcl"] = read("worlds\\test.mcl");
  files["worlds\\plugins\\alpha.xml"] = pluginA;
  files["worlds\\plugins\\beta.xml"] = pluginB;
  files[`worlds\\plugins\\state\\${WORLD_ID}-${A}-state.xml`] = String.fromCharCode(
    ...(state as Uint8Array),
  );
  const again = await testWorld({ files, worldFile: "worlds\\test.mcl" });
  assert.equal(again.core.model.variables.get("worldvar"), "w1");
  assert.equal(again.core.model.plugin(A)?.variables.get("kept"), "yes");
  assert.equal(again.core.model.worldId, WORLD_ID);
});
