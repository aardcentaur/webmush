// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The worlds list and the notice about the client's state: what each world
// offers in each state, and what the page says when there are no worlds,
// storage was refused, another tab holds the store, the connection dropped,
// or the engine is restarting or has restarted.

import assert from "node:assert/strict";
import { test } from "node:test";
import { asciiBytes } from "./text.ts";
import type { WorldsInput } from "./worlds.ts";
import {
  banner,
  cannotDelete,
  deleteQuestion,
  fileAddress,
  panelWanted,
  targetChoice,
  worldRows,
  worldTarget,
} from "./worlds.ts";

const A = asciiBytes("worlds\\a.mcl");
const B = asciiBytes("worlds\\b.mcl");

const base: WorldsInput = {
  phase: "ready",
  failure: null,
  failureReason: null,
  worlds: [
    { file: A, name: "Alpha", target: "amethyst" },
    { file: B, name: "Beta", target: "" },
  ],
  targets: null,
  world: { state: "none" },
  worldText: "No world open.",
  connection: { state: "disconnected" },
  restarting: null,
  restarted: null,
  canMake: true,
  opening: null,
};

const open = (connection: WorldsInput["connection"]): WorldsInput => ({
  ...base,
  world: { state: "open", file: A, name: asciiBytes("Alpha"), encoding: "windows-1252" },
  connection,
});

test("with nothing open every world can be opened", () => {
  const rows = worldRows(base);
  assert.deepEqual(
    rows.map((r) => [r.name, r.state, r.actions]),
    [
      ["Alpha", "closed", ["open"]],
      ["Beta", "closed", ["open"]],
    ],
  );
  assert.equal(banner(base), null);
});

test("an open world offers connect and close; the others can be opened instead", () => {
  const rows = worldRows(open({ state: "disconnected" }));
  assert.deepEqual(rows[0]?.actions, ["connect", "close"]);
  assert.equal(rows[0]?.current, true);
  assert.equal(rows[0]?.state, "open, not connected");
  assert.deepEqual(rows[1]?.actions, ["open"]);
});

test("while connected (or connecting) the others cannot be opened, and say why", () => {
  for (const c of [{ state: "connected", since: 1 }, { state: "connecting" }] as const) {
    const rows = worldRows(open(c));
    assert.deepEqual(rows[0]?.actions, ["disconnect", "close"]);
    assert.deepEqual(rows[1]?.actions, []);
    assert.equal(rows[1]?.unavailable, "Disconnect the open world first.");
  }
});

test("a world waiting to open after the current one closes shows as opening", () => {
  const v = { ...open({ state: "disconnected" }), opening: B };
  const rows = worldRows(v);
  assert.equal(rows[1]?.state, "opening…");
  assert.deepEqual(rows[1]?.actions, []);
});

test("a world that failed to open says why and can be tried again", () => {
  const rows = worldRows({ ...base, world: { state: "failed", file: B, reason: "bad XML" } });
  assert.equal(rows[1]?.state, "could not open: bad XML");
  assert.deepEqual(rows[1]?.actions, ["open"]);
});

test("nothing can be done while starting, failed or restarting", () => {
  for (const v of [
    { ...base, phase: "starting" as const },
    { ...base, phase: "failed" as const },
    { ...open({ state: "connected", since: 1 }), restarting: "reloading" },
  ]) {
    assert.ok(worldRows(v).every((r) => r.actions.length === 0));
  }
});

test("no worlds yet: the notice offers a new world, or says it cannot be made here", () => {
  const none = { ...base, worlds: [] };
  assert.deepEqual(banner(none), {
    id: "no-worlds",
    tone: "info",
    text: "You have no worlds yet. Make one to choose the MUD to play.",
    action: "new-world",
  });
  assert.equal(banner({ ...none, canMake: false })?.action, null);
});

test("storage refused, another tab holding the store, and a stale page each give a problem notice", () => {
  const storage = banner({
    ...base,
    phase: "failed",
    failure: "The saved worlds could not be opened.",
    failureReason: "storage",
  });
  assert.deepEqual([storage?.id, storage?.tone, storage?.action], ["failed", "problem", null]);
  const elsewhere = banner({
    ...base,
    phase: "failed",
    failure: "WebMUSH is already open in another tab",
    failureReason: "elsewhere",
  });
  assert.equal(elsewhere?.action, "reload");
  assert.equal(elsewhere?.text, "WebMUSH is already open in another tab");
  assert.equal(banner({ ...base, phase: "failed", failureReason: "version" })?.action, "reload");
});

test("a dropped connection is a warning with a way to connect again; the player's own disconnect is not", () => {
  const lost = banner(
    open({ state: "closed", reason: { kind: "connection-lost", code: 1006 }, at: 1 }),
  );
  assert.equal(lost?.id, "dropped");
  assert.equal(lost?.action, "connect");
  assert.match(lost?.text ?? "", /The connection was lost \(code 1006\)\. You can connect again\./);
  assert.equal(
    banner(open({ state: "closed", reason: { kind: "mud-closed", code: 4000 }, at: 1 }))?.id,
    "dropped",
  );
  assert.equal(
    banner(open({ state: "closed", reason: { kind: "client-closed", code: 1000 }, at: 1 })),
    null,
  );
  const rows = worldRows(
    open({ state: "closed", reason: { kind: "ping-timeout", code: 4005 }, at: 1 }),
  );
  assert.equal(rows[0]?.state, "open, connection lost");
  assert.deepEqual(rows[0]?.actions, ["connect", "close"]);
});

