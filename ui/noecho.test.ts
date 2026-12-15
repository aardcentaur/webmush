// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The input line while the MUD has turned echo off: the masking state, and
// what the page does with a line sent then (sent to the engine, kept out of
// the history, never auto-repeated, the line cleared, nothing recalled).

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { InputMask } from "./noecho.ts";
import { macroStep } from "./macros.ts";
import { CommandHistory } from "./history.ts";
import { decodeBytes } from "./text.ts";

const V = PROTOCOL_VERSION;

test("with dots chosen: on and off clear the line; history keys blocked, Escape clears, no copying", () => {
  const m = new InputMask(true, true);
  assert.equal(m.key("ArrowUp"), null, "as usual before");
  assert.equal(m.set(false), null, "no change");
  assert.deepEqual(m.set(true), { masked: true, echoOff: true, clear: true });
  assert.equal(m.set(true), null);
  assert.equal(m.key("ArrowUp"), "block");
  assert.equal(m.key("ArrowDown"), "block");
  assert.equal(m.key("Escape"), "clear");
  assert.equal(m.key("a"), null);
  assert.equal(m.canCopy, false);
  assert.equal(m.discs(5), "", "the browser draws the discs");
  assert.deepEqual(
    m.set(false),
    { masked: false, echoOff: false, clear: true },
    "typed and not sent: cleared",
  );
  assert.equal(m.canCopy, true);
  const page = new InputMask(false, true);
  page.set(true);
  assert.equal(page.method, "page");
  assert.equal(page.discs(3), "•••");
  page.set(false);
  assert.equal(page.discs(3), "");
});

test("a line sent with echo off: to the engine, not into the history, not repeated, the line cleared", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.history.options = { ...core.history.options, autoRepeat: true };
  assert.deepEqual(core.sendCommand("look"), { kind: "set", text: "look", selectAll: true });
  core.receive({ version: V, kind: "effect", effect: { effect: "noEcho", on: true } });
  assert.equal(core.view.noEcho, true);
  assert.ok(env.parts.includes("echo"));
  env.take();
  const out = core.sendCommand("s3cret");
  assert.deepEqual(out, { kind: "set", text: "", selectAll: false }, "cleared, auto-repeat or not");
  const sent = env.take();
  assert.equal(sent.length, 1);
  assert.ok(sent[0]?.kind === "command" && decodeBytes(sent[0].text, "utf-8") === "s3cret");
  assert.deepEqual(core.history.entries, ["look"], "never in the history");
  assert.ok(
    core.history.previous("").kind !== "set" ||
      (core.history.previous("") as { text: string }).text !== "s3cret",
  );
  assert.ok(!core.view.log.some((l) => l.text.includes("s3cret")), "never in the debug log");
  assert.ok(!core.view.notices.some((n) => n.text.includes("s3cret")), "never in a notice");
  core.receive({ version: V, kind: "effect", effect: { effect: "noEcho", on: false } });
  assert.equal(core.view.noEcho, false);
  core.sendCommand("north");
  assert.deepEqual(core.history.entries, ["look", "north"], "as usual again");
});

const masked = (core: PageCore, on = true): void =>
  core.receive({ version: V, kind: "effect", effect: { effect: "noEcho", on } });

test("while masked the history's recall and save entry points leave the typed text alone", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  const h = core.history;
  h.options = {
    ...h.options,
    confirmBeforeReplacingTyping: true,
    saveDeletedCommand: true,
    arrowRecallsPartial: true,
    altArrowRecallsPartial: true,
    escapeDeletesInput: true,
  };
  core.sendCommand("look");
  masked(core);
  h.typed();
  // the menu commands PreviousCommand and NextCommand, keys bound with Accelerator,
  // the arrows and alt-arrows all come here
  for (const o of [h.previous("s3cret"), h.next("s3cret")]) assert.deepEqual(o, { kind: "none" });
  for (const o of [h.altPrevious("s3cret"), h.altNext("s3cret")]) {
    assert.deepEqual(o, { kind: "none" });
  }
  assert.deepEqual(h.prompted("s3cret", "say hi"), { kind: "none" }, "nothing asks about it");
  assert.deepEqual(h.escape("s3cret"), { kind: "set", text: "", selectAll: false });
  assert.deepEqual(h.entries, ["look"], "not saved as deleted typing");
  assert.deepEqual(h.sent("s3cret"), { kind: "set", text: "", selectAll: false });
  assert.deepEqual(h.entries, ["look"]);
  // nor kept as the partial-recall text: after the mask goes, alt-up recalls as usual
  masked(core, false);
  assert.deepEqual(h.altPrevious(""), { kind: "set", text: "look", selectAll: false });
});

