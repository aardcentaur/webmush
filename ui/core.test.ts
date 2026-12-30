// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's logic on its own: the stop sequence in each of its cases, the
// page state, links, effects, sound, surfaces through the page, the handler
// table, and messages it cannot handle.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { encodeAnswer, takePiece } from "../protocol/answer.ts";
import type { AskMessage } from "../protocol/ask.ts";
import { ANSWER_WINDOW } from "../protocol/ask.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageHandlers } from "../protocol/handlers.ts";
import { THREAD_BLOCK } from "../protocol/thread.ts";
import type { PageState } from "../protocol/startup.ts";
import { STOP_DETAIL, STOP_SIGNAL } from "../protocol/stop.ts";
import { PAGE_HANDLERS, PageCore } from "./core.ts";
import { textAnswer } from "./dialogs.ts";
import { FakeEnv } from "./fakes.test.ts";
import { forcePlatform, pagePlatform } from "./platform.ts";
import { asciiBytes } from "./text.ts";
import { VERSION_MISMATCH } from "./words.ts";

const V = PROTOCOL_VERSION;
const b = asciiBytes;

const PAGE: PageState = {
  output: { width: 800, height: 600, columns: 100, rows: 35 },
  font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 1,
};

function started(isolated = true) {
  const env = new FakeEnv();
  const core = new PageCore(env);
  const stop = isolated ? new SharedArrayBuffer(STOP_SIGNAL.BYTES) : null;
  const window = isolated ? new SharedArrayBuffer(ANSWER_WINDOW.BYTES) : null;
  core.start(
    { crossOriginIsolated: isolated, privateFileSystem: true, workers: true },
    { stopSignal: stop, answerWindow: window },
    PAGE,
    "http://127.0.0.1:8400/ui/",
  );
  env.take();
  return { env, core, stop: stop === null ? null : new Int32Array(stop), window };
}

const msgbox: AskMessage = {
  version: V,
  kind: "ask",
  id: 5,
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

test("stop with nothing waiting: the signal names the running script and carries the detail", () => {
  const { env, core, stop } = started();
  assert.ok(stop !== null);
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 12);
  core.stop(false);
  assert.equal(Atomics.load(stop, STOP_SIGNAL.REQUEST), 12);
  assert.equal(Atomics.load(stop, STOP_SIGNAL.DETAIL), STOP_DETAIL.STOP);
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 13);
  core.stop(true);
  assert.equal(Atomics.load(stop, STOP_SIGNAL.REQUEST), 13);
  assert.equal(Atomics.load(stop, STOP_SIGNAL.DETAIL), STOP_DETAIL.AND_DISABLE);
  // no message: a busy worker could not read it before the run ended
  assert.deepEqual(env.take(), []);
});

test("stop while a script waits in a dialog: the signal with its detail, then the dialog ends 'stopped'", () => {
  const { env, core, stop, window } = started();
  assert.ok(stop !== null && window !== null);
  core.receive(msgbox);
  core.receive({ version: V, kind: "paused", ask: 5 });
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 3);
  core.stop(true);
  assert.equal(Atomics.load(stop, STOP_SIGNAL.REQUEST), 3);
  assert.equal(Atomics.load(stop, STOP_SIGNAL.DETAIL), STOP_DETAIL.AND_DISABLE);
  assert.deepEqual(env.take(), []);
  const piece = takePiece(window);
  assert.deepEqual(piece && [piece.ask, piece.status, piece.total], [5, "stopped", 0]);
  assert.equal(core.view.dialog, null);
  assert.equal(core.view.paused, 5, "paused until the worker says it resumed");
  core.receive({ version: V, kind: "resumed", ask: 5, status: "stopped" });
  assert.equal(core.view.paused, null);
});

test("stop while a large answer is half sent: 'stopped' is written after the next acknowledgement", () => {
  const { core, stop, window } = started();
  assert.ok(stop !== null && window !== null);
  core.receive({ ...msgbox, request: { ...editbox() } });
  core.answerDialog(textAnswer("y".repeat(100_000), "utf-8"));
  const first = takePiece(window);
  assert.equal(first?.status, "answered");
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 4);
  core.stop(false);
  assert.equal(takePiece(window), null, "nothing written over an unacknowledged piece");
  core.receive({ version: V, kind: "askAck", ask: 5, received: first?.bytes.length ?? 0 });
  const second = takePiece(window);
  assert.deepEqual(second && [second.status, second.total], ["stopped", 0]);
});