test("restarting comes before a dropped connection; restarted can be dismissed", () => {
  const dropped = open({ state: "closed", reason: { kind: "connection-lost", code: 1006 }, at: 1 });
  assert.equal(banner({ ...dropped, restarting: "reloading" })?.id, "restarting");
  const done = banner({ ...base, restarted: "The world is loaded again." });
  assert.deepEqual([done?.id, done?.action], ["restarted", "dismiss"]);
});

test("starting says so", () => {
  assert.equal(banner({ ...base, phase: "starting" })?.id, "starting");
});

test("each world shows its MUD, flagged when the server does not offer it", () => {
  const targets = [{ name: "amethyst", title: "Amethyst" }];
  const rows = worldRows({ ...base, targets });
  assert.deepEqual(
    rows.map((r) => [r.mud, r.targetProblem]),
    [
      ["Amethyst", null],
      ["no MUD named", "This world names no MUD, so it cannot connect."],
    ],
  );
  assert.deepEqual(worldTarget("elsewhere", targets), {
    mud: "elsewhere",
    problem: "This server does not offer the MUD “elsewhere”, so this world cannot connect here.",
  });
  assert.deepEqual(worldTarget("amethyst", null), { mud: "amethyst", problem: null });
});

test("every world can be downloaded or deleted once the engine is ready", () => {
  assert.deepEqual(
    worldRows(base).map((r) => r.manage),
    [
      ["download", "delete"],
      ["download", "delete"],
    ],
  );
  assert.deepEqual(
    worldRows({ ...base, phase: "starting" }).map((r) => r.manage),
    [[], []],
  );
});

test("the open world cannot be deleted, and the page says so plainly; a closed one asks first", () => {
  const v = open({ state: "disconnected" });
  assert.equal(
    cannotDelete(v, A),
    "“Alpha” is open. Close it first: a world cannot be deleted while it is open.",
  );
  assert.equal(cannotDelete(v, B), null);
  assert.equal(cannotDelete(base, A), null);
  assert.match(deleteQuestion("Beta"), /^Delete the world “Beta”\? .*cannot be brought back/);
});

test("choosing a world's MUD: offered at once when its MUD is missing and one is offered", () => {
  const one = [{ name: "testmud", title: "Test MUD" }];
  const two = [...one, { name: "amethystmud.example", title: "Amethyst" }];
  const imported = { file: asciiBytes("worlds\\i.mcl"), name: "I", target: "amethystmud.example" };
  assert.deepEqual(targetChoice(imported, one), {
    targets: one,
    preselect: "testmud",
    atOnce: true,
  });
  // A target named as the world's site is chosen at first.
  assert.deepEqual(targetChoice(imported, two), {
    targets: two,
    preselect: "amethystmud.example",
    atOnce: false,
  });
  const chosen = { ...imported, target: "testmud", site: "amethystmud.example", port: 23 };
  assert.equal(targetChoice(chosen, two)?.preselect, "amethystmud.example");
  assert.equal(targetChoice(chosen, one)?.atOnce, false);
  assert.equal(targetChoice(imported, null), null);
  assert.equal(
    fileAddress(chosen),
    "Its world file names amethystmud.example, port 23, kept as it was.",
  );
  assert.equal(fileAddress(imported), null);
});

test("a client for one MUD: no list's notice, and when its world file is missing, an offer to import", () => {
  const single = { title: "Amethyst", world: "worlds\\Amethyst.mcl", exists: true };
  const none = { ...base, worlds: [], single };
  // Its world is there: nothing to say (no "no worlds yet", no new world).
  assert.equal(banner(none), null);
  const missing = banner({ ...none, single: { ...single, exists: false } });
  assert.equal(missing?.id, "no-world-file");
  assert.equal(missing?.action, "import");
  assert.match(missing?.text ?? "", /^Amethyst's world file \(worlds\\Amethyst\.mcl\) is not in/);
  assert.match(missing?.text ?? "", /no preloaded files/);
  assert.ok(!/[Mm]ake/.test(missing?.text ?? ""));
  // Start-up and failures still come first.
  assert.equal(banner({ ...none, phase: "starting", single })?.id, "starting");
});

test("a client for any number of worlds shows its list from the start while no world is open", () => {
  // Starting: the panel is in its place, and its list fills in once ready.
  for (const phase of ["idle", "starting", "ready"] as const) {
    assert.equal(panelWanted({ ...base, phase }), true, phase);
    assert.equal(panelWanted({ ...base, worlds: [], phase }), true, phase);
  }
  // Failed, or files open only to be copied out: nothing in it can be done.
  assert.equal(panelWanted({ ...base, phase: "failed" }), false);
  assert.equal(panelWanted({ ...base, phase: "exportOnly" }), false);
  // A world opening or open: the output is what matters.
  assert.equal(panelWanted(open({ state: "disconnected" })), false);
  assert.equal(panelWanted({ ...base, world: { state: "opening", file: A, progress: "" } }), false);
});

test("a client for one MUD shows its files panel by itself only when its world file is missing", () => {
  const single = { title: "Amethyst", world: "worlds\\Amethyst.mcl", exists: true };
  // Its world opens by itself once the engine is ready: no panel meanwhile.
  assert.equal(panelWanted({ ...base, worlds: [], single }), false);
  assert.equal(panelWanted({ ...base, worlds: [], phase: "starting", single }), false);
  // Missing: the panel, with the way to import it.
  assert.equal(panelWanted({ ...base, worlds: [], single: { ...single, exists: false } }), true);
  assert.equal(
    panelWanted({ ...base, phase: "starting", single: { ...single, exists: false } }),
    false,
  );
});

test("files open only to be copied out: the worlds banner gives way to the export-only panel", () => {
  assert.equal(banner({ ...base, worlds: [], phase: "exportOnly" }), null);
});