test("RepeatLastCommand does nothing while masked", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.sendCommand("look");
  masked(core);
  env.take();
  core.receive({
    version: V,
    kind: "effect",
    effect: { effect: "menuCommand", command: "RepeatLastCommand" },
  });
  assert.deepEqual(
    env.take().filter((m) => m.kind === "command"),
    [],
  );
  masked(core, false);
  core.receive({
    version: V,
    kind: "effect",
    effect: { effect: "menuCommand", command: "RepeatLastCommand" },
  });
  assert.equal(env.take().filter((m) => m.kind === "command").length, 1, "as usual unmasked");
});

test("a line typed into the masked line is marked secret; an unmasked one is not", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.sendCommand("look");
  masked(core);
  core.sendCommand("s3cret");
  core.sendKeypad("north");
  const sent = env.take().filter((m) => m.kind === "command");
  assert.deepEqual(
    sent.map((m) => (m.kind === "command" ? m.secret : null)),
    [undefined, true, true],
  );
});

test("forgetCommand: the newest unmarked line leaves the history and the input line", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.start(
    { crossOriginIsolated: false, privateFileSystem: true, workers: true },
    { stopSignal: null, answerWindow: null },
    {
      output: { width: 800, height: 600, columns: 80, rows: 30 },
      font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
      focused: true,
      colourScheme: "dark",
      devicePixelRatio: 1,
    },
    "http://127.0.0.1:8400/ui/",
  );
  env.runFrames();
  core.history.options = { ...core.history.options, autoRepeat: true };
  core.sendCommand("look");
  // the MUD turned echo off; the page has not heard yet
  const o = core.sendCommand("s3cret");
  assert.deepEqual(o, { kind: "set", text: "s3cret", selectAll: true }, "auto-repeat kept it");
  env.line = { text: "s3cret", start: 0, end: 6 };
  assert.deepEqual(core.history.entries, ["look", "s3cret"]);
  masked(core);
  env.take();
  core.receive({ version: V, kind: "effect", effect: { effect: "forgetCommand" } });
  assert.deepEqual(core.history.entries, ["look"]);
  assert.equal(env.line.text, "", "cleared from the input line");
  // the engine's copy of the history hears the change
  env.runFrames();
  const reports = env.take().filter((m) => m.kind === "commandLine");
  assert.equal(reports.length, 1);
  const r = reports[0]!;
  assert.ok(r.kind === "commandLine" && r.history !== undefined);
  assert.deepEqual(
    r.history.map((x) => decodeBytes(x, "utf-8")),
    ["look"],
  );
  // nothing recalls it
  masked(core, false);
  assert.deepEqual(core.history.previous(""), { kind: "set", text: "look", selectAll: false });
  // a second forget is for the line before (both were taken as secret);
  // with nothing unmarked left, a forget changes nothing
  core.receive({ version: V, kind: "effect", effect: { effect: "forgetCommand" } });
  assert.deepEqual(core.history.entries, []);
  core.sendCommand("s3cret");
  masked(core);
  core.sendCommand("other");
  core.receive({ version: V, kind: "effect", effect: { effect: "forgetCommand" } });
  core.receive({ version: V, kind: "effect", effect: { effect: "forgetCommand" } });
  assert.deepEqual(
    core.history.entries,
    [],
    "a marked line is never forgotten, nor in the history",
  );
});

test("a keypad line forgotten leaves the history's entries alone", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.sendCommand("look");
  core.sendKeypad("look");
  core.receive({ version: V, kind: "effect", effect: { effect: "forgetCommand" } });
  assert.deepEqual(core.history.entries, ["look"]);
});

test("with dots chosen, undo and redo: refused while masked and after a password was cleared", () => {
  const m = new InputMask(true, true);
  assert.equal(m.edit("historyUndo"), true, "as usual");
  m.set(true);
  assert.equal(m.edit("historyUndo"), false);
  assert.equal(m.edit("historyRedo"), false);
  assert.equal(m.edit("insertText"), true);
  assert.equal(m.edit("historyUndo"), false, "still masked");
  assert.equal(m.canMenu, false, "no context menu while masked");
  m.set(false);
  assert.equal(m.canMenu, true);
  assert.equal(m.edit("historyRedo"), false, "the mask went: the line was cleared");
  assert.equal(m.edit("insertText"), true);
  assert.equal(m.edit("historyUndo"), true, "a real edit since");
  m.cleared();
  assert.equal(m.edit("historyUndo"), false, "a forgotten line cleared");
});