test("stop after the whole answer was written leaves the window alone", () => {
  const { core, stop, window } = started();
  assert.ok(stop !== null && window !== null);
  core.receive(msgbox);
  core.answerDialog({ status: "answered", value: b("yes") });
  const piece = takePiece(window);
  assert.deepEqual(piece?.bytes, encodeAnswer(b("yes")));
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 9);
  core.stop(false);
  assert.equal(takePiece(window), null);
});

test("stop with nothing running says so and sends nothing", () => {
  const { env, core } = started();
  core.stop(false);
  assert.deepEqual(env.take(), []);
  assert.equal(core.view.notices.at(-1)?.text, "No script is running.");
});

function editbox() {
  return {
    type: "editbox" as const,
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
  };
}

test("the page state is sent at start and again only when something changed", () => {
  const { env, core } = started();
  core.updatePageState(PAGE);
  assert.deepEqual(env.take(), []);
  const wider = { ...PAGE, output: { ...PAGE.output, width: 900, columns: 112 } };
  core.updatePageState(wider);
  core.updatePageState({ ...wider, focused: false });
  core.updatePageState({ ...wider, focused: false });
  assert.deepEqual(
    env.take().map((m) => m.kind === "pageState" && m.page.focused),
    [true, false],
  );
});

test("typed commands are bytes in the world's encoding; links act by type", () => {
  const { env, core } = started();
  core.sendCommand("dîner");
  core.receive({
    version: V,
    kind: "status",
    world: { state: "open", file: b("w"), name: b("W"), encoding: "utf-8" },
    connection: { state: "connected", since: 0 },
    lines: 0,
  });
  core.sendCommand("dîner");
  const sent = env.take();
  assert.deepEqual(
    sent.map((m) => m.kind === "command" && [...m.text].length),
    [5, 6],
  );
  const action = new Uint8Array([0x67, 0xe9]);
  core.clickLink({ type: "send", action, text: "gé", hint: "", noteLine: false });
  assert.deepEqual(env.take(), [{ version: V, kind: "command", text: action, origin: "link" }]);
  // a link on a note line says so: the engine runs it as Execute does
  core.clickLink({ type: "send", action, text: "gé", hint: "", noteLine: true });
  assert.deepEqual(env.take(), [
    {
      version: V,
      kind: "command",
      text: action,
      origin: "link",
      noteLine: true,
    },
  ]);
  core.clickLink({
    type: "url",
    action: b("x"),
    text: "https://example.org/",
    hint: "",
    noteLine: false,
  });
  core.clickLink({
    type: "url",
    action: b("x"),
    text: "javascript:alert(1)",
    hint: "",
    noteLine: false,
  });
  assert.deepEqual(env.urls, ["https://example.org/"]);
  core.clickLink({ type: "prompt", action: b("say "), text: "say ", hint: "", noteLine: false });
  assert.deepEqual(core.view.inputFill, {
    kind: "input",
    outcome: { kind: "set", text: "say ", selectAll: false },
  });
});

