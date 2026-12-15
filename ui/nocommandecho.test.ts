// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Display > No Command Echo on the page: the tick follows either cause the
// engine reports, the MUD's echo off keeps its rules for the input line, and
// the player's cause alone changes only the history and auto-repeat.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageToEngine } from "../protocol/messages.ts";
import type { PageState } from "../protocol/startup.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { CommandHistory } from "./history.ts";
import { menuItemState } from "./menus.ts";
import { input } from "./menufakes.test.ts";

const V = PROTOCOL_VERSION;

const PAGE: PageState = {
  output: { width: 800, height: 600, columns: 100, rows: 35 },
  font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 1,
};

function started() {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.start(
    { crossOriginIsolated: false, privateFileSystem: true, workers: true },
    { stopSignal: null, answerWindow: null },
    PAGE,
    "http://127.0.0.1:8400/ui/",
  );
  env.take();
  return { env, core };
}

const echo = (core: PageCore, on: boolean, player?: boolean): void =>
  core.receive({
    version: V,
    kind: "effect",
    effect: { effect: "noEcho", on, ...(player === undefined ? {} : { player }) },
  });

const commands = (env: FakeEnv): PageToEngine[] => env.take().filter((m) => m.kind === "command");

test("the tick follows either cause: the MUD's, the player's, both, neither", () => {
  const { core } = started();
  assert.equal(core.commandEchoOff, false);
  echo(core, false, true);
  assert.equal(core.commandEchoOff, true);
  assert.equal(core.view.noEcho, false);
  echo(core, true, true);
  assert.equal(core.commandEchoOff, true);
  echo(core, true);
  assert.equal(core.commandEchoOff, true);
  assert.equal(core.view.playerNoEcho, false);
  echo(core, false);
  assert.equal(core.commandEchoOff, false);
});

test("the menu item is ticked from the state the page holds", () => {
  const { core } = started();
  echo(core, false, true);
  assert.equal(
    menuItemState("NoCommandEcho", input({ noCommandEcho: core.commandEchoOff })).checked,
    true,
  );
  echo(core, false);
  assert.equal(
    menuItemState("NoCommandEcho", input({ noCommandEcho: core.commandEchoOff })).checked,
    false,
  );
});

test("the player's cause: the line is sent unmarked and cleared, kept out of the history", () => {
  const { env, core } = started();
  core.history.options = { ...core.history.options, autoRepeat: true };
  echo(core, false, true);
  assert.equal(core.history.masked, false, "the input line is not masked");
  const outcome = core.sendCommand("look");
  const [m] = commands(env);
  assert.ok(m !== undefined && m.kind === "command");
  assert.equal(m.secret, undefined, "not a secret line");
  assert.deepEqual(
    outcome,
    { kind: "set", text: "", selectAll: false },
    "auto-repeat does not keep it",
  );
  assert.deepEqual(core.history.entries, []);
  // always_record_command_history keeps it
  core.history.options = { ...core.history.options, alwaysRecordCommandHistory: true };
  core.sendCommand("score");
  assert.deepEqual(core.history.entries, ["score"]);
  // a send-now macro follows the same rule
  core.history.options = { ...core.history.options, alwaysRecordCommandHistory: false };
  core.sendMacro("north", true);
  assert.deepEqual(core.history.entries, ["score"]);
  // echo back on: kept, and auto-repeat keeps the line
  echo(core, false);
  assert.deepEqual(core.sendCommand("look"), { kind: "set", text: "look", selectAll: true });
  assert.deepEqual(core.history.entries, ["score", "look"]);
});

test("the MUD's cause keeps its rules: the line is marked secret and kept nowhere", () => {
  const { env, core } = started();
  echo(core, true);
  assert.equal(core.history.masked, true);
  core.sendCommand("hunter2");
  const [m] = commands(env);
  assert.ok(m !== undefined && m.kind === "command");
  assert.equal(m.secret, true);
  assert.deepEqual(core.history.entries, []);
  // both causes: still the MUD's rules
  echo(core, true, true);
  core.sendCommand("again");
  const [n] = commands(env);
  assert.ok(n !== undefined && n.kind === "command" && n.secret === true);
});

test("the history's own rule: kept out while the player's cause holds, PushCommand still adds", () => {
  const h = new CommandHistory();
  h.noEcho = true;
  h.sent("a");
  assert.deepEqual(h.entries, []);
  h.pushed("b");
  assert.deepEqual(h.entries, ["b"]);
  h.noEcho = false;
  h.sent("c");
  assert.deepEqual(h.entries, ["b", "c"]);
});
