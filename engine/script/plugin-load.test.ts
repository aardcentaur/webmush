// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Loading a plugin on the real engine: what GetPluginInfo answers while the
// plugin's own script runs at load, a plugin in a script language WebMUSH
// cannot run, and the loader's per-plugin results and the state hook
// offered through startWorldEngine.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginLoadResult } from "../api/loader.ts";
import type { VmHost, VmState } from "../api/vm.ts";
import { bytes, text } from "./bytes.ts";
import { pluginXml, testWorld, worldXml } from "./world-testing.test.ts";

const P = "eeeeeeeeeeeeeeeeeeeeeeee";

const INFO_AT_LOAD = `
info = {}
for i = 1, 25 do
  local v = GetPluginInfo (GetPluginID (), i)
  info [i] = v == nil and "nil" or v
end`;

test("every GetPluginInfo selector answers while the plugin's script runs at load", async () => {
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["deep\\p.xml"] }),
      "worlds\\plugins\\deep\\p.xml": pluginXml({
        name: "Early",
        id: P,
        script: INFO_AT_LOAD,
        items: `<aliases><alias match="hi" enabled="y"><send>x</send></alias></aliases>
<variables><variable name="v">1</variable></variables>`,
      }),
    },
    worldFile: "worlds\\w.mcl",
  });
  const got = w.lua(P, `return unpack (info, 1, 25)`);
  const written = Math.floor(new Date(2026, 11, 1, 10, 0, 0).getTime() / 1000);
  // the loader keeps the script with Windows line ends
  const script = INFO_AT_LOAD.trim().replace(/\n/g, "\r\n");
  assert.deepEqual(got.slice(0, 23), [
    "Early",
    "test",
    "A test plugin.",
    script,
    "lua",
    "C:\\MUSHclient\\worlds\\plugins\\deep\\p.xml",
    P,
    "testing",
    0, // triggers
    1, // aliases
    0, // timers
    1, // variables
    written,
    "nil", // no date_modified
    false, // save_state
    true, // a script engine
    true, // enabled
    4, // requires
    1, // version
    "C:\\MUSHclient\\worlds\\plugins\\deep\\",
    0, // not yet in the plugin list
    Math.floor(w.clock.now() / 1000), // installed: when the plugin was made
    "", // no calling plugin
  ]);
  assert.equal(typeof got[23], "number");
  assert.equal(got[24], 5000);
  // after install the list position is known, and the rest is unchanged
  assert.deepEqual(w.lua(P, `return GetPluginInfo (GetPluginID (), 21)`), [1]);
  assert.deepEqual(w.lua(P, `return GetPluginInfo (GetPluginID (), 20)`), [
    "C:\\MUSHclient\\worlds\\plugins\\deep\\",
  ]);
});

test("a plugin that fails at load leaves no record behind", async () => {
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["bad.xml"] }),
      "worlds\\plugins\\bad.xml": pluginXml({ name: "Bad", id: P, script: "error 'no'" }),
    },
    worldFile: "worlds\\w.mcl",
  });
  assert.equal(w.core.model.plugin(P), undefined);
  assert.equal(w.loader.record(P), undefined);
});

function vbPlugin(language: string): string {
  return pluginXml({ name: "Vee", id: P, script: 'Sub Hello\n world.Note "hi"\nEnd Sub' }).replace(
    `language="Lua"`,
    `language="${language}"`,
  );
}

test("a plugin in another script language is refused without compiling it", async () => {
  for (const language of ["VBscript", "JScript", "PerlScript", "Python"]) {
    const loads: { path: string; result: PluginLoadResult }[] = [];
    const states: string[] = [];
    const w = await testWorld({
      files: {
        "worlds\\w.mcl": worldXml({
          plugins: ["v.xml"],
          extra: `script_errors_to_output_window="y"`,
        }),
        "worlds\\plugins\\v.xml": vbPlugin(language),
      },
      worldFile: "worlds\\w.mcl",
      setup: {
        onPluginLoad: (path, result) => loads.push({ path, result }),
        afterState: (_h: VmHost, state: VmState) => states.push(state.owner),
      },
    });
    const lower = language.toLowerCase();
    assert.equal(w.core.model.plugin(P), undefined, language);
    // no Lua state was made for it
    assert.deepEqual(states, ["world"], language);
    assert.equal(loads.length, 1);
    assert.equal(loads[0]?.path, "C:\\MUSHclient\\worlds\\plugins\\v.xml");
    const r = loads[0]!.result;
    assert.equal(r.code, 30031);
    assert.equal(r.failure?.message, "Could not initialise script engine");
    assert.ok(!r.warnings.some((x) => x.code === "script-error"), language);
    // CScriptEngine::ShowError, in the output window as the world asks
    const lines = w.lines();
    const at = lines.indexOf(`finding CLSID of scripting language "${lower}"`);
    assert.ok(at >= 0, lines.join("|"));
    assert.equal(lines[at + 1], "Plugin: Vee (called from world: Test World)");
    // the description, as wrapped at the output's width
    assert.ok(
      lines
        .slice(at + 2)
        .join("")
        .startsWith(
          `Error -2147221005 occurred when finding CLSID of scripting language "${lower}":` +
            "Invalid class string",
        ),
      lines.slice(at + 2).join("|"),
    );
  }
});