test("effects, notices and log reach the view", () => {
  const { env, core } = started();
  core.receive({ version: V, kind: "effect", effect: { effect: "title", title: b("Room") } });
  core.receive({ version: V, kind: "effect", effect: { effect: "mainTitle", title: b("Main") } });
  core.receive({ version: V, kind: "effect", effect: { effect: "statusText", text: b("ok") } });
  core.receive({
    version: V,
    kind: "effect",
    effect: { effect: "infoBar", visible: true, background: 0, runs: [] },
  });
  core.receive({
    version: V,
    kind: "effect",
    effect: {
      effect: "textRectangle",
      left: 0,
      top: 0,
      right: 600,
      bottom: 400,
      borderOffset: 2,
      borderColour: 0xffffff,
      borderWidth: 1,
      outsideFillColour: 0,
      outsideFillStyle: 0,
    },
  });
  assert.deepEqual(
    [core.view.title, core.view.mainTitle, core.view.statusText],
    ["Room", "Main", "ok"],
  );
  assert.equal(core.view.infoBar?.visible, true);
  assert.equal(core.view.textRectangle?.right, 600);
  core.receive({
    version: V,
    kind: "notify",
    notice: {
      notice: "scriptError",
      source: { plugin: null, item: { type: "trigger", name: b("t1") } },
      message: b("boom"),
      traceback: b("at line 1"),
    },
  });
  const n = core.view.notices.at(-1);
  assert.equal(n?.text, "Script error in the world's trigger “t1”.");
  assert.equal(n?.detail, "boom\nat line 1");
  core.receive({ version: V, kind: "log", level: "debug", text: "hello" });
  assert.deepEqual(core.view.log.at(-1), { level: "debug", text: "hello" });
  assert.ok(env.parts.includes("effects") && env.parts.includes("notices"));
});

test("a sound arrives with its bytes and is played, adjusted, stopped and cancelled", () => {
  const { env, core } = started();
  core.receive({
    version: V,
    kind: "sound",
    sound: {
      op: "play",
      buffer: 2,
      file: b("ding.wav"),
      data: new Uint8Array(44),
      loop: false,
      volume: -10,
      pan: 0,
    },
  });
  core.receive({
    version: V,
    kind: "sound",
    sound: { op: "adjust", buffer: 2, volume: 0, pan: 50, loop: true },
  });
  core.receive({ version: V, kind: "sound", sound: { op: "stop", buffer: 0 } });
  core.receive({ version: V, kind: "sound", sound: { op: "cancel" } });
  assert.deepEqual(env.played, ["play 2 44 false -10 0", "adjust 2 0 50 true", "stop 0", "cancel"]);
  // nothing is asked of the engine: the bytes came with the message
  assert.deepEqual(env.take(), []);
  core.soundEnded(2);
  assert.deepEqual(env.take(), [{ version: V, kind: "soundEnded", buffer: 2 }]);
});

test("surface changes reach the sink; pixels are drawn at the next frame, once", () => {
  const { env, core } = started();
  const placement = { left: 600, top: 16, width: 120, height: 80, fit: "none" as const };
  core.receive({
    version: V,
    kind: "surface",
    change: {
      op: "create",
      surface: 1,
      name: b("map"),
      width: 120,
      height: 80,
      placement,
      layer: { underneath: false, order: 1 },
    },
  });
  for (let i = 0; i < 3; i++) {
    core.receive({
      version: V,
      kind: "surface",
      change: {
        op: "pixels",
        surface: 1,
        width: 120,
        height: 80,
        rgba: new Uint8Array(120 * 80 * 4).fill(i),
        hotspots: [],
      },
    });
  }
  core.receive({ version: V, kind: "surface", change: { op: "show", surface: 1 } });
  env.runFrames();
  const s = env.surfaces.items.get(1);
  assert.deepEqual(s?.placement, placement);
  assert.equal(s?.visible, true);
  assert.equal(s?.rgba?.[0], 2, "the latest pixels");
  assert.equal(env.surfaces.calls.filter((c) => c === "pixels 1").length, 1);
});

