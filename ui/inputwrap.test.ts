// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageToEngine } from "../protocol/messages.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { caretLine, fontMeasure, wrapStarts } from "./inputwrap.ts";
import { asciiBytes } from "./text.ts";

/** A fixed-pitch font of 8 pixels a character. */
const mono = (s: string): number => s.length * 8;

test("short and empty lines do not wrap", () => {
  assert.deepEqual(wrapStarts("", 80, mono), [0]);
  assert.deepEqual(wrapStarts("look", 80, mono), [0]);
  // exactly the width fits
  assert.deepEqual(wrapStarts("0123456789", 80, mono), [0]);
  // no width: nothing wraps
  assert.deepEqual(wrapStarts("a long line of words", 0, mono), [0]);
});

test("a long line breaks after the last space that fits; spaces hang at the edge", () => {
  // ten characters a line
  assert.deepEqual(wrapStarts("say hello there friend", 80, mono), [0, 10, 16]);
  assert.deepEqual(wrapStarts("abcd efghi jklmn", 80, mono), [0, 11]);
  assert.deepEqual(wrapStarts("abcdefghi           x", 80, mono), [0, 20]);
});

test("a word wider than the line breaks between characters", () => {
  assert.deepEqual(wrapStarts("abcdefghijklmnopqrstuvwxy", 80, mono), [0, 10, 20]);
  assert.deepEqual(wrapStarts("go abcdefghijklmnop", 80, mono), [0, 3, 13]);
  // a width narrower than one character still takes a character a line
  assert.deepEqual(wrapStarts("abc", 4, mono), [0, 1, 2]);
});

test("the width in force: a new width wraps afresh", () => {
  const text = "say hello there friend";
  assert.deepEqual(wrapStarts(text, 80, mono), [0, 10, 16]);
  assert.deepEqual(wrapStarts(text, 120, mono), [0, 16]);
  assert.deepEqual(wrapStarts(text, 400, mono), [0]);
});

test("the caret's line: a caret at a break is at the start of the next line", () => {
  const starts = [0, 10, 16];
  assert.equal(caretLine(starts, 0), 0);
  assert.equal(caretLine(starts, 9), 0);
  assert.equal(caretLine(starts, 10), 1);
  assert.equal(caretLine(starts, 22), 2);
});

test("a fixed-pitch font is measured by one character; another piece by piece", () => {
  const fixed = fontMeasure((s) => s.length * 7.25);
  assert.equal(fixed("abc"), 21.75);
  const calls: string[] = [];
  const proportional = fontMeasure((s) => {
    calls.push(s);
    return [...s].reduce((w, ch) => w + (ch === "i" ? 3 : 9), 0);
  });
  assert.equal(proportional("iW"), 12);
  assert.ok(calls.includes("iW"));
});

test("the engine hears where the line wraps, in bytes, and nothing of a dotted line", () => {
  const env = new FakeEnv();
  let width = 80;
  const controls = env.controls as {
    commandWidth?: (w: number) => void;
    commandWrap?: () => readonly number[];
  };
  controls.commandWidth = (w) => void (width = w > 0 ? w : 80);
  controls.commandWrap = () => wrapStarts(env.line.text, width, mono);
  const core = new PageCore(env);
  // The player's setting: dots while echo is off.
  core.hideTyping = true;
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
  env.take();
  const reports = () =>
    env
      .take()
      .filter((m): m is Extract<PageToEngine, { kind: "commandLine" }> => m.kind === "commandLine")
      .map((m) => m.wrap);
  env.line = { text: "say hello there friend", start: 12, end: 12 };
  core.commandLineChanged();
  env.runFrames();
  assert.deepEqual(reports(), [{ starts: [0, 10, 16], caret: 12, caretLine: 1 }]);
  // a script sets the width: the line wraps afresh and is reported again
  core.receive({
    version: PROTOCOL_VERSION,
    kind: "effect",
    effect: { effect: "commandWindow", action: { op: "width", width: 120 } },
  });
  env.runFrames();
  assert.deepEqual(reports(), [{ starts: [0, 16], caret: 12, caretLine: 0 }]);
  // echo off: the line is reported empty, and so is its wrap
  core.receive({
    version: PROTOCOL_VERSION,
    kind: "effect",
    effect: { effect: "noEcho", on: true },
  });
  env.line = { text: "hunter2 hunter2 hunter2", start: 23, end: 23 };
  core.commandLineChanged();
  env.runFrames();
  const masked = env.take().filter((m) => m.kind === "commandLine");
  for (const m of masked) {
    assert.ok(m.kind === "commandLine");
    assert.deepEqual(m.text, asciiBytes(""));
    assert.deepEqual(m.wrap, { starts: [0], caret: 0, caretLine: 0 });
  }
});
