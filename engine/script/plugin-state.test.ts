// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A plugin's state file through a whole session, as MUSHclient keeps it
// (plugins.cpp, CPlugin::SaveState; xml_load_world.cpp, Load_Plugin_XML):
// written to `<state folder><world id>-<plugin id>-state.xml` with the
// plugin's variables after OnPluginSaveState has run, when the world is
// saved or closed (plugins that save state) and when the plugin calls
// SaveState (any plugin); read back whenever the plugin loads, whether or
// not it saves state, before its script runs. Then the world is opened in a
// fresh engine on the same store and the variables are there.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeClock, FakeLoop, RecordingOutput } from "../core/testing.test.ts";
import { loadVmHost } from "../vm-host/host.ts";
import type { Storage } from "../api/storage.ts";
import { startWorldEngine } from "./start.ts";
import { INSTALL, pluginXml, testWorld, WORLD_ID, worldXml } from "./world-testing.test.ts";

const KEEPER = "1111111111111111111111aa";
const ASKER = "2222222222222222222222bb";
const STATE = `${INSTALL}worlds\\plugins\\state\\`;

const keeper = pluginXml({
  name: "Keeper",
  id: KEEPER,
  saveState: true,
  script: `
seen_at_load = GetVariable ("count")
function OnPluginInstall ()
  SetVariable ("count", tostring ((tonumber (GetVariable ("count")) or 0) + 1))
end
function OnPluginSaveState ()
  SetVariable ("from_callback", "yes")
  -- MUSHclient refuses a SaveState while the state is being saved
  SetVariable ("nested", tostring (SaveState ()))
end
`,
});

// does not save state on its own: only when it calls SaveState
const asker = pluginXml({
  name: "Asker",
  id: ASKER,
  script: `
seen_at_load = GetVariable ("note")
function OnPluginSaveState () SetVariable ("asked", "1") end
`,
});

function read(storage: Storage, path: string): string | null {
  const f = storage.readFile(path);
  return f instanceof Uint8Array ? String.fromCharCode(...f) : null;
}

/** The world opened again in a fresh engine on `storage`. */
async function reopen(storage: Storage) {
  const clock = new FakeClock();
  const loop = new FakeLoop(clock);
  const engine = await startWorldEngine({
    loadHost: () => loadVmHost({ storage, onOutput: () => {} }),
    storage,
    worldPath: `${INSTALL}worlds\\w.mcl`,
    clock,
    loop,
    output: new RecordingOutput([]),
    log: () => {},
  });
  engine.core.submit({ kind: "start" });
  loop.run();
  const lua = (owner: string, source: string): unknown[] => {
    const r = engine.core.runAs(owner, () => engine.scripts.run(owner, source, "=test"));
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    return r.values.map((v) => (v instanceof Uint8Array ? String.fromCharCode(...v) : v));
  };
  return { engine, loop, lua };
}

test("a plugin's variables survive closing the world and opening it in a fresh engine", async () => {
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["keeper.xml", "asker.xml"] }),
      "worlds\\plugins\\keeper.xml": keeper,
      "worlds\\plugins\\asker.xml": asker,
    },
    worldFile: "worlds\\w.mcl",
  });
  assert.deepEqual(w.lua(KEEPER, `return GetVariable ("count"), seen_at_load`), ["1", null]);
  // bytes above 127 and XML's special characters survive (a NUL would end the
  // string at SetVariable, as in MUSHclient)
  w.lua(KEEPER, `SetVariable ("bytes", "a\\nb\\255<&>\\"'")`);
  w.lua(ASKER, `SetVariable ("note", "kept")`);
  // a plugin that does not save state writes its file only when it asks
  assert.equal(read(w.storage, `${STATE}${WORLD_ID}-${ASKER}-state.xml`), null);
  assert.deepEqual(w.lua(ASKER, `return SaveState ()`), [0]);
  const askerFile = read(w.storage, `${STATE}${WORLD_ID}-${ASKER}-state.xml`);
  assert.ok(askerFile !== null, "SaveState wrote the asker's file");
  assert.match(askerFile, /Plugin state saved\. Plugin: "Asker"\. World: "Test World"\./);
  assert.match(askerFile, /<variable name="asked">1<\/variable>/);

  w.core.submit({ kind: "close" });
  w.loop.run();
  const keeperFile = read(w.storage, `${STATE}${WORLD_ID}-${KEEPER}-state.xml`);
  assert.ok(keeperFile !== null, "closing wrote the keeper's file");
  assert.match(keeperFile, /<variable name="from_callback">yes<\/variable>/);

  const again = await reopen(w.storage);
  // read before the plugin's script runs, whether or not the plugin saves state
  assert.deepEqual(again.lua(KEEPER, `return seen_at_load, GetVariable ("count")`), ["1", "2"]);
  // MUSHclient's XML parser reads a line feed in text as CR LF
  assert.deepEqual(again.lua(KEEPER, `return GetVariable ("bytes")`), ["a\r\nb\xff<&>\"'"]);
  assert.deepEqual(again.lua(KEEPER, `return GetVariable ("from_callback")`), ["yes"]);
  assert.deepEqual(again.lua(ASKER, `return seen_at_load, GetVariable ("asked")`), ["kept", "1"]);
});

test("SaveState inside OnPluginSaveState is refused while the state is being saved", async () => {
  const w = await counter();
  // the nested call meets the save in progress: ePluginCouldNotSaveState (30038 in
  // MUSHclient's errors.h; its Lua error_code table gives 30037)
  assert.deepEqual(w.lua(KEEPER, `return SaveState (), calls, nested`), [0, 1, 30038]);
});

test("a world save runs OnPluginSaveState once and refuses a nested SaveState", async () => {
  const w = await counter();
  w.core.saveWorld();
  assert.deepEqual(w.lua(KEEPER, `return calls, nested`), [1, 30038]);
});

async function counter() {
  const counting = pluginXml({
    name: "Counter",
    id: KEEPER,
    saveState: true,
    script: `
calls = 0
function OnPluginSaveState ()
  calls = calls + 1
  nested = SaveState ()
end
`,
  });
  return await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["c.xml"] }),
      "worlds\\plugins\\c.xml": counting,
    },
    worldFile: "worlds\\w.mcl",
  });
}