test("surface changes under a still pointer refresh its cursor and tooltip", () => {
  const { env, core } = started();
  const surface = (change: Parameters<PageCore["onSurface"]>[0]) =>
    core.receive({ version: V, kind: "surface", change });
  const pixels = (cursor: number, tooltip: string) =>
    surface({
      op: "pixels",
      surface: 1,
      width: 100,
      height: 50,
      rgba: new Uint8Array(100 * 50 * 4),
      hotspots: [
        { id: b("h"), left: 0, top: 0, right: 50, bottom: 50, cursor, tooltip: b(tooltip) },
      ],
    });
  surface({
    op: "create",
    surface: 1,
    name: b("map"),
    width: 100,
    height: 50,
    placement: { left: 0, top: 0, width: 100, height: 50, fit: "none" },
    layer: { underneath: false, order: 1 },
  });
  surface({ op: "show", surface: 1 });
  pixels(1, "one");
  assert.deepEqual(env.hovers, [], "the pointer has not moved");
  const keys = { shift: false, ctrl: false, alt: false };
  assert.deepEqual(core.pointerMove(10, 10, keys), {
    surface: 1,
    cursor: "pointer",
    tooltip: "one",
  });
  pixels(11, "two");
  surface({ op: "hide", surface: 1 });
  assert.deepEqual(env.hovers, [
    { x: 10, y: 10, hover: { surface: 1, cursor: "not-allowed", tooltip: "two" } },
    { x: 10, y: 10, hover: { surface: null, cursor: "", tooltip: "" } },
  ]);
  core.pointer.leave(keys);
  surface({ op: "show", surface: 1 });
  assert.equal(env.hovers.length, 2, "the pointer left");
  assert.deepEqual(env.controlled, []);
});

test("leaving out one of the page's handlers is a type error", () => {
  const { log: _dropped, ...missingOne } = PAGE_HANDLERS;
  // @ts-expect-error -- without a handler for `log`, the table is not the page's handlers.
  const incomplete: PageHandlers<PageCore> = missingOne;
  assert.equal(Object.keys(incomplete).length, Object.keys(PAGE_HANDLERS).length - 1);
});

test("a worker that dies answers every pending request 'restarted' and shows why", async () => {
  const { core } = started();
  const reply = core.requests.request<"saveWorld">({ op: "saveWorld" });
  core.workerFailed("its file did not load");
  assert.equal((await reply).outcome, "restarted");
  assert.equal(core.view.phase, "failed");
  assert.match(core.view.failure ?? "", /its file did not load/);
});

test("a worker that dies during a busy run takes the stop bar away, and it does not come back", () => {
  const { env, core, stop } = started();
  assert.ok(stop !== null);
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 4);
  core.watchRun();
  env.time += 1001;
  core.watchRun();
  assert.equal(core.view.runaway, true);
  env.parts.length = 0;
  // The running cell keeps the dead run's id: nothing will ever write it again.
  core.workerFailed("out of memory");
  assert.equal(core.view.runaway, false);
  assert.ok(env.parts.includes("runaway"));
  env.time += 5000;
  core.watchRun();
  assert.equal(core.view.runaway, false);
});

test("a worker that dies early in a run: the stop bar never shows for the dead run", () => {
  const { env, core, stop } = started();
  assert.ok(stop !== null);
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 4);
  core.watchRun();
  env.time += 500;
  core.watchRun();
  core.workerFailed("out of memory");
  env.time += 2000;
  core.watchRun();
  assert.equal(core.view.runaway, false);
});

test("a worker that dies while a script waits: no dialog, not paused, and stop says no script runs", () => {
  const { core, stop } = started();
  assert.ok(stop !== null);
  core.receive(msgbox);
  core.receive({ version: V, kind: "paused", ask: 5 });
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 4);
  core.workerFailed("out of memory");
  assert.equal(core.view.dialog, null);
  assert.equal(core.view.paused, null);
  core.stop(false);
  assert.equal(Atomics.load(stop, STOP_SIGNAL.REQUEST), 0, "nothing asked of a dead engine");
  assert.equal(core.view.notices.at(-1)?.text, "No script is running.");
});

test("a worker whose file never ran: the page says the engine did not load, and where it looked", async () => {
  const { core } = started();
  const reply = core.requests.request<"saveWorld">({ op: "saveWorld" });
  core.workerNotLoaded("http://127.0.0.1:8400/engine/worker.js");
  assert.equal((await reply).outcome, "restarted");
  assert.equal(core.view.phase, "failed");
  assert.equal(
    core.view.failure,
    "The engine did not load. The page tried to start it from " +
      "http://127.0.0.1:8400/engine/worker.js, and it did not run.",
  );
  core.workerNotLoaded("x.js", "SyntaxError: Unexpected token");
  assert.match(core.view.failure ?? "", /from x\.js, .* The browser said: SyntaxError/);
});

