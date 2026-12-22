// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What scripts change on the page, through the page's logic with a fake
// browser: the cursor, addresses to open, output images, the input line and
// its history reported back, the output's selection both ways, menu
// commands; and the rules beneath them (positions, image placement, sound
// levels, the page state's new facts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageToEngine } from "../protocol/messages.ts";
import type { PageState } from "../protocol/startup.ts";
import { PageCore } from "./core.ts";
import { channelGains } from "./dom-sound.ts";
import { FakeEnv } from "./fakes.test.ts";
import { imageRects } from "./images.ts";
import {
  bytesToChars,
  charAtByte,
  charsToBytes,
  editSelection,
  openable,
  pasted,
} from "./scripted.ts";
import { pageStateFrom, samePageState } from "./startup.ts";
import { asciiBytes, encodeText } from "./text.ts";

const V = PROTOCOL_VERSION;
const b = asciiBytes;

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

const effect = (core: PageCore, e: unknown): void =>
  core.receive({ version: V, kind: "effect", effect: e });

const sent = (env: FakeEnv, kind: string): PageToEngine[] =>
  env.take().filter((m) => m.kind === kind);

test("SetCursor's number becomes a CSS cursor; OpenBrowser opens, or offers a link", () => {
  const { env, core } = started();
  effect(core, { effect: "cursor", cursor: 10 });
  effect(core, { effect: "cursor", cursor: -1 });
  effect(core, { effect: "openUrl", url: b("https://example.org/") });
  env.mayOpen = false;
  effect(core, { effect: "openUrl", url: b("mailto:someone@example.org") });
  effect(core, { effect: "openUrl", url: b("javascript:alert(1)") });
  assert.deepEqual(env.controlled, [
    "cursor move",
    "cursor none",
    "open https://example.org/ opened",
    "open mailto:someone@example.org refused",
  ]);
  assert.deepEqual(core.view.links, ["mailto:someone@example.org"]);
  assert.ok(env.parts.includes("links"));
  assert.ok(core.view.log.some((l) => l.text.includes("not http, https or mailto")));
  core.dismissLink("mailto:someone@example.org");
  assert.deepEqual(core.view.links, []);
});

test("output images go to the edge, and go with the world when it closes", () => {
  const { env, core } = started();
  effect(core, {
    effect: "outputImage",
    layer: "background",
    mode: 12,
    image: { data: new Uint8Array(30), format: "bmp" },
  });
  core.receive({
    version: V,
    kind: "status",
    world: { state: "open", file: b("w.mcl"), name: b("W"), encoding: "windows-1252" },
    connection: { state: "disconnected" },
    lines: 0,
  });
  core.receive({
    version: V,
    kind: "status",
    world: { state: "none" },
    connection: { state: "disconnected" },
    lines: 0,
  });
  assert.deepEqual(env.controlled, [
    "image background 12 bmp 30",
    "image background 0 none",
    "image foreground 0 none",
    "cursor ",
    'window {"op":"outputBackground","colour":null}',
  ]);
});

test("the input line: scripts change it, and the engine hears the line and the history", () => {
  const { env, core } = started();
  env.line = { text: "kill orc", start: 5, end: 8 };
  effect(core, { effect: "commandWindow", action: { op: "replaceSelection", text: b("goblin") } });
  assert.deepEqual(env.line, { text: "kill goblin", start: 11, end: 11 });
  effect(core, { effect: "commandWindow", action: { op: "select", start: 0, end: -1 } });
  assert.deepEqual(env.line, { text: "kill goblin", start: 0, end: 11 });
  effect(core, { effect: "commandWindow", action: { op: "push", text: b("kill goblin") } });
  assert.deepEqual(env.line, { text: "", start: 0, end: 0 });
  assert.deepEqual(core.history.entries, ["kill goblin"]);
  effect(core, { effect: "commandWindow", action: { op: "set", text: b("say hi") } });
  assert.deepEqual(env.line, { text: "say hi", start: 6, end: 6 });
  env.runFrames();
  // one report for the frame, with the history (it changed)
  assert.deepEqual(sent(env, "commandLine"), [
    {
      version: V,
      kind: "commandLine",
      text: b("say hi"),
      selectionStart: 6,
      selectionEnd: 6,
      history: [b("kill goblin")],
    },
  ]);
  // the same line again: nothing; a move of the caret: the line without the history
  core.commandLineChanged();
  env.runFrames();
  assert.deepEqual(sent(env, "commandLine"), []);
  env.line = { text: "say hi", start: 0, end: 3 };
  core.commandLineChanged();
  env.runFrames();
  assert.deepEqual(sent(env, "commandLine"), [
    {
      version: V,
      kind: "commandLine",
      text: b("say hi"),
      selectionStart: 0,
      selectionEnd: 3,
    },
  ]);
  effect(core, { effect: "commandWindow", action: { op: "clearHistory" } });
  env.runFrames();
  const [cleared] = sent(env, "commandLine");
  assert.ok(cleared?.kind === "commandLine");
  assert.deepEqual(cleared.history, []);
});