test("without script errors in the output window, the error goes to the script-error dialog", async () => {
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["v.xml"] }),
      "worlds\\plugins\\v.xml": vbPlugin("vbscript"),
    },
    worldFile: "worlds\\w.mcl",
  });
  const notices = w.output.notices.filter((n) => n.notice === "scriptError");
  assert.equal(notices.length, 1);
  const n = notices[0]!;
  assert.ok(n.notice === "scriptError");
  assert.equal(n.source.plugin?.id, P);
  assert.equal(
    text(n.message),
    'finding CLSID of scripting language "vbscript"\n' +
      "Plugin: Vee (called from world: Test World)\n" +
      'Error -2147221005 occurred when finding CLSID of scripting language "vbscript":\n\n' +
      "Invalid class string\r\n",
  );
});

test("onPluginLoad hears LoadPlugin too; afterState runs in every new state", async () => {
  const loads: string[] = [];
  const seen: string[] = [];
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["a.xml"] }),
      "worlds\\plugins\\a.xml": pluginXml({ name: "A", id: P, script: "marked = afterState" }),
      "worlds\\plugins\\b.xml": pluginXml({
        name: "B",
        id: "ffffffffffffffffffffffff",
        script: "marked = afterState",
      }),
    },
    worldFile: "worlds\\w.mcl",
    setup: {
      onPluginLoad: (path, result) => loads.push(`${path}=${result.code}`),
      afterState: (h: VmHost, state: VmState) => {
        seen.push(state.owner);
        const r = h.run(state, bytes(`afterState = package.path ~= nil`), bytes("=hook"));
        assert.equal(r.kind, "ok");
      },
    },
  });
  assert.deepEqual(w.lua(P, `return marked`), [true]);
  assert.deepEqual(
    w.lua(null, `return LoadPlugin ("C:\\\\MUSHclient\\\\worlds\\\\plugins\\\\b.xml")`),
    [0],
  );
  assert.deepEqual(w.lua("ffffffffffffffffffffffff", `return marked`), [true]);
  assert.deepEqual(loads, [
    "C:\\MUSHclient\\worlds\\plugins\\a.xml=0",
    "C:\\MUSHclient\\worlds\\plugins\\b.xml=0",
  ]);
  assert.deepEqual(seen.sort(), ["eeeeeeeeeeeeeeeeeeeeeeee", "ffffffffffffffffffffffff", "world"]);
});

test("a plugin file the client leaves out is not loaded by LoadPlugin or ReloadPlugin either", async () => {
  const LOADER = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const SKIPPED = "bbbbbbbbbbbbbbbbbbbbbbbb";
  const skipped: [string, string][] = [];
  const loads: string[] = [];
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["loader.xml"] }),
      "worlds\\plugins\\loader.xml": pluginXml({
        name: "Loader",
        id: LOADER,
        script: `at_load = LoadPlugin (GetInfo (60) .. "Left_Out.XML")`,
      }),
      "worlds\\plugins\\left_out.xml": pluginXml({
        name: "LeftOut",
        id: SKIPPED,
        script: "ran = 1",
      }),
      "worlds\\plugins\\other.xml": pluginXml({ name: "Other", id: P, script: "" }),
    },
    worldFile: "worlds\\w.mcl",
    setup: {
      skipPlugin: (path) => /(^|\\)left_out\.xml$/i.test(path),
      onPluginSkipped: (path, askedBy) => skipped.push([path, askedBy]),
      onPluginLoad: (path) => loads.push(path),
    },
  });
  // At load, from the plugin's own script.
  assert.deepEqual(w.lua(LOADER, `return at_load`), [0]);
  assert.deepEqual(skipped, [
    ["C:\\MUSHclient\\worlds\\plugins\\left_out.xml", `the plugin Loader (${LOADER})`],
  ]);
  // Later, from the plugin and from the world's script; any case.
  assert.deepEqual(w.lua(LOADER, `return LoadPlugin (GetInfo (60) .. "LEFT_OUT.xml")`), [0]);
  assert.deepEqual(w.lua(null, `return LoadPlugin (GetInfo (60) .. "left_out.xml")`), [0]);
  assert.deepEqual(
    skipped.map(([, by]) => by),
    [`the plugin Loader (${LOADER})`, `the plugin Loader (${LOADER})`, "the world's script"],
  );
  // Nothing of it is there: as MUSHclient answers for a plugin not installed.
  assert.deepEqual(
    w.lua(
      LOADER,
      `return IsPluginInstalled ("${SKIPPED}"), GetPluginInfo ("${SKIPPED}", 1), GetPluginInfo ("${SKIPPED}", 17), select ("#", GetPluginInfo ("${SKIPPED}", 1))`,
    ),
    [false, null, null, 1],
  );
  assert.deepEqual(w.lua(null, `return #GetPluginList ()`), [1]);
  assert.ok(
    loads.every((p) => !/left_out/i.test(p)),
    loads.join("|"),
  );
  // Other files still load.
  assert.deepEqual(w.lua(LOADER, `return LoadPlugin (GetInfo (60) .. "other.xml")`), [0]);
  assert.deepEqual(w.lua(null, `return IsPluginInstalled ("${P}")`), [true]);
  // A loaded plugin reloaded keeps loading; the skip is by the file's name only.
  assert.deepEqual(w.lua(LOADER, `return ReloadPlugin ("${P}")`), [0]);
  assert.deepEqual(w.lua(null, `return IsPluginInstalled ("${P}")`), [true]);
  assert.equal(skipped.length, 3);
});
