// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Answering and stopping a waiting script through the answer window, in the
// cases where the window is not as the page expects: a stop pressed twice
// before the worker's `resumed` arrives, and an answer or a stop given while
// the window still holds a stale piece left for another ask. The worker's side
// is the real `takePiece`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAnswer, takePiece } from "../protocol/answer.ts";
import type { AskMessage } from "../protocol/ask.ts";
import { ANSWER_STATUS, ANSWER_WINDOW } from "../protocol/ask.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageState } from "../protocol/startup.ts";
import { STOP_SIGNAL } from "../protocol/stop.ts";
import { PageCore } from "./core.ts";
import { textAnswer } from "./dialogs.ts";
import { FakeEnv } from "./fakes.test.ts";
import { asciiBytes } from "./text.ts";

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
  const stop = new SharedArrayBuffer(STOP_SIGNAL.BYTES);
  const window = new SharedArrayBuffer(ANSWER_WINDOW.BYTES);
  core.start(
    { crossOriginIsolated: true, privateFileSystem: true, workers: true },
    { stopSignal: stop, answerWindow: window },
    PAGE,
    "http://127.0.0.1:8400/ui/",
  );
  env.take();
  return { env, core, stop: new Int32Array(stop), window };
}

function msgbox(id: number): AskMessage {
  return {
    version: V,
    kind: "ask",
    id,
    from: { plugin: null },
    request: {
      type: "msgbox",
      message: b("Really?"),
      title: b("t"),
      buttons: "yesno",
      icon: "question",
      defaultButton: 1,
      utf8: false,
    },
  };
}

function editbox(id: number): AskMessage {
  return {
    ...msgbox(id),
    request: {
      type: "editbox",
      message: b("m"),
      title: b("t"),
      default: b(""),
      font: b(""),
      fontSize: 9,
      extra: {
        boxWidth: 0,
        boxHeight: 0,
        promptWidth: 0,
        promptHeight: 0,
        replyWidth: 0,
        replyHeight: 0,
        maxLength: 0,
        readOnly: false,
        okLabel: b(""),
        cancelLabel: b(""),
        okWidth: 0,
        cancelWidth: 0,
        noDefault: false,
      },
      validate: false,
    },
  };
}

/** The engine posts an ask and sleeps in it. */
function asks(core: PageCore, ask: AskMessage): void {
  core.receive(ask);
  core.receive({ version: V, kind: "paused", ask: ask.id });
}

/** A stale "stopped" piece for another ask, still in the window, as the worker would find it. */
function leaveStalePiece(window: SharedArrayBuffer, ask: number): void {
  const h = new Int32Array(window, 0, ANSWER_WINDOW.HEADER_BYTES / 4);
  const W = ANSWER_WINDOW;
  Atomics.store(h, W.ASK, ask);
  Atomics.store(h, W.STATUS, ANSWER_STATUS.stopped);
  Atomics.store(h, W.TOTAL, 0);
  Atomics.store(h, W.OFFSET, 0);
  Atomics.store(h, W.LENGTH, 0);
  Atomics.store(h, W.SIGNAL, W.SIGNAL_READY);
}

/** Which ask the window holds a piece for, without taking it; null when empty. */
function peek(window: SharedArrayBuffer): number | null {
  const h = new Int32Array(window, 0, ANSWER_WINDOW.HEADER_BYTES / 4);
  return Atomics.load(h, ANSWER_WINDOW.SIGNAL) === ANSWER_WINDOW.SIGNAL_READY
    ? Atomics.load(h, ANSWER_WINDOW.ASK)
    : null;
}

test("a second stop for the same ask, before the worker's resumed is handled, writes nothing", () => {
  const { core, stop, window } = started();
  asks(core, msgbox(5));
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 3);
  core.stop(false);
  const first = takePiece(window);
  assert.deepEqual(first && [first.ask, first.status], [5, "stopped"]);
  // The worker took it and posted resumed 5; the page has not handled that yet.
  core.stop(false);
  assert.equal(takePiece(window), null, "no second 'stopped' piece for ask 5");
  core.receive({ version: V, kind: "resumed", ask: 5, status: "stopped" });
  assert.equal(core.view.paused, null);
});

