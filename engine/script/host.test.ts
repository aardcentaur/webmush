// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The script host and the plugin manager on the real VM and core: every way
// a call ends, MUSHclient's `check`, replacement modules, calls and
// broadcasts between plugins with the nesting limit, loading and unloading
// plugins, and a module death in the middle of a plugin's script followed
// by a rebuild from the last save. Also the world marked changed by the
// plugin functions, a plugin that is running refused to unload or reload,
// and CallPlugin when the routine's lookup raises an error.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "../api/storage.ts";
import { loadVmHostWith } from "../vm-host/host.ts";
import { PROBE_FACTORY } from "../vm-host/testing.test.ts";
import { bytes } from "./bytes.ts";
import {
  INSTALL,
  pluginXml,
  type TestWorld,
  testWorld,
  WORLD_ID,
  worldXml,
} from "./world-testing.test.ts";

const enc = bytes;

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

const D = "ddddddddddddddddddddddd4";

/** Alpha and Beta count the list changes they hear, and the world loads Gamma too. */
function countingFiles(): Record<string, string> {
  const count = "function OnPluginListChanged () lists = (lists or 0) + 1 end";
  const files = twoPluginFiles(count, count);
  files["worlds\\w.mcl"] = worldXml({ plugins: ["a.xml", "b.xml", "c.xml"] });
  files["worlds\\plugins\\c.xml"] = pluginXml({ name: "Gamma", id: C, script: "" });
  files["worlds\\plugins\\d.xml"] = pluginXml({ name: "Delta", id: D, script: "" });
  files["worlds\\plugins\\broken.xml"] = pluginXml({
    name: "Broken",
    id: "eeeeeeeeeeeeeeeeeeeeeee5",
    script: "error ('broken at load')",
  });
  return files;
}

/** The world marked unchanged, and the counts of list changes set to 0. */
function fresh(w: TestWorld): void {
  w.lua(null, "SetChanged (false)");
  w.lua(A, "lists = 0");
  w.lua(B, "lists = 0");
}

/** The list changes Alpha and Beta heard, and whether the world is marked changed. */
function heard(w: TestWorld): unknown[] {
  return [
    w.lua(A, "return lists")[0],
    w.lua(B, "return lists")[0],
    w.lua(null, "return GetInfo (111)")[0],
  ];
}

test("a ReloadPlugin whose load fails marks the world changed and tells the other plugins", async () => {
  const w = await testWorld({ files: countingFiles(), worldFile: "worlds\\w.mcl" });
  fresh(w);
  w.storage.writeFile(
    `${INSTALL}worlds\\plugins\\c.xml`,
    enc(pluginXml({ name: "Gamma", id: C, script: "error ('broken now')" })),
  );
  assert.deepEqual(w.lua(null, `return ReloadPlugin ("${C}")`), [30031]);
  assert.equal(w.core.model.plugin(C), undefined);
  assert.deepEqual(heard(w), [1, 1, true]);
});

test("a ReloadPlugin of a file the client leaves out marks the world changed and tells the other plugins", async () => {
  let skipGamma = false;
  const w = await testWorld({
    files: countingFiles(),
    worldFile: "worlds\\w.mcl",
    setup: { skipPlugin: (path) => skipGamma && /(^|\\)c\.xml$/i.test(path) },
  });
  assert.ok(w.core.model.plugin(C) !== undefined);
  skipGamma = true;
  fresh(w);
  assert.deepEqual(w.lua(null, `return ReloadPlugin ("${C}")`), [0]);
  assert.equal(w.core.model.plugin(C), undefined);
  assert.deepEqual(heard(w), [1, 1, true]);
});

