// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The script host and the plugin manager on the real VM and core: every way
// a call ends, MUSHclient's `check`, replacement modules, calls and
// broadcasts between plugins with the nesting limit, loading and unloading
// plugins, and a module death in the middle of a plugin's script followed
// by a rebuild from the last save.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "../api/storage.ts";
import { loadVmHostWith } from "../vm-host/host.ts";
import { PROBE_FACTORY } from "../vm-host/testing.test.ts";
import { pluginXml, testWorld, WORLD_ID, worldXml } from "./world-testing.test.ts";

const A = "aaaaaaaaaaaaaaaaaaaaaaa1";
const B = "bbbbbbbbbbbbbbbbbbbbbbb2";
const C = "ccccccccccccccccccccccc3";

function twoPluginFiles(extraA = "", extraB = ""): Record<string, string> {
  return {
    "worlds\\w.mcl": worldXml({ plugins: ["a.xml", "b.xml"] }),
    "worlds\\plugins\\a.xml": pluginXml({
      name: "Alpha",
      id: A,
      script: `
heard = {}
function OnPluginBroadcast (msg, id, name, text) heard[#heard + 1] = msg .. ":" .. name .. ":" .. text end
function ping (n) if n <= 0 then return "bottom" end
  local code, r = CallPlugin ("${B}", "pong", n - 1) return r end
function boom () error ("alpha failed") end
function me () return GetPluginID () end
${extraA}`,
    }),
    "worlds\\plugins\\b.xml": pluginXml({
      name: "Beta",
      id: B,
      script: `
heard = {}
function OnPluginBroadcast (msg, id, name, text) heard[#heard + 1] = msg .. ":" .. name .. ":" .. text end
function pong (n) if n <= 0 then return "bottom" end
  local code, r = CallPlugin ("${A}", "ping", n - 1) return r end
${extraB}`,
    }),
  };
}

test("each way a call ends becomes one outcome", async () => {
  const w = await testWorld();
  const s = w.scripts;
  assert.deepEqual(s.run(null, "x = 1", "=t"), { kind: "ok", values: [] });
  assert.equal(s.call(null, "nosuch", []).kind, "missing");
  const e = s.run(null, "error ('bad')", "=t");
  assert.equal(e.kind, "error");
  assert.match(e.kind === "error" ? e.message : "", /t:1: bad/);
  const syn = s.run(null, "x = = 1", "=t");
  assert.equal(syn.kind, "error");
  assert.equal(s.has(null, "print"), true);
  assert.equal(s.has(null, "nosuch"), false);
  // a state that does not exist
  assert.equal(s.call(C, "print", []).kind, "missing");
  s.setGlobal(null, "TriggerStyleRuns", {
    kind: "table",
    array: [{ kind: "table", array: [], keyed: [[new Uint8Array([116]), 1]] }],
    keyed: [],
  });
  assert.deepEqual(w.lua(null, "return #TriggerStyleRuns, TriggerStyleRuns[1].t"), [1, 1]);
  s.createState(C);
  assert.ok(s.state(C) !== undefined);
  s.closeState(C);
  s.closeState(C);
  assert.equal(s.state(C), undefined);
});

test("check, as MUSHclient defines it in every state", async () => {
  const w = await testWorld();
  assert.deepEqual(w.lua(null, "return pcall (check, 0)"), [true]);
  const r = w.lua(null, `return pcall (check, SetVariable ("bad-name", "x"))`);
  assert.equal(r[0], false);
  assert.match(String(r[1]), /The name of this object is invalid/);
  const u = w.lua(null, "return pcall (check, 12345)");
  assert.match(String(u[1]), /Unknown error code: 12345/);
});

test("a replacement module is preloaded under its name; an unbuilt function names itself", async () => {
  const w = await testWorld({
    setup: {
      modules: {
        "test.thing": {
          source: "return { answer = function () return 42 end }",
          unbuilt: ["later"],
        },
      },
    },
  });
  assert.deepEqual(w.lua(null, `local t = require "test.thing" return t.answer ()`), [42]);
  const e = w.lua(null, `local ok, e = pcall (require ("test.thing").later) return e`);
  assert.match(String(e[0]), /test\.thing\.later is not implemented in WebMUSH yet/);
  assert.deepEqual(
    w.lua(
      null,
      `local n = {} for k in pairs (package.preload) do n[#n + 1] = k end return table.concat (n, ",")`,
    ),
    ["test.thing"],
  );
  assert.deepEqual(w.lua(null, "return rawget (_G, 'thing'), rawget (_G, 'test')"), [null, null]);
  const missing = w.lua(null, `local ok, e = pcall (require, "nope") return e`);
  assert.match(String(missing[0]), /module 'nope' not found/);
});

