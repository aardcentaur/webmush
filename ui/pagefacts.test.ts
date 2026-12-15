// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's facts for scripts: the keys and buttons held as Windows' key
// state bits, the mouse sent at most ten times a second, the fixed-pitch
// font, the place of a Ctrl+click, the tab's title, and the page state that
// carries them, sent only when one of them changed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageState } from "../protocol/startup.ts";
import { checkMessage } from "../protocol/messages.ts";
import { ANSWER_WINDOW } from "../protocol/ask.ts";
import { STOP_SIGNAL } from "../protocol/stop.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import {
  barPlacement,
  type EventKeys,
  FIXED_FONT_FALLBACK,
  fixedFont,
  KeptSize,
  KEY_BITS,
  KeyState,
  menuPoint,
  MOUSE_INTERVAL,
  MouseReport,
  namedFamilies,
  sameFacts,
  tabTitle,
  ToolbarPlaces,
  toolbarSizes,
} from "./pagefacts.ts";
import { pageStateFrom, samePageState } from "./startup.ts";

const NONE: EventKeys = {
  shift: false,
  ctrl: false,
  alt: false,
  meta: false,
  capsOn: false,
  numOn: false,
  scrollOn: false,
};

test("keys held: each modifier, its side, the lock keys and the mouse buttons", () => {
  const k = new KeyState();
  assert.equal(k.bits, 0);
  k.down("ShiftLeft", { ...NONE, shift: true });
  assert.equal(k.bits, KEY_BITS.SHIFT | KEY_BITS.LSHIFT);
  k.down("ControlRight", { ...NONE, shift: true, ctrl: true });
  assert.equal(k.bits, 0x01 | 0x08 | 0x02 | 0x40);
  k.up("ShiftLeft", { ...NONE, ctrl: true });
  assert.equal(k.bits, 0x02 | 0x40);
  k.up("ControlRight", NONE);
  k.down("AltRight", { ...NONE, alt: true });
  assert.equal(k.bits, 0x04 | 0x100);
  k.up("AltRight", NONE);
  // Command counts as Ctrl, as it does for scripts everywhere on the page
  k.down("MetaLeft", { ...NONE, meta: true });
  assert.equal(k.bits, 0x02 | 0x20);
  k.up("MetaLeft", NONE);
  // a lock key: held while down, and on as the event says
  k.down("CapsLock", { ...NONE, capsOn: true });
  assert.equal(k.bits, KEY_BITS.CAPS_HELD | KEY_BITS.CAPS_ON);
  k.up("CapsLock", { ...NONE, capsOn: true, numOn: true });
  assert.equal(k.bits, 0x2000 | 0x4000);
  // the buttons, from a pointer event's `buttons`
  k.pointer(1 | 4, { ...NONE, capsOn: true, numOn: true });
  assert.equal(k.bits, 0x2000 | 0x4000 | 0x10000 | 0x40000);
  k.pointer(2, NONE);
  assert.equal(k.bits, 0x20000);
  // the focus lost: nothing is held, the locks stay
  k.down("ShiftRight", { ...NONE, shift: true, scrollOn: true });
  k.blur();
  assert.equal(k.bits, KEY_BITS.SCROLL_ON);
});

test("keys held: an event's own flags win over a key-up the page never saw", () => {
  const k = new KeyState();
  k.down("ShiftLeft", { ...NONE, shift: true });
  // released while another window had the focus; the next key says so
  k.down("KeyA", NONE);
  assert.equal(k.bits, 0);
  // held before the page had the focus: the flag alone, no side
  k.pointer(0, { ...NONE, alt: true });
  assert.equal(k.bits, KEY_BITS.ALT);
});