/** A started page showing a UTF-8 world. */
function startedUtf8() {
  const { env, core } = started();
  core.receive({
    version: V,
    kind: "status",
    world: { state: "open", file: b("w.mcl"), name: b("W"), encoding: "utf-8" },
    connection: { state: "disconnected" },
    lines: 0,
  });
  env.take();
  return { env, core };
}

test("the input line in a UTF-8 world: the engine hears bytes, and a script's bytes select characters", () => {
  const { env, core } = startedUtf8();
  // "héllo wörld" has 11 characters in 13 bytes. é is bytes 1 and 2, ö bytes 8 and 9.
  const text = "h\u00e9llo w\u00f6rld";
  env.line = { text, start: 2, end: 9, backward: true, focused: true };
  core.commandLineChanged();
  env.runFrames();
  const [report] = sent(env, "commandLine");
  assert.ok(report?.kind === "commandLine");
  assert.deepEqual(
    [report.selectionStart, report.selectionEnd, report.backward, report.focused],
    [3, 11, true, true],
  );
  // inside a character is its start, and First after Last puts the caret at Last
  effect(core, { effect: "commandWindow", action: { op: "select", start: 9, end: 2 } });
  effect(core, { effect: "commandWindow", action: { op: "select", start: 2, end: 9 } });
  // a start of -1 leaves the caret, which is the active end
  effect(core, { effect: "commandWindow", action: { op: "select", start: 9, end: 2 } });
  effect(core, { effect: "commandWindow", action: { op: "select", start: -1, end: 0 } });
  effect(core, { effect: "commandWindow", action: { op: "select", start: 0, end: -1 } });
  assert.deepEqual(env.controlled, [
    `line ${JSON.stringify(text)} 1 7 backward`,
    `line ${JSON.stringify(text)} 1 7`,
    `line ${JSON.stringify(text)} 1 7 backward`,
    `line ${JSON.stringify(text)} 1 1`,
    `line ${JSON.stringify(text)} 0 11`,
  ]);
});

test("a report after a key press is marked keyed, whatever else happened in the frame", () => {
  const { env, core } = started();
  const report = () => {
    env.runFrames();
    return sent(env, "commandLine").map((m) =>
      m.kind === "commandLine" ? [m.selectionStart, m.keyed === true, m.focused === true] : [],
    );
  };
  env.line = { text: "look", start: 4, end: 4, focused: true };
  core.commandLineChanged();
  assert.deepEqual(report(), [[4, false, true]]);
  // a click and a key in one frame
  env.line = { text: "look", start: 1, end: 1, focused: true };
  core.commandLineChanged();
  core.commandLineChanged(true);
  core.commandLineChanged();
  assert.deepEqual(report(), [[1, true, true]]);
  // the next frame's click alone is not keyed
  env.line = { text: "look", start: 2, end: 2, focused: true };
  core.commandLineChanged();
  assert.deepEqual(report(), [[2, false, true]]);
  // a key that changed nothing sends nothing, and its mark does not carry over
  core.commandLineChanged(true);
  assert.deepEqual(report(), []);
  env.line = { text: "look", start: 3, end: 3, focused: true };
  core.commandLineChanged();
  assert.deepEqual(report(), [[3, false, true]]);
  // a change of focus alone is reported
  env.line = { text: "look", start: 3, end: 3 };
  core.commandLineChanged();
  assert.deepEqual(report(), [[3, false, false]]);
});

