// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The status bar's panes as MUSHclient fills them: the status line or a
// command's fly-by text, CLOSED, PAUSE and MORE, the world's name, the time
// connected in CTimeSpan's format, the line count, the empty log pane, CAP;
// and the page's own count of the time connected.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { StatusBarInput } from "./statusbar.ts";
import { ConnectedClock, connectedText, NO_WORLD, pauseText, statusBarView } from "./statusbar.ts";
import { OPEN_WORLD } from "./menufakes.test.ts";

const BASE: StatusBarInput = {
  statusText: "Ready",
  flyBy: null,
  world: OPEN_WORLD,
  worldName: "w",
  connection: { state: "connected", since: 0 },
  frozen: false,
  atEnd: true,
  connectedFor: 5000,
  lines: 778,
  logOpen: false,
  capsLock: false,
};

test("the panes in MUSHclient's order, from the page's state", () => {
  assert.deepEqual(statusBarView(BASE), {
    text: "Ready",
    flyBy: false,
    pause: "",
    world: "w",
    time: "05s",
    lines: "778",
    log: "",
    caps: "",
  });
  const none = statusBarView({
    ...BASE,
    world: { state: "none" },
    connection: { state: "disconnected" },
    connectedFor: null,
  });
  assert.deepEqual([none.pause, none.world, none.time, none.lines], ["", NO_WORLD, "", ""]);
  assert.equal(NO_WORLD, "(No world active)");
  assert.equal(statusBarView({ ...BASE, capsLock: true }).caps, "CAP");
});

test("fly-by text replaces the status line while a command is pointed at, even when empty", () => {
  const v = statusBarView({ ...BASE, flyBy: "Save the active world details" });
  assert.deepEqual([v.text, v.flyBy], ["Save the active world details", true]);
  const empty = statusBarView({ ...BASE, flyBy: "" });
  assert.deepEqual([empty.text, empty.flyBy], ["", true]);
});

test("pause: CLOSED, PAUSE, MORE", () => {
  const p = (changes: Partial<StatusBarInput>) => pauseText({ ...BASE, ...changes });
  assert.equal(p({}), "");
  assert.equal(p({ connection: { state: "disconnected" } }), "CLOSED");
  assert.equal(p({ connection: { state: "connecting" }, frozen: true }), "CLOSED");
  assert.equal(p({ frozen: true }), "PAUSE");
  assert.equal(p({ frozen: true, atEnd: false }), "MORE");
  assert.equal(p({ world: { state: "none" }, connection: { state: "disconnected" } }), "");
});

test("the time connected as CTimeSpan formats it", () => {
  assert.equal(connectedText(0), "00s");
  assert.equal(connectedText(59_999), "59s");
  assert.equal(connectedText(61_000), "01m 01s");
  assert.equal(connectedText(3_600_000 + 5_000), "01h 00m 05s");
  assert.equal(
    connectedText(2 * 86_400_000 + 3 * 3_600_000 + 4 * 60_000 + 5_000),
    "2d 03h 04m 05s",
  );
  assert.equal(connectedText(-5), "00s");
});

test("the page counts the time connected from when it saw the connection made", () => {
  const clock = new ConnectedClock();
  assert.equal(clock.elapsed(100), null);
  clock.update({ state: "connecting" }, 100);
  assert.equal(clock.elapsed(200), null);
  clock.update({ state: "connected", since: 0 }, 1_000);
  clock.update({ state: "connected", since: 0 }, 5_000);
  assert.equal(clock.elapsed(4_000), 3_000, "counted from the first report, not the latest");
  clock.update({ state: "disconnected" }, 6_000);
  assert.equal(clock.elapsed(7_000), null);
  clock.update({ state: "connected", since: 0 }, 8_000);
  assert.equal(clock.elapsed(9_000), 1_000, "a new connection starts again");
});