test("CallPlugin and BroadcastPlugin between plugins, and the nesting limit", async () => {
  const w = await testWorld({ files: twoPluginFiles(), worldFile: "worlds\\w.mcl" });
  assert.deepEqual(w.lua(A, "return ping (4)"), ["bottom"]);
  // while A's function runs inside B's call, A is the current plugin
  assert.deepEqual(w.lua(B, `return CallPlugin ("${A}", "me")`), [0, A]);
  // an error in the called plugin: the code, the explanation, Lua's message
  const r = w.lua(B, `return CallPlugin ("${A}", "boom")`);
  assert.equal(r[0], 30040);
  assert.equal(r[1], `Runtime error in function 'boom', plugin 'Alpha' (${A})`);
  assert.match(String(r[2]), /alpha failed/);
  assert.ok(w.output.notices.some((n) => n.notice === "scriptError"));
  // calls nested past the VM's re-entry cap: Lua's own error in the innermost
  // plugin, reported, and each caller gets MUSHclient's error code; the engine carries on
  const deep = w.lua(A, "return ping (1000)");
  assert.match(String(deep[0]), /Runtime error in function '(ping|pong)'/);
  assert.ok(
    w.output.notices.some(
      (n) =>
        n.notice === "scriptError" && /C stack overflow/.test(String.fromCharCode(...n.message)),
    ),
  );
  assert.deepEqual(w.lua(A, "return ping (2)"), ["bottom"]);
  // a broadcast reaches every other enabled plugin with OnPluginBroadcast
  assert.deepEqual(w.lua(null, `return BroadcastPlugin (7, "news")`), [2]);
  assert.deepEqual(w.lua(A, "return heard[1]"), ["7::news"]);
  assert.deepEqual(w.lua(B, "return EnablePlugin ('" + A + "', false)"), [0]);
  assert.deepEqual(w.lua(B, `return CallPlugin ("${A}", "me")`), [
    30039,
    `Plugin 'Alpha' (${A}) disabled`,
  ]);
  assert.deepEqual(
    w.lua(B, `return PluginSupports ("${A}", "ping"), PluginSupports ("${A}", "x")`),
    [0, 30036],
  );
});

test("LoadPlugin, ReloadPlugin and UnloadPlugin with MUSHclient's codes", async () => {
  const files = twoPluginFiles();
  files["worlds\\plugins\\c.xml"] = pluginXml({
    name: "Gamma",
    id: C,
    script: `loads = (loads or 0) + 1
function OnPluginInstall () Note ("gamma in") end`,
  });
  files["worlds\\plugins\\broken.xml"] = pluginXml({
    name: "Broken",
    id: "dddddddddddddddddddddddd",
    script: "error ('broken at load')",
  });
  const w = await testWorld({ files, worldFile: "worlds\\w.mcl" });
  assert.deepEqual(w.lua(null, `return LoadPlugin ("worlds\\\\plugins\\\\c.xml")`), [0]);
  assert.ok(w.lines().includes("gamma in"));
  assert.deepEqual(w.lua(null, `return LoadPlugin ("worlds\\\\plugins\\\\c.xml")`), [30031]);
  assert.deepEqual(w.lua(null, `return LoadPlugin ("nothere.xml")`), [30030]);
  assert.deepEqual(w.lua(null, `return LoadPlugin ("worlds\\\\plugins\\\\broken.xml")`), [30031]);
  assert.equal(w.core.model.plugin("dddddddddddddddddddddddd"), undefined);
  assert.deepEqual(w.lua(C, `return ReloadPlugin ("${C}")`), [30046]);
  assert.deepEqual(w.lua(A, `return ReloadPlugin ("Gamma")`), [0]);
  assert.deepEqual(w.lua(C, "return loads"), [1]);
  assert.deepEqual(w.lua(A, `return UnloadPlugin ("${C}"), UnloadPlugin ("${C}")`), [0, 30034]);
  assert.equal(w.core.model.plugin(C), undefined);
});

test("a module death in the middle of a plugin's script: rebuilt from the last save", async () => {
  const files = twoPluginFiles(`
function OnPluginInstall () SetVariable ("installs", (GetVariable ("installs") or 0) + 1) end
function deep () local function g(n) return (string.gsub("x", "x", function () return g(n + 1) end)) end return g(1) end`);
  // Alpha saves its state, and has an alias that runs the deep function
  files["worlds\\plugins\\a.xml"] = files["worlds\\plugins\\a.xml"]!.replace(
    'save_state="n"',
    'save_state="y"',
  ).replace(
    "</plugin>",
    `</plugin>
<aliases><alias name="die" match="die" enabled="y" script="deep" sequence="100" /></aliases>`,
  );
  const w = await testWorld({
    files,
    worldFile: "worlds\\w.mcl",
    loadHost: (storage: Storage) =>
      loadVmHostWith(
        PROBE_FACTORY,
        { storage, onOutput: () => {} },
        {
          limitsOverride: { luaNesting: 50000, parserNesting: 50000 },
        },
      ),
  });
  w.lua(A, `SetVariable ("kept", "saved")`);
  assert.equal(w.core.saveState(A), 0);
  w.lua(A, `SetVariable ("kept", "after the save")`);
  const before = w.host();
  w.type("die");
  // the new module is made asynchronously; then the core loads the world again
  for (let i = 0; i < 50 && w.host() === before; i++) await new Promise((r) => setTimeout(r, 20));
  for (let i = 0; i < 50 && !w.trace.some((l) => l.startsWith("module restored")); i++) {
    w.loop.run();
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(
    w.trace.some((l) => l.startsWith("module died")),
    w.trace.join("|"),
  );
  assert.ok(
    w.trace.some((l) => l.startsWith("module restored")),
    w.trace.join("|"),
  );
  assert.notEqual(w.host(), before);
  const alpha = w.core.model.plugin(A);
  assert.equal(alpha?.variables.get("kept"), "saved");
  // the alias that was running is disabled; the plugin was installed again
  assert.equal(alpha?.aliases.get("die")?.fields.enabled, false);
  assert.equal(alpha?.variables.get("installs"), "2");
  assert.deepEqual(w.lua(A, `return GetVariable ("kept")`), ["saved"]);
  assert.ok(WORLD_ID.length === 24);
});
