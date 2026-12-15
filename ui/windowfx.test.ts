// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The window effects without the DOM: the title flashing while the page
// lacks the focus and stopping when it gets it; the colours as CSS; the
// effect reaching the page's controls, and the output's colour going with
// the world while the frame's stays; the bars' places kept.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { WindowAction } from "../protocol/session.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { ToolbarPlaces } from "./pagefacts.ts";
import { asciiBytes } from "./text.ts";
import { colourCss, FLASH_INTERVAL, FLASH_MARK, TitleFlash } from "./windowfx.ts";

function flasher(focused: boolean) {
  const state = { focused, title: "Acme – WebMUSH", shown: "", ticks: [] as (() => void)[] };
  let stopped = 0;
  const flash = new TitleFlash({
    every: (run, ms) => {
      assert.equal(ms, FLASH_INTERVAL);
      state.ticks.push(run);
      return () => stopped++;
    },
    focused: () => state.focused,
    title: () => state.title,
    setTitle: (t) => {
      state.shown = t;
    },
  });
  return { flash, state, stopped: () => stopped };
}

test("FlashIcon flashes the title while the page lacks the focus, and stops when it gets it", () => {
  const { flash, state, stopped } = flasher(false);
  flash.flash();
  assert.ok(flash.flashing);
  assert.equal(state.shown, FLASH_MARK + "Acme – WebMUSH");
  state.ticks[0]!();
  assert.equal(state.shown, "Acme – WebMUSH");
  // The title the page would show is read anew at each change.
  state.title = "Mapper – WebMUSH";
  state.ticks[0]!();
  assert.equal(state.shown, FLASH_MARK + "Mapper – WebMUSH");
  // A second FlashIcon while flashing starts nothing more.
  flash.flash();
  assert.equal(state.ticks.length, 1);
  flash.focus();
  assert.ok(!flash.flashing);
  assert.equal(stopped(), 1);
  assert.equal(state.shown, "Mapper – WebMUSH");
  // Getting the focus again changes nothing.
  state.shown = "x";
  flash.focus();
  assert.equal(state.shown, "x");
});

test("FlashIcon does nothing while the page has the focus", () => {
  const { flash, state } = flasher(true);
  flash.flash();
  assert.ok(!flash.flashing);
  assert.equal(state.shown, "");
});

test("colours as CSS; none is the page's own", () => {
  assert.equal(colourCss(0x0000ff), "#ff0000");
  assert.equal(colourCss(0x336699), "#996633");
  assert.equal(colourCss(null), "");
});

test("the bars' places: the latest for each bar", () => {
  const places = new ToolbarPlaces();
  places.set(1, { float: true, side: 3, top: 4, left: 5 });
  places.set(1, { float: false, side: 2, top: 0, left: 0 });
  assert.deepEqual(places.get(1), { float: false, side: 2, top: 0, left: 0 });
  assert.equal(places.get(4), undefined);
});

test("the window effect reaches the page's controls; the output's colour goes with the world", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  const V = PROTOCOL_VERSION;
  core.onStatus(
    { state: "open", file: asciiBytes("w.mcl"), name: asciiBytes("W"), encoding: "windows-1252" },
    { state: "disconnected" },
    0,
  );
  const send = (action: WindowAction) =>
    core.receive({ version: V, kind: "effect", effect: { effect: "window", action } });
  send({ op: "outputBackground", colour: 0x112233 });
  send({ op: "frameBackground", colour: 0x445566 });
  send({ op: "flash" });
  send({ op: "activate" });
  send({ op: "toolbar", which: 4, float: false, side: 2, top: 0, left: 0 });
  core.onStatus({ state: "none" }, { state: "disconnected" }, 0);
  const applied: WindowAction[] = env.controlled
    .filter((c) => c.startsWith("window "))
    .map((c) => JSON.parse(c.slice(7)));
  assert.deepEqual(applied, [
    { op: "outputBackground", colour: 0x112233 },
    { op: "frameBackground", colour: 0x445566 },
    { op: "flash" },
    { op: "activate" },
    { op: "toolbar", which: 4, float: false, side: 2, top: 0, left: 0 },
    { op: "outputBackground", colour: null },
  ]);
});