test("the page names the engine's entry file as ../engine/worker.js", () => {
  const html = readFileSync("ui/index.html", "utf8");
  assert.match(html, /<meta name="webmush-worker" content="\.\.\/engine\/worker\.js">/);
});

test("the page asks to be resized, not slid up, by an on-screen keyboard", () => {
  assert.ok(
    readFileSync("ui/index.html", "utf8").includes(
      '<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">',
    ),
  );
});

test("start carries the file block only when there is one", () => {
  const sent = (shared: Parameters<PageCore["start"]>[1]) => {
    const env = new FakeEnv();
    const found = { crossOriginIsolated: true, privateFileSystem: true, workers: true };
    new PageCore(env).start(found, shared, PAGE, "http://127.0.0.1:8400/ui/");
    return env.take().find((m) => m.kind === "start");
  };
  const none = { stopSignal: null, answerWindow: null };
  const block = new SharedArrayBuffer(8);
  assert.equal(sent({ ...none, fileBlock: block })?.fileBlock, block);
  for (const shared of [none, { ...none, fileBlock: null }]) {
    const m = sent(shared);
    assert.ok(m !== undefined && !("fileBlock" in m));
  }
});

const settleCore = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test("SetClipboard's text: written at once, or offered with a Copy button when the browser refuses", async () => {
  const { env, core } = started();
  core.receive({ version: V, kind: "effect", effect: { effect: "clipboard", text: b("one") } });
  await settleCore();
  assert.deepEqual(env.clipboard, ["one"]);
  assert.equal(core.view.clipboardPending, null);
  env.clipboardRefuses = true;
  core.receive({ version: V, kind: "effect", effect: { effect: "clipboard", text: b("two") } });
  await settleCore();
  assert.equal(core.view.clipboardPending, "two");
  assert.ok(env.parts.includes("clipboard"));
  // The player's click is the gesture the browser wanted.
  env.clipboardRefuses = false;
  assert.equal(await core.copyPending(), true);
  assert.deepEqual(env.clipboard, ["one", "two"]);
  assert.equal(core.view.clipboardPending, null);
  // Nothing is ever sent back to the engine.
  assert.deepEqual(env.take(), []);
});

test("accelerators: the page keeps the bound set and sends only bound keys", () => {
  const { env, core } = started();
  assert.equal(core.pressAccelerator("F5"), false);
  core.receive({
    version: V,
    kind: "effect",
    effect: {
      effect: "accelerators",
      accelerators: [{ key: "Ctrl+F5", send: b("look"), sendTo: 10, plugin: null }],
    },
  });
  assert.deepEqual(
    core.view.accelerators.map((a) => a.key),
    ["Ctrl+F5"],
  );
  assert.ok(env.parts.includes("accelerators"));
  assert.equal(core.pressAccelerator("F5"), false);
  assert.equal(core.pressAccelerator("Ctrl+F5"), true);
  assert.deepEqual(env.take(), [{ version: V, kind: "accelerator", key: "Ctrl+F5" }]);
});

test("on a Mac, a key a script bound to Option with a letter runs it and types nothing", () => {
  const was = pagePlatform();
  forcePlatform("mac");
  try {
    const { env, core } = started();
    core.receive({
      version: V,
      kind: "effect",
      effect: {
        effect: "accelerators",
        accelerators: [
          { key: "Alt+J", send: b("jump"), sendTo: 10, plugin: null },
          { key: "Shift+Alt+5", send: b("five"), sendTo: 10, plugin: null },
        ],
      },
    });
    env.take();
    // Option+J types "∆" on a US Mac layout; the press is named by its code.
    const press = (code: string, key: string, shift = false) => ({
      code,
      key,
      shift,
      ctrl: false,
      alt: true,
      meta: false,
    });
    assert.equal(core.pressKey(press("KeyJ", "∆")), true);
    assert.equal(core.pressKey(press("Digit5", "ﬁ", true)), true);
    // Option with a letter no script bound is left to type its character.
    assert.equal(core.pressKey(press("KeyK", "˚")), false);
    assert.deepEqual(env.take(), [
      { version: V, kind: "accelerator", key: "Alt+J" },
      { version: V, kind: "accelerator", key: "Shift+Alt+5" },
    ]);
  } finally {
    forcePlatform(was);
  }
});

