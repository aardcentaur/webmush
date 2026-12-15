// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// View > Info Bar and the toolbar's Notepad: usable once the engine is
// ready, with or without a world; Info Bar ticked while the engine says the
// bar is shown, whoever showed it; each asks the engine, which keeps the bar
// and the notepads.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { menuItemState } from "./menus.ts";
import { input } from "./menufakes.test.ts";

const none = { state: "none" } as const;
const closed = { state: "disconnected" } as const;

test("View > Info Bar and the toolbar's Notepad: when they work, and the tick's state", () => {
  const ready = input({ world: none, connection: closed });
  const s = (id: "InfoBar" | "NotesWorkArea", v = ready) => menuItemState(id, v);
  assert.equal(s("InfoBar").enabled, true, "the program's bar: no world needed");
  assert.equal(s("NotesWorkArea").enabled, true);
  assert.equal(s("NotesWorkArea", { ...ready, ready: false }).enabled, false);
  assert.equal(s("InfoBar").checked, false);
  assert.equal(s("InfoBar", { ...ready, infoBar: true }).checked, true);
  assert.equal(s("NotesWorkArea").checked, null, "not a toggle");
});

test("the page asks the engine and keeps no copy: the bar's state is what the engine sends", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.pageCommand("InfoBar");
  core.pageCommand("NotesWorkArea");
  assert.deepEqual(
    env.take().map((m) => (m.kind === "pageCommand" ? m.command : m.kind)),
    ["InfoBar", "NotesWorkArea"],
  );
  assert.equal(core.view.infoBar as unknown, null, "nothing changes until the engine says");
  core.receive({
    version: PROTOCOL_VERSION,
    kind: "effect",
    effect: { effect: "infoBar", visible: true, background: 0xc0c0c0, runs: [] },
  });
  assert.equal(core.view.infoBar?.visible, true);
});