test("menu commands: the history's own done here, the rest handed to the edge", () => {
  const { env, core } = started();
  core.sendCommand("look");
  env.take();
  effect(core, { effect: "menuCommand", command: "RepeatLastCommand" });
  const [again] = sent(env, "command");
  assert.ok(again?.kind === "command");
  assert.deepEqual(again.text, b("look"));
  effect(core, { effect: "menuCommand", command: "Pageup" });
  effect(core, { effect: "menuCommand", command: "ClearCommandHistory" });
  assert.deepEqual(core.history.entries, []);
  assert.deepEqual(env.controlled, ["menu Pageup"]);
});

test("the output's selection: bytes to characters for the edge, characters to bytes for the engine", () => {
  const { env, core } = started();
  core.receive({
    version: V,
    kind: "status",
    world: { state: "open", file: b("w.mcl"), name: b("W"), encoding: "utf-8" },
    connection: { state: "disconnected" },
    lines: 0,
  });
  const text = encodeText("héllo wörld", "utf-8");
  core.receive({
    version: V,
    kind: "lines",
    changes: [
      {
        op: "finish",
        line: {
          id: 4,
          kind: "mud",
          text,
          runs: [{ length: text.length, fore: 0xc0c0c0, back: 0, flags: 0, link: null }],
          ended: true,
          time: 0,
        },
      },
    ],
  });
  // bytes 3 to 8 ("llo w") are characters 2 to 7
  effect(core, {
    effect: "outputView",
    action: { op: "select", start: { line: 4, offset: 3 }, end: { line: 4, offset: 8 } },
  });
  effect(core, { effect: "outputView", action: { op: "scroll", position: -1, visible: false } });
  effect(core, { effect: "outputView", action: { op: "pause", paused: true } });
  assert.deepEqual(env.controlled, ["select 4:2 4:7", "scroll -1 false", "pause true"]);
  env.take();
  core.selectionChanged({ start: { line: 4, offset: 2 }, end: { line: 4, offset: 7 } });
  core.selectionChanged({ start: { line: 4, offset: 2 }, end: { line: 4, offset: 7 } });
  core.selectionChanged(null);
  assert.deepEqual(env.take(), [
    {
      version: V,
      kind: "selection",
      selection: { start: { line: 4, offset: 3 }, end: { line: 4, offset: 8 } },
    },
    { version: V, kind: "selection", selection: null },
  ]);
});

test("positions, pasting, SetSel and which addresses open", () => {
  assert.equal(charsToBytes("héllo", 2, "utf-8"), 3);
  assert.equal(charsToBytes("héllo", 2, "windows-1252"), 2);
  assert.equal(bytesToChars(encodeText("héllo", "utf-8"), 3, "utf-8"), 2);
  assert.deepEqual(pasted("kill orc", 5, 8, "goblin"), { text: "kill goblin", caret: 11 });
  assert.deepEqual(pasted("ab", 1, 1, "X"), { text: "aXb", caret: 2 });
  assert.deepEqual(editSelection(-1, 0, 4, 2), { start: 2, end: 2, backward: false });
  assert.deepEqual(editSelection(3, 1, 4, 0), { start: 1, end: 3, backward: true });
  assert.deepEqual(editSelection(1, -1, 4, 0), { start: 1, end: 4, backward: false });
  // a byte inside a character is that character, one past the end is the end
  assert.equal(charAtByte("h\u00e9llo", 2, "utf-8"), 1);
  assert.equal(charAtByte("h\u00e9llo", 3, "utf-8"), 2);
  assert.equal(charAtByte("a\u{1f600}b", 3, "utf-8"), 1);
  assert.equal(charAtByte("a\u{1f600}b", 5, "utf-8"), 3);
  assert.equal(charAtByte("h\u00e9llo", 2, "windows-1252"), 2);
  assert.equal(charAtByte("look", 9, "utf-8"), 4);
  assert.ok(openable("HTTP://x") && openable("https://x") && openable("MailTo:a@b"));
  assert.ok(!openable("ftp://x") && !openable("javascript:x") && !openable(" http://x"));
});