test("a script that keeps the engine busy over a second shows the stop bar, and only then", () => {
  const { env, core, stop } = started();
  assert.ok(stop !== null);
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 4);
  core.watchRun();
  assert.equal(core.view.runaway, false);
  env.time += 999;
  core.watchRun();
  assert.equal(core.view.runaway, false, "an ordinary script never flashes it");
  env.time += 2;
  core.watchRun();
  assert.equal(core.view.runaway, true);
  assert.ok(env.parts.includes("runaway"));
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 0);
  core.watchRun();
  assert.equal(core.view.runaway, false);
});

test("while a world opens, plugins may load for seconds without the stop bar; once open the second applies", () => {
  const { env, core, stop } = started();
  assert.ok(stop !== null);
  core.openWorld(b("worlds\\big.mcl"));
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 6);
  core.watchRun();
  env.time += 3000;
  core.watchRun();
  assert.equal(core.view.runaway, false, "a plugin loading for three seconds");
  core.onStatus(
    { state: "opening", file: b("worlds\\big.mcl"), progress: "loading the world and its plugins" },
    { state: "disconnected" },
    0,
  );
  env.time += 3000;
  core.watchRun();
  assert.equal(core.view.runaway, false);
  core.onStatus(
    { state: "open", file: b("worlds\\big.mcl"), name: b("Big"), encoding: "windows-1252" },
    { state: "disconnected" },
    0,
  );
  core.watchRun();
  assert.equal(core.view.runaway, true, "the same run, open now: it has run six seconds");
});

test("the stop bar stays away while a script waits in a dialog", () => {
  const { env, core, stop } = started();
  assert.ok(stop !== null);
  core.onAsk(msgbox);
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 4);
  core.watchRun();
  env.time += 5000;
  core.watchRun();
  assert.equal(core.view.runaway, false);
});

test("the engine's thread messages go to the page's thread workers, which end with the worker", () => {
  const { env, core } = started();
  const calls: string[] = [];
  Object.assign(env, {
    threads: {
      start: (m: { id: number }) => calls.push(`start ${m.id}`),
      end: (id: number) => calls.push(`end ${id}`),
      endAll: () => calls.push("all"),
    },
  });
  core.receive({
    version: V,
    kind: "threadStart",
    id: 4,
    owner: "world",
    code: new Uint8Array(1),
    args: new Uint8Array(1),
    block: new SharedArrayBuffer(THREAD_BLOCK.BYTES),
    wake: new SharedArrayBuffer(4),
    stop: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
    joinable: false,
  });
  core.receive({ version: V, kind: "threadEnd", id: 4 });
  assert.deepEqual(calls, ["start 4", "end 4"]);
  // the engine is replaced: its threads end; and when it dies
  core.start(
    { crossOriginIsolated: true, privateFileSystem: true, workers: true },
    { stopSignal: null, answerWindow: null },
    PAGE,
    "http://127.0.0.1:8400/ui/",
  );
  core.workerFailed("it stopped");
  assert.deepEqual(calls.slice(2), ["all", "all"]);
});

test("without thread workers the page ignores the engine's thread messages", () => {
  const { core } = started();
  core.receive({ version: V, kind: "threadEnd", id: 4 });
  assert.equal(core.view.phase, "starting");
});

test("a message with another protocol version is reported, never handled", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.receive({ version: PROTOCOL_VERSION + 1, kind: "ready", worlds: [], degraded: [] });
  assert.equal(core.view.phase, "failed");
  assert.equal(core.view.failure, VERSION_MISMATCH);
  assert.match(core.view.log.at(-1)?.text ?? "", /protocol version 2/);
});

test("a malformed message is logged and the page carries on", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.receive({ version: PROTOCOL_VERSION, kind: "lines" });
  core.receive("not even an object");
  assert.match(core.view.log[0]?.text ?? "", /could not handle a lines message/);
  assert.match(core.view.log[1]?.text ?? "", /unknown message from the engine: string/);
});
