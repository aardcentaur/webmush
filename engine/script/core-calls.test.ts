// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// World functions on the core's own calls, in a whole world on the real VM:
// the calling plugin while a plugin's script runs at load and inside
// CallPlugin (BroadcastPlugin's caller, DoAfter's owner), callbacks from
// outside a script (miniwindow hotspots), connecting, the session's facts in
// GetInfo and the functions that read them, the item info selectors the
// core's counts answer, and MUSHclient's `check` in every state.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MiniwinScripts } from "../api/miniwin.ts";
import { loadVmHost } from "../vm-host/host.ts";
import { bindWorldFunctions } from "./binding.ts";
import { REGISTRIES } from "./registries.ts";
import { sessionOf } from "./session.ts";
import { enc, pluginXml, testWorld, worldXml } from "./world-testing.test.ts";

const A = "aaaaaaaaaaaaaaaaaaaaaaa1";
const B = "bbbbbbbbbbbbbbbbbbbbbbb2";
const C = "ccccccccccccccccccccccc3";

const listener = pluginXml({
  name: "Listener",
  id: C,
  script: `
heard = {}
function OnPluginBroadcast (msg, id, name, text)
  heard [#heard + 1] = msg .. ":" .. id .. ":" .. text
end`,
});

const loader = pluginXml({
  name: "Loader",
  id: A,
  script: `
BroadcastPlugin (1, "loading")
DoAfter (60, "from A at load")`,
});

const relay = pluginXml({
  name: "Relay",
  id: B,
  script: `
function relay ()
  BroadcastPlugin (2, "relayed")
  return DoAfter (60, "from B in CallPlugin")
end
function OnPluginBroadcast () end`,
});

async function threePlugins() {
  return await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["c.xml", "a.xml", "b.xml"] }),
      "worlds\\plugins\\c.xml": listener,
      "worlds\\plugins\\a.xml": loader,
      "worlds\\plugins\\b.xml": relay,
    },
    worldFile: "worlds\\w.mcl",
  });
}

const timerSends = (w: Awaited<ReturnType<typeof testWorld>>, id: string | null): string[] => {
  const o = w.core.model.owner(id);
  return o === undefined ? [] : o.timers.ordered().map((t) => t.fields.send);
};

test("at load and inside CallPlugin the plugin running is the caller: BroadcastPlugin and DoAfter", async () => {
  const w = await threePlugins();
  assert.deepEqual(timerSends(w, A), ["from A at load"]);
  assert.deepEqual(w.lua(A, `return CallPlugin ("${B}", "relay")`), [0, 0]);
  assert.deepEqual(timerSends(w, B), ["from B in CallPlugin"]);
  assert.deepEqual(timerSends(w, null), []);
  assert.deepEqual(w.lua(C, `return heard [1], heard [2], heard [3]`), [
    `1:${A}:loading`,
    `2:${B}:relayed`,
    null,
  ]);
});

test("a hotspot callback goes through the core: errors are told, the plugin current", async () => {
  let scripts: MiniwinScripts | null = null;
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["b.xml"] }),
      "worlds\\plugins\\b.xml": pluginXml({
        name: "Hot",
        id: B,
        script: `
function down (flags, id) who = GetPluginID () .. " " .. id end
function broken () error ("bad hotspot") end`,
      }),
    },
    worldFile: "worlds\\w.mcl",
    setup: {
      sessionRegistries: (parts) => {
        scripts = parts.miniwinScripts;
        return [];
      },
    },
  });
  const s = scripts as MiniwinScripts | null;
  assert.ok(s !== null);
  let outcomes: string[] = [];
  s.submit(() => {
    outcomes = [s.call(B, "down", [0, enc("h1")]).kind, s.call(B, "broken", [0, enc("h1")]).kind];
  });
  w.loop.run();
  assert.deepEqual(outcomes, ["ok", "error"]);
  assert.deepEqual(w.lua(B, "return who"), [`${B} h1`]);
  assert.ok(w.output.notices.some((n) => n.notice === "scriptError"));
});