test("LoadPlugin, ReloadPlugin and UnloadPlugin mark the world changed when they succeed", async () => {
  const w = await testWorld({ files: countingFiles(), worldFile: "worlds\\w.mcl" });
  assert.deepEqual(w.lua(null, "return GetInfo (111)"), [false]);
  fresh(w);
  assert.deepEqual(w.lua(null, `return LoadPlugin ("worlds\\\\plugins\\\\d.xml")`), [0]);
  assert.deepEqual(heard(w), [1, 1, true]);
  fresh(w);
  assert.deepEqual(w.lua(null, `return ReloadPlugin ("${D}")`), [0]);
  assert.deepEqual(heard(w), [1, 1, true]);
  fresh(w);
  assert.deepEqual(w.lua(null, `return UnloadPlugin ("${D}")`), [0]);
  assert.deepEqual(heard(w), [1, 1, true]);
  // A load that fails marks nothing and tells nothing.
  fresh(w);
  assert.deepEqual(w.lua(null, `return LoadPlugin ("nothere.xml")`), [30030]);
  assert.deepEqual(w.lua(null, `return LoadPlugin ("worlds\\\\plugins\\\\broken.xml")`), [30031]);
  assert.deepEqual(heard(w), [0, 0, false]);
});

test("a plugin with a script call in progress is neither unloaded nor reloaded", async () => {
  const files = twoPluginFiles(
    `function OnPluginClose () Note ("alpha closed") end
function callBeta () return CallPlugin ("${B}", "dropAlpha") end
function alive () return "alpha alive" end`,
    `function dropAlpha () return UnloadPlugin ("${A}"), ReloadPlugin ("${A}") end`,
  );
  const w = await testWorld({ files, worldFile: "worlds\\w.mcl" });
  // Alpha calls into Beta, and Beta tries to remove Alpha further up the calls.
  assert.deepEqual(w.lua(A, "return callBeta ()"), [0, 30046, 30046]);
  assert.ok(!w.lines().includes("alpha closed"));
  assert.deepEqual(w.lua(B, `return CallPlugin ("${A}", "alive")`), [0, "alpha alive"]);
  // The calling plugin is refused as well.
  assert.deepEqual(w.lua(B, `return UnloadPlugin ("${B}"), ReloadPlugin ("${B}")`), [30046, 30046]);
  // A plugin that is not running is reloaded and unloaded by another.
  assert.deepEqual(w.lua(B, `return ReloadPlugin ("${A}")`), [0]);
  assert.ok(w.lines().includes("alpha closed"));
  assert.deepEqual(w.lua(B, `return CallPlugin ("${A}", "alive")`), [0, "alpha alive"]);
  assert.deepEqual(w.lua(B, `return UnloadPlugin ("${A}")`), [0]);
  assert.equal(w.core.model.plugin(A), undefined);
});

test("when OnPluginListChanged loads a plugin, every plugin is called once more, the new one included", async () => {
  const files = countingFiles();
  files["worlds\\plugins\\a.xml"] = pluginXml({
    name: "Alpha",
    id: A,
    script: `lists = 0
function OnPluginListChanged ()
  lists = lists + 1
  if want then want = nil LoadPlugin ("worlds\\\\plugins\\\\d.xml") end
end`,
  });
  files["worlds\\plugins\\d.xml"] = pluginXml({
    name: "Delta",
    id: D,
    script: "function OnPluginListChanged () lists = (lists or 0) + 1 end",
  });
  const w = await testWorld({ files, worldFile: "worlds\\w.mcl" });
  fresh(w);
  w.lua(A, "want = true");
  assert.deepEqual(w.lua(null, `return UnloadPlugin ("${C}")`), [0]);
  assert.deepEqual(heard(w).slice(0, 2), [1, 1]);
  assert.deepEqual(w.lua(D, "return lists"), [null]);
  w.loop.run();
  assert.deepEqual(heard(w).slice(0, 2), [2, 2]);
  assert.deepEqual(w.lua(D, "return lists"), [1]);
});

