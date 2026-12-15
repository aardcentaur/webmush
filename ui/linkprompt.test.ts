// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { ConnectionStatus } from "../protocol/session.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { CommandHistory } from "./history.ts";
import { firstAction, promptLink, type PromptState } from "./linkprompt.ts";
import { asciiBytes } from "./text.ts";

const connected: ConnectionStatus = { state: "connected", since: 0 };
const state = (over: Partial<PromptState> = {}): PromptState => ({
  connection: connected,
  worldName: "Example MUD",
  masked: false,
  current: "",
  ...over,
});

test("only the first action counts; an empty one or one holding &text; does nothing", () => {
  assert.equal(firstAction("say hello|smile|wave"), "say hello");
  assert.equal(firstAction("look"), "look");
  assert.equal(firstAction(""), null);
  assert.equal(firstAction("say &text;|x"), null);
  assert.equal(firstAction("|second"), "");
  const h = new CommandHistory();
  assert.deepEqual(promptLink("", state(), h), { kind: "none", why: null });
  assert.deepEqual(promptLink("say hi|wave", state(), h), {
    kind: "input",
    outcome: { kind: "set", text: "say hi", selectAll: false },
  });
});

test("the connection is checked first: connecting tells, not connected asks", () => {
  const h = new CommandHistory();
  assert.deepEqual(promptLink("say", state({ connection: { state: "connecting" } }), h), {
    kind: "connecting",
    text: "The connection to Example MUD is currently being established.",
  });
  for (const c of [
    { state: "disconnected" },
    { state: "closed", reason: { kind: "client-closed", code: 1000 }, at: 0 },
  ] as ConnectionStatus[]) {
    assert.deepEqual(promptLink("say", state({ connection: c, masked: true }), h), {
      kind: "reconnect",
      text: "The connection to Example MUD is not open. Attempt to reconnect?",
    });
  }
});

test("typing is asked about before it is replaced, and the answer is followed", () => {
  const h = new CommandHistory();
  // Nothing typed since the line was last set: replaced without asking.
  assert.equal(promptLink("say", state({ current: "north" }), h).kind, "input");
  h.typed();
  const step = promptLink("say hi", state({ current: "north" }), h);
  assert.equal(step.kind, "input");
  if (step.kind !== "input" || step.outcome.kind !== "confirm") throw new Error("no question");
  assert.equal(step.outcome.current, "north");
  assert.equal(step.outcome.replacement, "say hi");
  assert.deepEqual(step.outcome.answer(true), { kind: "set", text: "say hi", selectAll: false });
  h.typed();
  const again = promptLink("say hi", state({ current: "north" }), h);
  if (again.kind !== "input" || again.outcome.kind !== "confirm") throw new Error("no question");
  assert.deepEqual(again.outcome.answer(false), { kind: "none" });
  // With the world's confirm_before_replacing_typing off, it is replaced at once.
  const quiet = new CommandHistory({ confirmBeforeReplacingTyping: false });
  quiet.typed();
  assert.deepEqual(promptLink("say", state({ current: "north" }), quiet), {
    kind: "input",
    outcome: { kind: "set", text: "say", selectAll: false },
  });
});

test("nothing goes into a masked input line", () => {
  const h = new CommandHistory();
  const step = promptLink("say", state({ masked: true }), h);
  assert.equal(step.kind, "none");
});

test("the page core: a note line's prompt link checks the connection too", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  const V = PROTOCOL_VERSION;
  core.receive({
    version: V,
    kind: "status",
    world: {
      state: "open",
      file: asciiBytes("w"),
      name: asciiBytes("Example MUD"),
      encoding: "windows-1252",
    },
    connection: { state: "disconnected" },
    lines: 0,
  });
  const link = {
    type: "prompt" as const,
    action: asciiBytes("say hi|wave"),
    text: "say hi|wave",
    hint: "",
    noteLine: true,
  };
  core.clickLink(link);
  assert.deepEqual(core.view.inputFill, {
    kind: "reconnect",
    text: "The connection to Example MUD is not open. Attempt to reconnect?",
  });
  assert.ok(env.parts.includes("input"));
  core.view.inputFill = null;
  core.receive({
    version: V,
    kind: "status",
    world: {
      state: "open",
      file: asciiBytes("w"),
      name: asciiBytes("Example MUD"),
      encoding: "windows-1252",
    },
    connection: { state: "connected", since: 0 },
    lines: 0,
  });
  env.line = { text: "north", start: 5, end: 5 };
  core.history.typed();
  core.clickLink(link);
  const step = core.view.inputFill as { kind: string; outcome: { kind: string } } | null;
  assert.equal(step?.kind, "input");
  assert.equal(step?.outcome.kind, "confirm");
  // Masked for a password: nothing, and the log says why.
  core.view.inputFill = null;
  core.receive({ version: V, kind: "effect", effect: { effect: "noEcho", on: true } });
  core.clickLink(link);
  assert.equal(core.view.inputFill, null);
  assert.ok(core.view.log.some((l) => /masked for a password/.test(l.text)));
});
