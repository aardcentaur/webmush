// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The script routines a plugin's triggers, aliases and timers name, looked
// up on the real engine after the plugin's script has run and before its
// install callback, as MUSHclient's FindAllEntryPoints does: a name is
// followed through tables at its dots (spaces around each part ignored, a
// table's __index consulted); any name that does not lead to a function
// refuses the whole plugin ("Could not find all required script routines"),
// one warning per missing routine.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginLoadResult } from "../api/loader.ts";
import { pluginXml, testWorld, worldXml } from "./world-testing.test.ts";

const P = "abcdefabcdefabcdefabcdef";

async function load(script: string, items: string, extra: Record<string, string> = {}) {
  const loads: PluginLoadResult[] = [];
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["sub\\p.xml"] }),
      "worlds\\plugins\\sub\\p.xml": pluginXml({ name: "Routines", id: P, script, items }),
      ...extra,
    },
    worldFile: "worlds\\w.mcl",
    setup: { onPluginLoad: (_p, r) => loads.push(r) },
  });
  assert.equal(loads.length, 1);
  return { w, result: loads[0]! };
}

const timer = (name: string, label = "t") =>
  `<timers><timer name="${label}" script="${name}" second="5" enabled="y"/></timers>`;

test("a timer's routine missing after the script ran refuses the plugin", async () => {
  const { w, result } = await load(`function present () end`, timer("absent"));
  assert.equal(result.code, 30031);
  assert.equal(result.failure?.message, "Could not find all required script routines");
  assert.deepEqual(
    result.warnings.filter((x) => x.code === "entry-point").map((x) => x.message),
    ['The timer (t) subroutine named "absent" could not be found.'],
  );
  assert.equal(w.core.model.plugin(P), undefined);
});

test("dotted names are followed through tables, with spaces and __index", async () => {
  const script = `
handlers = { timers = { tick = function () end } }
local proxy = setmetatable ({}, { __index = { go = function () end } })
viaindex = proxy
`;
  const items = `<timers>
<timer name="a" script="handlers.timers.tick" second="5" enabled="y"/>
<timer name="b" script=" handlers . timers . tick " second="5" enabled="y"/>
<timer name="c" script="viaindex.go" second="5" enabled="y"/>
</timers>`;
  const { w, result } = await load(script, items);
  assert.equal(result.code, 0, JSON.stringify(result.warnings));
  assert.ok(w.core.model.plugin(P));
});

test("a dotted name through a function, or past the end of a table, is missing", async () => {
  const { result } = await load(
    `t = { f = function () end }`,
    `<aliases><alias name="x" match="x" script="print.x" enabled="y"/></aliases>
<triggers><trigger name="y" match="y" script="t.g" enabled="y"/></triggers>`,
  );
  assert.equal(result.code, 30031);
  assert.deepEqual(
    result.warnings
      .filter((x) => x.code === "entry-point")
      .map((x) => x.message)
      .sort(),
    [
      'The alias (x) subroutine named "print.x" could not be found.',
      'The trigger (y) subroutine named "t.g" could not be found.',
    ],
  );
});

test("routines a module from the plugin's own folder defines are found", async () => {
  const script = `
local folder = GetPluginInfo (GetPluginID (), 20)
dofile (folder .. "lua\\\\helpers.lua")
`;
  const { result } = await load(script, timer("from_module"), {
    "worlds\\plugins\\sub\\lua\\helpers.lua": "function from_module () end\n",
  });
  assert.equal(result.code, 0, JSON.stringify(result.warnings));
});

test("routines defined only by the install callback are looked for too early", async () => {
  // MUSHclient looks for the routines before it calls OnPluginInstall
  const { result } = await load(
    `function OnPluginInstall () function late () end end`,
    timer("late"),
  );
  assert.equal(result.code, 30031);
});

test("a module that cannot be found by a pcall leaves its routines missing", async () => {
  // what a plugin looking for its files in a folder it is not installed in meets
  const script = `
local ok = pcall (dofile, GetInfo (66) .. "worlds\\\\plugins\\\\elsewhere\\\\helpers.lua")
loaded_ok = ok
`;
  const { result } = await load(script, timer("from_module"), {
    "worlds\\plugins\\sub\\lua\\helpers.lua": "function from_module () end\n",
  });
  assert.equal(result.code, 30031);
});
