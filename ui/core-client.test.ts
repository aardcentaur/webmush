// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page as a client: opening one world after another, the output starting empty for another world, find over the
// page's copy of the output, sending from the input line and the keypad,
// the world's input options, and the notices of a restart and a failure.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { Line } from "../protocol/lines.ts";
import type { ConnectionStatus, WorldStatus } from "../protocol/session.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { asciiBytes } from "./text.ts";

const V = PROTOCOL_VERSION;
const b = asciiBytes;
const A = b("worlds\\a.mcl");
const B = b("worlds\\b.mcl");

function ready() {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.start(
    { crossOriginIsolated: false, privateFileSystem: true, workers: true },
    { stopSignal: null, answerWindow: null },
    {
      output: { width: 800, height: 600, columns: 100, rows: 35 },
      font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
      focused: true,
      colourScheme: "dark",
      devicePixelRatio: 1,
    },
    "http://127.0.0.1:8400/ui/",
  );
  core.receive({
    version: V,
    kind: "ready",
    worlds: [
      { file: A, name: b("Alpha") },
      { file: B, name: b("Beta") },
    ],
    degraded: [],
  });
  env.take();
  const status = (world: WorldStatus, connection: ConnectionStatus = { state: "disconnected" }) =>
    core.receive({ version: V, kind: "status", world, connection, lines: 0 });
  const openStatus = (file: Uint8Array, name: string): WorldStatus => ({
    state: "open",
    file,
    name: b(name),
    encoding: "windows-1252",
  });
  const flush = () => {
    for (let f = env.frames.shift(); f !== undefined; f = env.frames.shift()) f();
  };
  return { env, core, status, openStatus, flush };
}

const line = (id: number, text: string): Line => ({
  id,
  kind: "mud",
  text: b(text),
  runs: [{ length: text.length, fore: 0xc0c0c0, back: 0, flags: 0, link: null }],
  ended: true,
  time: 0,
});

test("choosing a world with none open opens it at once", () => {
  const { env, core } = ready();
  core.chooseWorld(A);
  assert.deepEqual(
    env.take().map((m) => m.kind),
    ["openWorld"],
  );
  assert.equal(core.view.opening, null);
});

test("choosing another world closes the open one first and opens the next once it has closed", () => {
  const { env, core, status, openStatus } = ready();
  status(openStatus(A, "Alpha"));
  core.chooseWorld(B);
  assert.deepEqual(
    env.take().map((m) => m.kind),
    ["closeWorld"],
  );
  assert.deepEqual(core.view.opening, B);
  status({ state: "none" });
  const sent = env.take();
  assert.deepEqual(
    sent.map((m) => m.kind),
    ["openWorld"],
  );
  assert.deepEqual((sent[0] as { file: Uint8Array }).file, B);
  assert.equal(core.view.opening, null);
});

test("another world's output is cleared when it opens; a reopening of the same world keeps it", () => {
  const { env, core, status, openStatus, flush } = ready();
  status({ state: "opening", file: A, progress: "" });
  status(openStatus(A, "Alpha"));
  core.receive({ version: V, kind: "lines", changes: [{ op: "finish", line: line(1, "alpha") }] });
  flush();
  status({ state: "opening", file: A, progress: "after a restart" });
  flush();
  assert.deepEqual(env.output.texts(), ["alpha"]);
  status({ state: "none" });
  status({ state: "opening", file: B, progress: "" });
  flush();
  assert.deepEqual(env.output.texts(), []);
});

test("find searches the page's lines, continuing from the last match, and says when it runs out", () => {
  const { core } = ready();
  core.receive({
    version: V,
    kind: "lines",
    changes: [
      { op: "finish", line: line(1, "a goblin") },
      { op: "finish", line: line(2, "nothing") },
      { op: "finish", line: line(3, "two goblins") },
    ],
  });
  const q = { text: "goblin", matchCase: false, regex: false, up: true };
  assert.deepEqual(core.find(q), { id: 3, start: 4, end: 10 });
  assert.deepEqual(core.find(q), { id: 1, start: 2, end: 8 });
  assert.match(String(core.find(q)), /^No more matches above/);
  assert.deepEqual(core.find(q), { id: 3, start: 4, end: 10 }, "then it starts again");
  assert.equal(core.find({ ...q, text: "dragon" }), "“dragon” is not in the output.");
});

test("sending returns what the line holds next; the keypad sends without touching the history", () => {
  const { env, core, status, openStatus } = ready();
  status(openStatus(A, "Alpha"));
  env.take();
  assert.deepEqual(core.sendCommand("n;e"), { kind: "set", text: "", selectAll: false });
  core.sendKeypad("north");
  const sent = env.take();
  assert.deepEqual(
    sent.map((m) => (m.kind === "command" ? [m.origin, new TextDecoder().decode(m.text)] : m.kind)),
    [
      ["typed", "n;e"],
      ["typed", "north"],
    ],
  );
  assert.deepEqual(core.history.entries, ["n;e"]);
});

test("the input line's options come from the engine when it can give them, defaults when not", async () => {
  const { env, core } = ready();
  const asked = core.loadWorldOptions();
  const request = env.take()[0];
  assert.ok(request?.kind === "request" && request.request.op === "getOptions");
  core.receive({
    version: V,
    kind: "reply",
    id: request.id,
    op: "getOptions",
    outcome: "ok",
    result: { options: { arrow_keys_wrap: 1, auto_repeat: 0 } },
  });
  await asked;
  assert.equal(core.history.options.arrowKeysWrap, true);
  const again = core.loadWorldOptions();
  const second = env.take()[0];
  assert.ok(second?.kind === "request");
  core.receive({
    version: V,
    kind: "reply",
    id: second.id,
    op: "getOptions",
    outcome: "error",
    error: { code: "failed", message: "getOptions is not built yet" },
  });
  await again;
  assert.equal(
    core.history.options.arrowKeysWrap,
    true,
    "a refusal leaves the options as they were",
  );
  assert.ok(core.view.log.some((l) => l.text.includes("MUSHclient's defaults")));
});

test("a restart's notice stays until dismissed and is replaced by a new restart", () => {
  const { core } = ready();
  core.receive({
    version: V,
    kind: "engineRestarting",
    running: null,
    description: "died",
  });
  assert.ok(core.view.restarting !== null);
  core.receive({ version: V, kind: "engineRestarted", disabled: null, lastSaved: null });
  assert.equal(core.view.restarting, null);
  assert.match(core.view.restarted ?? "", /^The world is loaded again\./);
  core.dismissRestarted();
  assert.equal(core.view.restarted, null);
});

test("failures carry their reason for the notice: another tab, storage, the engine gone", () => {
  for (const reason of ["elsewhere", "storage"] as const) {
    const { core } = ready();
    core.receive({ version: V, kind: "failed", reason, message: "" });
    assert.equal(core.view.failureReason, reason);
  }
  const { core } = ready();
  core.workerFailed("out of memory");
  assert.equal(core.view.failureReason, "engine");
  const stale = ready();
  stale.core.receive({ version: 99, kind: "status" });
  assert.equal(stale.core.view.failureReason, "version");
});
