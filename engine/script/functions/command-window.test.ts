// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// DoCommand takes its decision from the shared command table: a page
// command is posted to the page as `menuCommand`, an engine command runs
// after the task, any other name in MUSHclient's table does nothing, and a
// name not in it is refused. The table's engine rows are exactly the
// engine's own commands.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Effect } from "../../../protocol/session.ts";
import { COMMAND_TABLE } from "../../../protocol/commands.ts";
import { testWorld } from "../world-testing.test.ts";
import { createCommandWindowRegistry, ENGINE_MENU_COMMANDS } from "./command-window.ts";
import type { EngineMenuCommand } from "./command-window.ts";
import { MUSHCLIENT_COMMANDS } from "./command-ids.ts";
import { PageMirror } from "./page-view.ts";

test("the table's engine rows are exactly the engine's own commands", () => {
  const engine = COMMAND_TABLE.filter((c) => c.carrier === "engine").map((c) => c.name);
  assert.deepEqual([...engine].sort(), [...ENGINE_MENU_COMMANDS].sort());
});

test("the names DoCommand accepts are still re-exported here, in the table's order", () => {
  assert.deepEqual(
    MUSHCLIENT_COMMANDS,
    COMMAND_TABLE.map((c) => c.name),
  );
  assert.equal(MUSHCLIENT_COMMANDS.length, 292);
  assert.equal(MUSHCLIENT_COMMANDS[0], "About");
});

test("DoCommand: page, engine, ignored and unknown names", async () => {
  const posted: Effect[] = [];
  const later: EngineMenuCommand[] = [];
  const mirror = new PageMirror();
  const w = await testWorld({
    setup: {
      sessionRegistries: () => [
        createCommandWindowRegistry({
          mirror,
          post: (e) => posted.push(e),
          later: (c) => later.push(c),
        }),
      ],
    },
  });
  const run = (name: string): unknown => w.lua(null, `return DoCommand ("${name}")`)[0];
  // Page commands: eOK and posted, under the table's spelling.
  assert.equal(run("activateinputarea"), 0);
  assert.equal(run("Pageup"), 0);
  assert.equal(run("FreezeOutput"), 0);
  assert.equal(mirror.frozen, true, "the engine's record changes at once");
  // A name the page now carries out.
  assert.equal(run("About"), 0);
  assert.equal(run("preferences"), 0);
  // Engine commands: eOK, run later, nothing posted.
  assert.equal(run("ClearOutput"), 0);
  assert.equal(run("infobar"), 0);
  // Ignored: in MUSHclient's table, carried out by no one.
  assert.equal(run("Trace"), 0);
  assert.equal(run("ConfigureHighlighting"), 0);
  // The world toolbar's Connect / Disconnect, which the page carries out.
  assert.equal(run("Connect_Or_Reconnect"), 0);
  // Unknown: eNoSuchCommand (30054).
  assert.equal(run("nonsense"), 30054);
  assert.equal(run(""), 30054);
  assert.deepEqual(
    posted.map((e) => (e.effect === "menuCommand" ? e.command : e.effect)),
    ["ActivateInputArea", "Pageup", "FreezeOutput", "About", "Preferences", "Connect_Or_Reconnect"],
  );
  assert.deepEqual(later, ["ClearOutput", "InfoBar"]);
});