test("a veto callback set to nil after the plugin was installed says no once", async () => {
  const files = twoPluginFiles(`function OnPluginSend () return true end`);
  const w = await testWorld({ files, worldFile: "worlds\\w.mcl", connect: true });
  w.lua(A, "OnPluginSend = nil");
  w.type("one");
  w.type("two");
  assert.deepEqual(w.output.sent, ["two\r\n"]);
});

test("a veto callback that raises an error says no once and is told", async () => {
  const files = twoPluginFiles(`function OnPluginSend () error ("no idea") end`);
  const w = await testWorld({ files, worldFile: "worlds\\w.mcl", connect: true });
  w.type("one");
  w.type("two");
  assert.deepEqual(w.output.sent, ["two\r\n"]);
  const told = w.output.notices.filter((n) => n.notice === "scriptError");
  assert.equal(told.length, 1);
});

test("a note written in a telnet subnegotiation in the middle of a line waits for the line's end", async () => {
  const files = twoPluginFiles(`function OnPluginTelnetSubnegotiation ()
  SendNoEcho ("x")
  Note ("y")
end`);
  files["worlds\\w.mcl"] = worldXml({
    plugins: ["a.xml", "b.xml"],
    items: `<triggers>
<trigger name="all" enabled="y" match="*" send_to="9" variable="seen"><send>[%1]</send></trigger>
</triggers>`,
  });
  const w = await testWorld({ files, worldFile: "worlds\\w.mcl", connect: true });
  for (const packet of ["Hello ", "\xff\xfa\xc9data\xff\xf0", "world\r\n"]) {
    w.core.submit({ kind: "data", bytes: enc(packet) });
  }
  w.loop.run();
  const lines = w.lines();
  const at = lines.indexOf("Hello world");
  assert.deepEqual(lines.slice(at, at + 2), ["Hello world", "y"]);
  assert.deepEqual(w.lua(null, `return GetVariable ("seen")`), ["[Hello world]"]);
  assert.deepEqual(w.output.sent, ["x\r\n"]);
});

test("CallPlugin returns the error raised while it looks the routine up", async () => {
  const files = twoPluginFiles(
    "",
    `function good () return "good" end
middle = setmetatable ({}, { __index = function () error ("middle failed", 0) end })
local old = (getmetatable (_G) or {}).__index
setmetatable (_G, { __index = function (t, k)
  if k == "viaIndex" then return function () return "indexed" end end
  if k == "raiser" then error ("lookup failed", 0) end
  if k == "tableRaiser" then error ({}) end
  if k == "numberRaiser" then error (42, 0) end
  if type (old) == "function" then return old (t, k) end
  if type (old) == "table" then return old [k] end
end })`,
  );
  const w = await testWorld({ files, worldFile: "worlds\\w.mcl" });
  const lines = w.lines().length;
  const notices = w.output.notices.length;
  const call = (from: string, routine: string) =>
    w.lua(from, `return CallPlugin ("${B}", "${routine}")`);
  const failed = "Error looking up plugin routine";
  assert.deepEqual(call(A, "raiser"), [30040, failed, "lookup failed"]);
  assert.deepEqual(call(A, "tableRaiser"), [
    30040,
    failed,
    "Non-string Lua error during routine lookup",
  ]);
  assert.deepEqual(call(A, "numberRaiser"), [30040, failed, "42"]);
  assert.deepEqual(call(A, "middle.inner.f"), [30040, failed, "middle failed"]);
  // A plugin calling itself.
  assert.deepEqual(call(B, "raiser"), [30040, failed, "lookup failed"]);
  // A name that is not there, and functions found directly and through __index.
  assert.deepEqual(call(A, "nosuch"), [30036, `No function 'nosuch' in plugin 'Beta' (${B})`]);
  assert.deepEqual(call(A, "good"), [0, "good"]);
  assert.deepEqual(call(A, "viaIndex"), [0, "indexed"]);
  // Nothing is written to the output or the notices.
  assert.equal(w.lines().length, lines);
  assert.equal(w.output.notices.length, notices);
});