test("each image mode's rectangles, as MUSHclient's view places them", () => {
  const view = { width: 100, height: 50 };
  const frame = { width: 100, height: 80 };
  const one = (mode: number) => imageRects(mode, 20, 10, view, frame);
  assert.deepEqual(one(0), [{ x: 0, y: 0, width: 100, height: 50 }]);
  assert.deepEqual(one(1), [{ x: 0, y: 0, width: 100, height: 50 }]);
  assert.deepEqual(one(2), [{ x: 0, y: 0, width: 100, height: 80 }]);
  assert.deepEqual(one(3), [{ x: 0, y: 0, width: 160, height: 80 }]);
  const at = (mode: number) => one(mode).map((r) => [r.x, r.y]);
  assert.deepEqual([4, 5, 6, 7, 8, 9, 10, 11, 12].map(at), [
    [[0, 0]],
    [[40, 0]],
    [[80, 0]],
    [[80, 20]],
    [[80, 40]],
    [[40, 40]],
    [[0, 40]],
    [[0, 20]],
    [[40, 20]],
  ]);
  // tiled: (100 / 20 + 1) across, (50 / 10 + 1) down
  assert.equal(one(13).length, 6 * 6);
  assert.deepEqual(one(14), []);
});

test("sound levels are DirectSound's decibels, each side for the pan", () => {
  assert.deepEqual(channelGains(0, 0), { left: 1, right: 1 });
  const half = channelGains(-6, 0);
  assert.ok(Math.abs(half.left - 0.501) < 0.001 && half.left === half.right);
  const right = channelGains(0, 100);
  assert.ok(right.left < 1e-4 && right.right === 1);
  const left = channelGains(0, -20);
  assert.ok(left.left === 1 && Math.abs(left.right - 0.1) < 1e-9);
});

test("the page state carries the screen, the world window, the input font and the scroll", () => {
  const measured = {
    width: 800.4,
    height: 600,
    fontFamily: "monospace",
    fontSize: 14,
    charWidth: 8,
    lineHeight: 17,
    focused: true,
    dark: false,
    devicePixelRatio: 2,
    screen: { width: 1512, height: 982 },
    frame: { width: 800.4, height: 631.6 },
    inputFont: { charWidth: 7.5, lineHeight: 16 },
    scroll: { top: 340.6, frozen: true },
  };
  const page = pageStateFrom(measured);
  assert.deepEqual(page.screen, { width: 1512, height: 982 });
  assert.deepEqual(page.frame, { width: 800, height: 632 });
  assert.deepEqual(page.inputFont, { charWidth: 7.5, lineHeight: 16 });
  assert.deepEqual(page.scroll, { top: 341, frozen: true });
  assert.ok(samePageState(page, pageStateFrom(measured)));
  assert.ok(!samePageState(page, pageStateFrom({ ...measured, scroll: { top: 0, frozen: true } })));
  assert.ok(!samePageState(page, PAGE));
  // whether the view shows the end travels too, and a change of it alone is reported
  const atEnd = pageStateFrom({ ...measured, scroll: { top: 340.6, frozen: false, atEnd: true } });
  assert.deepEqual(atEnd.scroll, { top: 341, frozen: false, atEnd: true });
  const notAtEnd = pageStateFrom({
    ...measured,
    scroll: { top: 340.6, frozen: false, atEnd: false },
  });
  assert.ok(!samePageState(atEnd, notAtEnd));
});

test("while the MUD has echo off and the player hides typing, the engine hears an empty line", () => {
  const { env, core } = started();
  // The player's setting: dots while echo is off (by default the line is shown, as in MUSHclient).
  core.hideTyping = true;
  effect(core, { effect: "noEcho", on: true });
  env.take();
  env.line = { text: "s3cret", start: 6, end: 6, focused: true };
  core.commandLineChanged();
  env.runFrames();
  // Nothing is told of a key that moves the caret backwards over a selection.
  env.line = { text: "s3cret", start: 2, end: 5, backward: true, focused: true };
  core.commandLineChanged(true);
  env.runFrames();
  const reports = sent(env, "commandLine");
  assert.equal(reports.length, 1);
  assert.deepEqual(
    reports.map((m) =>
      m.kind === "commandLine"
        ? [m.text, m.selectionStart, m.selectionEnd, m.backward, m.keyed, m.focused]
        : [],
    ),
    [[b(""), 0, 0, undefined, undefined, true]],
  );
  effect(core, { effect: "noEcho", on: false });
  env.line = { text: "look", start: 4, end: 4 };
  core.commandLineChanged();
  env.runFrames();
  assert.deepEqual(
    sent(env, "commandLine").map((m) => (m.kind === "commandLine" ? m.text : null)),
    [b("look")],
  );
});