test("the mouse: sent at once, then at most once in each interval, the last always", () => {
  let now = 0;
  const timers: { at: number; run: () => void }[] = [];
  let sent: string[] = [];
  const report: MouseReport = new MouseReport(
    () => now,
    (run, ms) => timers.push({ at: now + ms, run }),
    () => sent.push(JSON.stringify(report.position)),
  );
  assert.equal(report.position, undefined);
  report.moved(10.4, 20.6);
  assert.deepEqual(sent, ['{"x":10,"y":21}']);
  // moves within the interval wait; the latest goes when it is up
  now = 30;
  report.moved(11, 21);
  now = 60;
  report.moved(12, 22);
  report.moved(12, 22);
  assert.equal(sent.length, 1);
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.at, MOUSE_INTERVAL);
  now = MOUSE_INTERVAL;
  timers.shift()!.run();
  assert.deepEqual(sent, ['{"x":10,"y":21}', '{"x":12,"y":22}']);
  // the same place again sends nothing; leaving is -1, -1, after the interval
  sent = [];
  report.moved(12, 22);
  assert.deepEqual(sent, []);
  now = MOUSE_INTERVAL + 10;
  report.left();
  assert.deepEqual(sent, []);
  now = 2 * MOUSE_INTERVAL;
  timers.shift()!.run();
  assert.deepEqual(sent, ['{"x":-1,"y":-1}']);
  // a move after a quiet interval goes at once
  now = 5 * MOUSE_INTERVAL;
  report.moved(3, 4);
  assert.deepEqual(sent, ['{"x":-1,"y":-1}', '{"x":3,"y":4}']);
  assert.equal(timers.length, 0);
});

test("the fixed-pitch font: the first named family the browser has, in whole points", () => {
  const list = `ui-monospace, "Cascadia Mono", 'DejaVu Sans Mono', Menlo, Consolas, monospace`;
  assert.deepEqual(namedFamilies(list), ["Cascadia Mono", "DejaVu Sans Mono", "Menlo", "Consolas"]);
  assert.deepEqual(
    fixedFont(list, 14, (n) => n === "Menlo" || n === "Consolas"),
    {
      name: "Menlo",
      points: 11,
    },
  );
  assert.deepEqual(
    fixedFont(list, 12, () => false),
    { name: FIXED_FONT_FALLBACK, points: 9 },
  );
});

test("a Ctrl+click's place: the line's id and the byte offset of the character", () => {
  const text = new TextEncoder().encode("dîner à huit");
  // the 'à' is the seventh character shown, the eighth byte in UTF-8
  assert.deepEqual(menuPoint({ id: 42, text }, 6, "utf-8"), { line: 42, offset: 7 });
  const latin = Uint8Array.from("d\xeener", (c) => c.charCodeAt(0));
  assert.deepEqual(menuPoint({ id: 3, text: latin }, 3, "windows-1252"), { line: 3, offset: 3 });
});

test("the tab's title: the main title a script set, else the client's or the world's", () => {
  assert.equal(tabTitle({ mainTitle: "Mine", single: "Acme", world: "W" }), "Mine");
  assert.equal(tabTitle({ mainTitle: "", single: "Acme", world: "W" }), "Acme");
  assert.equal(tabTitle({ mainTitle: "", single: null, world: "W" }), "W – WebMUSH");
  assert.equal(tabTitle({ mainTitle: "", single: null, world: null }), "WebMUSH");
});

const MEASURED = {
  width: 800,
  height: 400,
  fontFamily: "monospace",
  fontSize: 14,
  charWidth: 8,
  lineHeight: 16,
  focused: true,
  dark: true,
  devicePixelRatio: 1,
};

const FACTS = {
  window: { width: 1280, height: 720 },
  fullScreen: false,
  bars: { status: { width: 1280, height: 30 }, ...toolbarSizes() },
  fixedFont: { name: "Menlo", points: 11 },
  keys: 0,
};

