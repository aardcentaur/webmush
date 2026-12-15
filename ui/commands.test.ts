// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The commands' words: each id once, a DoCommand name or one that cannot be,
// and the status-line text and tooltip as MUSHclient's string table has them.

import assert from "node:assert/strict";
import { test } from "node:test";
import { MUSHCLIENT_COMMANDS } from "../protocol/commands.ts";
import { commandOf, COMMANDS, isCommandId } from "./commands.ts";

test("each id once; a DoCommand name, or one beginning page: that is none", () => {
  const ids = COMMANDS.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) {
    if (id.startsWith("page:")) assert.ok(!MUSHCLIENT_COMMANDS.includes(id.slice(5)), id);
    else assert.ok(MUSHCLIENT_COMMANDS.includes(id), id);
  }
  assert.deepEqual(
    ids.filter((id) => id.startsWith("page:")),
    [
      "page:Export",
      "page:Files",
      "page:RecentFile",
      "page:DebugLog",
      "page:DocumentationWebPage",
      "page:PluginsList",
      "page:RegularExpressionsWebPage",
      "page:FindAgainForwards",
      "page:FindAgainBackwards",
    ],
  );
  assert.equal(isCommandId("Save"), true);
  assert.equal(isCommandId("save"), false);
});

test("status-line text and tooltips as MUSHclient's string table has them", () => {
  const words = (id: Parameters<typeof commandOf>[0]): [string, string | null] => {
    const c = commandOf(id);
    return [c.status, c.tooltip];
  };
  assert.deepEqual(words("New"), ["Connect to a new world", "New world"]);
  assert.deepEqual(words("Save"), ["Save the active world details", "Save world"]);
  assert.deepEqual(words("Preferences"), [
    "Set world details (name, font, colour etc.)",
    "World details (Ctrl+G)",
  ]);
  assert.deepEqual(words("Import"), ["Import items from XML file", null]);
  assert.deepEqual(words("FreezeOutput"), [
    "Stops auto scroll when messages arrive",
    "Pause (Ctrl+Space)",
  ]);
  assert.deepEqual(words("Connect_Or_Reconnect"), [
    "Connect or Disconnect from current world",
    "Connect / Disconnect",
  ]);
  assert.deepEqual(words("page:FindAgainForwards"), [
    "Find again in the forwards direction",
    "Find again forwards (Shift+Ctrl+F)",
  ]);
  assert.deepEqual(words("page:FindAgainBackwards"), [
    "Find again in the backwards direction",
    "Find again backwards",
  ]);
  assert.deepEqual(words("ConfigureTriggers"), ["Define triggers", "Triggers (Shift+Ctrl+8)"]);
  assert.deepEqual(words("AutoSay"), [
    'Whatever you type is "said" in the game',
    "Auto Say (Shift+Ctrl+A)",
  ]);
  // The world toolbar's View item shares its string with the main frame's resource number.
  assert.deepEqual(words("ViewWorldToolbar"), [
    "Show or hide the world toolbar",
    "Toggle World ToolBar",
  ]);
  // MUSHclient has no string for these.
  for (const id of ["ResetToolbars", "NextCommand", "GoToURL", "SendMailTo"] as const) {
    assert.deepEqual(words(id), ["", null], id);
  }
});

test("labels and accelerators; About's label is this client's own", () => {
  assert.equal(commandOf("About").label, "&About...");
  assert.equal(
    commandOf("About").status,
    "Display program information, version number and copyright",
  );
  assert.equal(commandOf("Plugins").label, "Pl&ugins...");
  assert.equal(commandOf("Plugins").accelerator, "Shift+Ctrl+P");
  assert.equal(commandOf("QuickConnect").accelerator, "Ctrl+Alt+Shift+K");
  assert.equal(commandOf("Close").accelerator, null);
  assert.equal(commandOf("Connect_Or_Reconnect").label, null, "only on a toolbar");
});
