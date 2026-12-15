// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The command table: each name once, matched without regard to case, and its
// page rows exactly the commands the `menuCommand` effect may carry.

import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMAND_TABLE, commandEntry, MUSHCLIENT_COMMANDS } from "./commands.ts";
import { PAGE_MENU_COMMANDS } from "./session.ts";

test("the table's page rows are exactly PAGE_MENU_COMMANDS", () => {
  const page = COMMAND_TABLE.filter((c) => c.carrier === "page").map((c) => c.name);
  assert.deepEqual([...page].sort(), [...PAGE_MENU_COMMANDS].sort());
  assert.equal(new Set(PAGE_MENU_COMMANDS).size, PAGE_MENU_COMMANDS.length);
});

test("each name is in the table once, whatever its case", () => {
  const folded = MUSHCLIENT_COMMANDS.map((n) => n.toLowerCase());
  assert.equal(new Set(folded).size, folded.length);
  assert.equal(MUSHCLIENT_COMMANDS.length, 292);
});

test("the lookup ignores case and refuses what is not in the table", () => {
  assert.deepEqual(commandEntry("about"), { name: "About", carrier: "page" });
  assert.deepEqual(commandEntry("PAGEUP"), { name: "Pageup", carrier: "page" });
  assert.deepEqual(commandEntry("connect"), { name: "Connect", carrier: "engine" });
  assert.deepEqual(commandEntry("trace"), { name: "Trace", carrier: "none" });
  assert.equal(commandEntry("nonsense"), undefined);
  assert.equal(commandEntry(""), undefined);
});

test("the names the page newly carries out", () => {
  const added = [
    "About",
    "Import",
    "Plugins",
    "Preferences",
    "GlobalPreferences",
    "ConfigureTriggers",
    "ConfigureAliases",
    "ConfigureTimers",
    "ConfigureVariables",
    "ConfigureMacros",
    "ConfigureCommands",
    "SaveAs",
    "SaveSelection",
    "Copy",
    "Cut",
    "Paste",
    "SelectAll",
    "Undo",
    "ViewToolbar",
    "ViewWorldToolbar",
    "ViewStatusbar",
    "ResetToolbars",
    "FullScreenMode",
    "FlipToNotepad",
    "GoToURL",
    "SendMailTo",
    "New",
    "Open",
    "Close",
    "Connect_Or_Reconnect",
  ];
  for (const name of added) assert.equal(commandEntry(name)?.carrier, "page", name);
});