test("the page state carries the facts, and a change in any of them is a change", () => {
  const base = pageStateFrom({ ...MEASURED, facts: FACTS });
  assert.deepEqual(base.bars?.main, { width: 0, height: 0 });
  assert.equal(base.window?.width, 1280);
  // the schema takes it
  assert.deepEqual(
    checkMessage("page", { version: PROTOCOL_VERSION, kind: "pageState", page: base }),
    [],
  );
  assert.deepEqual(
    checkMessage("page", {
      version: PROTOCOL_VERSION,
      kind: "pageState",
      page: { ...base, keys: 1.5, menuPoint: { line: 1 } },
    }).length,
    2,
  );
  const changes: Partial<PageState>[] = [
    { window: { width: 1281, height: 720 } },
    { fullScreen: true },
    { bars: { ...FACTS.bars, status: { width: 1280, height: 31 } } },
    { bars: { ...FACTS.bars, game: { width: 0, height: 26 } } },
    { fixedFont: { name: "Menlo", points: 12 } },
    { keys: KEY_BITS.SHIFT },
    { mouse: { x: 1, y: 2 } },
    { menuPoint: { line: 4, offset: 0 } },
  ];
  for (const change of changes) {
    const after = { ...base, ...change };
    assert.equal(sameFacts(base, after), false, JSON.stringify(change));
    assert.equal(samePageState(base, after), false, JSON.stringify(change));
  }
  assert.equal(samePageState(base, pageStateFrom({ ...MEASURED, facts: { ...FACTS } })), true);
  // a page state without them is the same as itself
  const bare = pageStateFrom(MEASURED);
  assert.equal(bare.window, undefined);
  assert.equal(samePageState(bare, pageStateFrom(MEASURED)), true);
});

test("the page sends the state when the keys or the mouse change, and not otherwise", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  const page = pageStateFrom({ ...MEASURED, facts: FACTS });
  core.start(
    { crossOriginIsolated: true, privateFileSystem: true, workers: true },
    {
      stopSignal: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
      answerWindow: new SharedArrayBuffer(ANSWER_WINDOW.BYTES),
    },
    page,
    "http://127.0.0.1:8400/ui/",
  );
  env.take();
  const keys = new KeyState();
  const send = () =>
    core.updatePageState(pageStateFrom({ ...MEASURED, facts: { ...FACTS, keys: keys.bits } }));
  // a letter typed: the bits are as they were, nothing is sent
  keys.down("KeyA", NONE);
  send();
  assert.deepEqual(env.take(), []);
  keys.down("ShiftLeft", { ...NONE, shift: true });
  send();
  send();
  const sent = env.take();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.kind === "pageState" && sent[0]!.page.keys, 0x09);
  core.updatePageState({ ...page, mouse: { x: 5, y: 6 } });
  core.updatePageState({ ...page, mouse: { x: 5, y: 6 } });
  assert.deepEqual(
    env.take().map((m) => (m.kind === "pageState" ? m.page.mouse : null)),
    [{ x: 5, y: 6 }],
  );
});

test("the toolbars' sizes: as measured while shown, the last shown size while hidden", () => {
  assert.deepEqual(toolbarSizes(), {
    main: { width: 0, height: 0 },
    game: { width: 0, height: 0 },
    activity: { width: 0, height: 0 },
  });
  const kept = new KeptSize();
  assert.deepEqual(kept.read(false, { width: 900, height: 24 }), { width: 0, height: 0 });
  assert.deepEqual(kept.read(true, { width: 412.4, height: 25.6 }), { width: 412, height: 26 });
  assert.deepEqual(kept.read(false, { width: 0, height: 0 }), { width: 412, height: 26 });
  assert.deepEqual(
    toolbarSizes({ width: 412, height: 26 }, { width: 600, height: 26 }).activity,
    { width: 0, height: 0 },
    "the page has no Activity toolbar",
  );
});

test("a bar's placement from SetToolBarPosition's place; Reset forgets them", () => {
  assert.deepEqual(barPlacement(undefined), { dock: "top", vertical: false, top: 0, left: 0 });
  const docked = (side: number) => barPlacement({ float: false, side, top: 9, left: 9 });
  assert.equal(docked(0).dock, "top");
  assert.equal(docked(1).dock, "top");
  assert.deepEqual([docked(2).dock, docked(2).vertical], ["bottom", false]);
  assert.deepEqual([docked(3).dock, docked(3).vertical], ["left", true]);
  assert.deepEqual([docked(4).dock, docked(4).vertical], ["right", true]);
  assert.deepEqual(barPlacement({ float: true, side: 1, top: 40, left: 120 }), {
    dock: "float",
    vertical: false,
    top: 40,
    left: 120,
  });
  assert.deepEqual(barPlacement({ float: true, side: 3, top: -4, left: 10 }), {
    dock: "float",
    vertical: true,
    top: 0,
    left: 10,
  });
  const places = new ToolbarPlaces();
  places.set(2, { float: false, side: 2, top: 0, left: 0 });
  places.reset();
  assert.equal(places.get(2), undefined);
});