test("the mouse moving calls OnPluginMouseMoved in each plugin; one that fails is not called again", async () => {
  let scripts: MiniwinScripts | null = null;
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["a.xml", "b.xml"] }),
      "worlds\\plugins\\a.xml": pluginXml({
        name: "Broken",
        id: A,
        script: `calls = 0
function OnPluginMouseMoved () calls = calls + 1 error ("bad move") end`,
      }),
      "worlds\\plugins\\b.xml": pluginXml({
        name: "Good",
        id: B,
        script: `function OnPluginMouseMoved (...)
  heard = (heard or "") .. table.concat ({...}, ",") .. "/" .. select ("#", ...) .. " "
end`,
      }),
    },
    worldFile: "worlds\\w.mcl",
    setup: {
      sessionRegistries: (parts) => {
        scripts = parts.miniwinScripts;
        return [];
      },
    },
  });
  const s = scripts as MiniwinScripts | null;
  assert.ok(s !== null);
  s.submit(() => s.mouseMoved?.(12, 34, "win"));
  s.submit(() => s.mouseMoved?.(-1, -1, ""));
  w.loop.run();
  assert.deepEqual(w.lua(A, "return calls"), [1]);
  assert.equal(w.output.notices.filter((n) => n.notice === "scriptError").length, 1);
  assert.deepEqual(w.lua(B, "return heard"), ["12,34,win/3 -1,-1,/3 "]);
});

test("Connect asks the wire; Disconnect when closed is 30002", async () => {
  const w = await testWorld({
    worldFile: "worlds\\w.mcl",
    files: { "worlds\\w.mcl": worldXml({}) },
  });
  w.trace.length = 0;
  assert.deepEqual(w.lua(null, `return Disconnect (), Connect (), GetInfo (107), Connect ()`), [
    30002,
    0,
    true,
    30001,
  ]);
  assert.ok(w.trace.includes("connect"));
  w.core.submit({ kind: "connected" });
  w.loop.run();
  assert.deepEqual(w.lua(null, `return IsConnected (), GetInfo (107)`), [true, false]);
});

test("GetInfo and the functions that read the session's facts", async () => {
  const w = await testWorld({
    worldFile: "worlds\\w.mcl",
    files: { "worlds\\w.mcl": worldXml({ extra: `speed_walk_delay="500"` }) },
    connect: true,
  });
  w.core.submit({ kind: "data", bytes: enc("one\n\ntwo\n") });
  w.loop.run();
  w.type("look");
  w.lua(null, `Queue ("north", false); Queue ("south", false)`);
  assert.deepEqual(w.lua(null, `return GetInfo (222)`), [2]);
  const q = w.lua(null, `return GetQueue ()`)[0] as { array: Uint8Array[] };
  assert.deepEqual(
    q.array.map((b) => String.fromCharCode(...b)),
    ["north", "south"],
  );
  assert.deepEqual(w.lua(null, `DiscardQueue (); return GetQueue (), GetInfo (222)`), [null, 0]);
  const connectSeconds = Math.floor(w.clock.now() / 1000);
  w.loop.advance(3000, 1000);
  assert.deepEqual(
    w.lua(
      null,
      `return GetInfo (216), GetInfo (217), GetInfo (203), GetInfo (222), GetInfo (230),
              GetInfo (301), GetInfo (310), GetInfo (87), GetInfo (101), GetInfo (103)`,
    ),
    [9, 6, 1, 0, 0, connectSeconds, 3, "look\r\n", false, false],
  );
  assert.deepEqual(w.lua(null, `return GetReceivedBytes (), GetSentBytes ()`), [9, 6]);
  assert.deepEqual(w.lua(null, `return GetConnectDuration ()`), [3]);
  // Joined by "\n" once something came first (MUSHclient's loop): a leading
  // empty line adds nothing.
  assert.deepEqual(
    w.lua(null, `return GetRecentLines (2), GetRecentLines (3), GetRecentLines (0)`),
    ["two", "one\n\ntwo", ""],
  );
});