test("by default (as MUSHclient) the typing shows while echo is off; the secrecy rules stay", () => {
  const m = new InputMask(true);
  assert.equal(m.hideTyping, false);
  assert.deepEqual(
    m.set(true),
    { masked: false, echoOff: true, clear: true },
    "cleared, not dotted",
  );
  assert.equal(m.masked, false);
  assert.equal(m.echoOff, true);
  // what is shown may be copied and has its menu, as any line
  assert.equal(m.canCopy, true);
  assert.equal(m.canMenu, true);
  assert.equal(m.discs(4), "");
  // the history is a store: its keys recall nothing, Escape clears without saving
  assert.equal(m.key("ArrowUp"), "block");
  assert.equal(m.key("Escape"), "clear");
  // undo while typing is the browser's own; after a send cleared the line, refused until an edit
  assert.equal(m.edit("historyUndo"), false, "the line was just cleared as echo went off");
  assert.equal(m.edit("insertText"), true);
  assert.equal(m.edit("historyUndo"), true, "ordinary while typing");
  m.cleared();
  assert.equal(m.edit("historyRedo"), false, "a sent password is not brought back");
  assert.equal(m.edit("insertText"), true);
  // turning the setting on while echo is off: dots, and the line cleared
  assert.deepEqual(m.setHideTyping(true), { masked: true, echoOff: true, clear: true });
  assert.equal(m.canCopy, false);
  assert.deepEqual(m.setHideTyping(false), { masked: false, echoOff: true, clear: true });
  m.set(false);
  // with echo as usual the setting changes nothing on the line
  assert.deepEqual(m.setHideTyping(true), { masked: false, echoOff: false, clear: false });
  assert.equal(m.key("ArrowUp"), null);
});

test("the engine is told the line while echo is off only when the player sees it", () => {
  for (const hide of [false, true]) {
    const env = new FakeEnv();
    const core = new PageCore(env);
    core.hideTyping = hide;
    core.start(
      { crossOriginIsolated: false, privateFileSystem: true, workers: true },
      { stopSignal: null, answerWindow: null },
      {
        output: { width: 800, height: 600, columns: 80, rows: 30 },
        font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
        focused: true,
        colourScheme: "dark",
        devicePixelRatio: 1,
      },
      "http://127.0.0.1:8400/ui/",
    );
    env.runFrames();
    masked(core);
    env.line = { text: "s3cret", start: 6, end: 6 };
    core.commandLineChanged();
    env.runFrames();
    const r = env
      .take()
      .filter((m) => m.kind === "commandLine")
      .at(-1);
    assert.ok(r?.kind === "commandLine");
    if (hide) {
      assert.equal(decodeBytes(r.text, "utf-8"), "", "dots: an empty line");
      assert.equal(r.shown, undefined);
    } else {
      assert.equal(decodeBytes(r.text, "utf-8"), "s3cret", "shown: read as any line");
      assert.equal(r.shown, true);
    }
    // either way, what is sent then is a secret line and stays out of the history
    core.sendCommand("s3cret");
    const sent = env.take().filter((m) => m.kind === "command");
    assert.ok(sent[0]?.kind === "command" && sent[0].secret === true);
    assert.deepEqual(core.history.entries, []);
  }
});

test("macros while echo is off: none with dots; with the typing shown only an insert", () => {
  const macros = [
    { name: "F2", type: 0, send: "look" },
    { name: "F3", type: 1, send: "score" },
    { name: "F4", type: 2, send: "!" },
  ];
  const h = new CommandHistory();
  h.masked = true;
  const state = {
    masked: false,
    echoOff: true,
    current: "s3cret",
    noHistory: false,
    worldName: "W",
  };
  assert.deepEqual(macroStep(macros, "F2", state, h), { kind: "none" }, "replacing could save it");
  assert.deepEqual(macroStep(macros, "F3", state, h), { kind: "none" }, "nothing sent beside it");
  assert.deepEqual(macroStep(macros, "F4", state, h), { kind: "insert", text: "!" });
  assert.deepEqual(macroStep(macros, "F4", { ...state, masked: true }, h), { kind: "none" });
});