test("a second stop after a 'stopped' written on an acknowledgement writes nothing either", () => {
  const { core, stop, window } = started();
  asks(core, editbox(5));
  core.answerDialog(textAnswer("y".repeat(100_000), "utf-8"));
  const first = takePiece(window);
  assert.equal(first?.status, "answered");
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 4);
  core.stop(false);
  core.receive({ version: V, kind: "askAck", ask: 5, received: first?.bytes.length ?? 0 });
  const second = takePiece(window);
  assert.deepEqual(second && [second.ask, second.status], [5, "stopped"]);
  core.stop(false);
  assert.equal(takePiece(window), null, "no second 'stopped' piece for ask 5");
});

test("an answer given while a stale piece sits in the window is written once the window empties", () => {
  const { env, core, window } = started();
  asks(core, msgbox(6));
  leaveStalePiece(window, 5);
  core.answerDialog({ status: "answered", value: b("yes") });
  assert.equal(core.view.dialog, null, "the dialog shows as answered");
  assert.equal(peek(window), 5, "the stale piece is not written over");
  // The worker has not woken yet: the retry finds the window still full.
  env.runTimers();
  assert.equal(peek(window), 5);
  // The worker wakes, throws the stale piece away and sleeps again.
  const stale = takePiece(window);
  assert.deepEqual(stale && [stale.ask, stale.status], [5, "stopped"]);
  env.runTimers();
  const piece = takePiece(window);
  assert.deepEqual(piece && [piece.ask, piece.status], [6, "answered"]);
  assert.deepEqual(piece?.bytes, encodeAnswer(b("yes")));
  env.runTimers();
  assert.equal(env.timers.length, 0, "no retries once written");
  assert.equal(takePiece(window), null, "written once");
  assert.ok(
    !core.view.log.some((l) => l.level === "error"),
    `nothing logged as an error: ${JSON.stringify(core.view.log)}`,
  );
});

test("a stop given while a stale piece sits in the window is written once the window empties", () => {
  const { env, core, stop, window } = started();
  asks(core, msgbox(6));
  leaveStalePiece(window, 5);
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 7);
  core.stop(true);
  assert.equal(Atomics.load(stop, STOP_SIGNAL.REQUEST), 7);
  assert.equal(core.view.dialog, null);
  assert.equal(peek(window), 5, "the stale piece is not written over");
  takePiece(window);
  env.runTimers();
  const piece = takePiece(window);
  assert.deepEqual(piece && [piece.ask, piece.status, piece.total], [6, "stopped", 0]);
  assert.equal(env.timers.length, 0);
});

test("a stop while an answer is still waiting for the window replaces the answer", () => {
  const { env, core, stop, window } = started();
  asks(core, msgbox(6));
  leaveStalePiece(window, 5);
  core.answerDialog({ status: "answered", value: b("yes") });
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 7);
  core.stop(false);
  takePiece(window);
  env.runTimers();
  const piece = takePiece(window);
  assert.deepEqual(piece && [piece.ask, piece.status], [6, "stopped"]);
  env.runTimers();
  assert.equal(takePiece(window), null, "the answer is not written after the stop");
});

test("an answer waiting for the window is dropped when the worker resumes from that ask", () => {
  const { env, core, window } = started();
  asks(core, msgbox(6));
  leaveStalePiece(window, 5);
  core.answerDialog({ status: "answered", value: b("yes") });
  core.receive({ version: V, kind: "resumed", ask: 6, status: "stopped" });
  takePiece(window);
  env.runTimers();
  assert.equal(takePiece(window), null);
  assert.equal(env.timers.length, 0, "the retries stop");
});

test("an answer waiting for the window is dropped when the engine goes away", () => {
  const { env, core, window } = started();
  asks(core, msgbox(6));
  leaveStalePiece(window, 5);
  core.answerDialog({ status: "answered", value: b("yes") });
  core.workerFailed("it stopped without saying why");
  takePiece(window);
  env.runTimers();
  assert.equal(takePiece(window), null);
  assert.equal(env.timers.length, 0, "the retries stop");
});