test("a script's RGB note colours are the core's: its own notes use them", async () => {
  const w = await testWorld({
    worldFile: "worlds\\w.mcl",
    files: { "worlds\\w.mcl": worldXml({ extra: `show_connect_disconnect="y"` }) },
    connect: true,
  });
  w.lua(null, `NoteColourRGB (0x112233, 0x445566)`);
  assert.deepEqual(w.core.facts.noteColours.inRgb, true);
  w.lua(null, `Disconnect ()`);
  let fore = -1;
  for (let i = 1; i <= w.core.buffer.count(); i++) {
    const line = w.core.buffer.line(i);
    if (line?.text.startsWith("--- Received")) fore = line.runs[0]?.fore ?? -1;
  }
  assert.equal(fore, 0x112233);
  assert.deepEqual(w.lua(null, `return GetNoteColourFore (), GetNoteColour ()`), [0x112233, -1]);
});

test("trigger and alias info: match attempts, the execution error, kept wildcards", async () => {
  const w = await testWorld({
    worldFile: "worlds\\w.mcl",
    files: { "worlds\\w.mcl": worldXml({}) },
    connect: true,
  });
  w.lua(
    null,
    `AddTriggerEx ("slow", "^(a+)+$", "", 1 + 32, -1, 0, "", "", 0, 100)
     AddTriggerEx ("rep", "(\\\\d)", "", 1 + 32, 2, 0, "", "", 0, 100)
     SetTriggerOption ("rep", "repeat", "1")
     AddAlias ("go", "go *", "", 1, "")`,
  );
  w.core.submit({ kind: "data", bytes: enc("a".repeat(26) + "!\n1 2 3\n") });
  w.loop.run();
  const [error, attempts] = w.lua(
    null,
    `return GetTriggerInfo ("slow", 35), GetTriggerInfo ("slow", 38)`,
  );
  assert.ok((error as number) < 0);
  // tried once: a pattern out of use is not run again
  assert.equal(attempts, 1);
  // a recolouring repeat: the kept wildcard is the first match, the
  // pattern's last match the last repeat's
  assert.deepEqual(
    w.lua(null, `return GetTriggerInfo ("rep", 101), GetTriggerWildcard ("rep", "1")`),
    ["1", "3"],
  );
  w.type("go north");
  assert.deepEqual(w.lua(null, `return GetAliasInfo ("go", 101), GetAliasInfo ("go", 28)`), [
    "north",
    0,
  ]);
  w.type("look");
  assert.deepEqual(w.lua(null, `return GetAliasInfo ("go", 101), GetAliasInfo ("go", 31)`), [
    "",
    2,
  ]);
  // The time spent matching, in seconds.
  const [spent] = w.lua(null, `return GetAliasInfo ("go", 30)`);
  assert.ok(typeof spent === "number" && spent >= 0 && spent < 1);
});

test("MUSHclient's check is in every state: a world's, and one made on a bare VM's session", async () => {
  const w = await testWorld({
    worldFile: "worlds\\w.mcl",
    files: { "worlds\\w.mcl": worldXml({}) },
  });
  assert.deepEqual(w.lua(null, `return type (check)`), ["function"]);
  const host = await loadVmHost({ onOutput: () => {} });
  bindWorldFunctions(host, { registries: REGISTRIES, log: () => {} });
  const session = sessionOf(host);
  session.scripts.createState(A);
  const state = session.scripts.state(A);
  assert.ok(state !== undefined);
  const r = host.run(state, enc(`return pcall (check, 30001)`), enc("=t"));
  assert.equal(r.kind, "ok");
  if (r.kind === "ok") {
    assert.equal(r.values[0], false);
    assert.match(String.fromCharCode(...(r.values[1] as Uint8Array)), /already open/);
  }
});
