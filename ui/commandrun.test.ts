// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// What the commands do on the page: every command that can be enabled is
// carried out, every page of the World panel's tree is reached, the rules the old toolbar's
// buttons held still hold for the commands that replace them, and the rules
// for Connect / Disconnect, Copy, Select All, Save Selection, Go To URL and
// Send Mail To.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConnectionStatus, WorldStatus } from "../protocol/session.ts";
import type { CommandId } from "./commands.ts";
import { COMMANDS } from "./commands.ts";
import {
  connectOrDisconnect,
  copySource,
  isPageCommand,
  mailFromSelection,
  PAGE_COMMANDS,
  pageOf,
  savedText,
  selectAllTarget,
  selectionFile,
  urlFromSelection,
} from "./commandrun.ts";
import { COMMAND_RULES, menuItemState } from "./menus.ts";
import { input, OPEN_WORLD } from "./menufakes.test.ts";
import { treeRows } from "./configtree.ts";

test("the page carries out exactly the commands that can be enabled", () => {
  for (const c of COMMANDS) {
    const id = c.id as CommandId;
    const r = COMMAND_RULES[id];
    const usable = r.absent === undefined && r.enabled !== "never";
    assert.equal(isPageCommand(id), usable, id);
  }
  assert.equal(new Set(PAGE_COMMANDS).size, PAGE_COMMANDS.length);
});

test("every page of the World panel's tree is opened by a command, and each command its page", () => {
  for (const r of treeRows(new Set())) {
    if (r.kind !== "page" || r.page === null) continue;
    assert.ok(
      PAGE_COMMANDS.some((id) => pageOf(id) === r.page),
      r.page,
    );
  }
  assert.equal(pageOf("ConfigureMudaddress"), "general");
  assert.equal(pageOf("ConfigureNameAndPassword"), "connecting");
  assert.equal(pageOf("ConfigureLogging"), "logging");
  assert.equal(pageOf("ConfigureNotes"), "notes");
  assert.equal(pageOf("ConfigureOutput"), "output");
  assert.equal(pageOf("ConfigureMxpPueblo"), "mxp");
  assert.equal(pageOf("ConfigureCommands"), "commands");
  assert.equal(pageOf("ConfigureKeypad"), "keypad");
  assert.equal(pageOf("ConfigureAutosay"), "autosay");
  assert.equal(pageOf("ConfigurePasteToWorld"), "paste");
  assert.equal(pageOf("ConfigureSendFile"), "send");
  assert.equal(pageOf("ConfigureScripting"), "scripts");
  assert.equal(pageOf("ConfigureTriggers"), "trigger");
  assert.equal(pageOf("ConfigureAliases"), "alias");
  assert.equal(pageOf("ConfigureTimers"), "timer");
  assert.equal(pageOf("ConfigureVariables"), "variable");
  assert.equal(pageOf("ConfigureMacros"), "macro");
  assert.equal(pageOf("GlobalPreferences"), "options");
  assert.equal(pageOf("Plugins"), "plugins");
  assert.equal(pageOf("Info"), "info");
  assert.equal(isPageCommand("Info"), true);
  assert.equal(pageOf("ConfigureColours"), "ansiColour");
  assert.equal(pageOf("ConfigureCustomColours"), "customColour");
  assert.equal(isPageCommand("ConfigureColours"), true);
  assert.equal(isPageCommand("ConfigureCustomColours"), true);
  assert.equal(pageOf("Preferences"), null, "the panel at the page it last showed");
  assert.equal(pageOf("Save"), null);
});

test("the world toolbar's Output, Commands, Scripting and Notes open their pages, by their items' rule", () => {
  for (const id of [
    "ConfigureOutput",
    "ConfigureCommands",
    "ConfigureScripting",
    "ConfigureNotes",
  ] as const) {
    assert.equal(isPageCommand(id), true, id);
    assert.equal(menuItemState(id, input()).enabled, true, id);
    assert.equal(menuItemState(id, input({ world: { state: "none" } })).enabled, false, id);
    assert.notEqual(pageOf(id), null, id);
  }
});

test("the old toolbar's rules hold for the commands that replaced its buttons", () => {
  const t = (s: string): Uint8Array => new TextEncoder().encode(s);
  const open: WorldStatus = { state: "open", file: t("w.mcl"), name: t("w"), encoding: "utf-8" };
  const none: WorldStatus = { state: "none" };
  const off: ConnectionStatus = { state: "disconnected" };
  const on: ConnectionStatus = { state: "connected", since: 0 };
  // Each old button and the command that does its work now.
  const buttons: readonly [string, CommandId][] = [
    ["connect", "Connect"],
    ["disconnect", "Disconnect"],
    ["save", "Save"],
    ["import", "Import"],
    ["find", "Find"],
    ["paste", "PasteToMush"],
    ["sendFile", "PasteFile"],
    ["infoBar", "InfoBar"],
    ["notepad", "NotesWorkArea"],
    ["panel:trigger", "ConfigureTriggers"],
    ["panel:alias", "ConfigureAliases"],
    ["panel:timer", "ConfigureTimers"],
    ["panel:variable", "ConfigureVariables"],
    ["panel:macro", "ConfigureMacros"],
    ["panel:plugins", "Plugins"],
    ["panel:options", "ConfigureCommands"],
    ["about", "About"],
  ];
  const at = (ready: boolean, world: WorldStatus, connection: ConnectionStatus): string[] =>
    buttons
      .filter(([, id]) => menuItemState(id, input({ ready, world, connection })).enabled)
      .map(([name]) => name);
  assert.deepEqual(at(false, none, off), ["find", "about"]);
  // The info bar and a new notepad are the engine's: no world is needed.
  assert.deepEqual(at(true, none, off), ["import", "find", "infoBar", "notepad", "about"]);
  const openOff = at(true, open, off);
  assert.ok(openOff.includes("connect") && !openOff.includes("disconnect"));
  assert.ok(!openOff.includes("paste") && !openOff.includes("sendFile"));
  const openOn = at(true, open, on);
  assert.ok(openOn.includes("disconnect") && !openOn.includes("connect"));
  assert.ok(openOn.includes("paste") && openOn.includes("sendFile") && openOn.includes("save"));
  for (const [name] of buttons.filter(([n]) => n.startsWith("panel:"))) {
    assert.ok(openOff.includes(name), name);
  }
  // The info bar's item is ticked while the engine says the bar is shown, whoever showed it.
  assert.equal(menuItemState("InfoBar", input({ infoBar: true })).checked, true);
  assert.equal(menuItemState("InfoBar", input()).checked, false);
  assert.equal(menuItemState("NotesWorkArea", input()).checked, null, "not a toggle");
});

test("Connect / Disconnect: connects only when not connected", () => {
  assert.equal(connectOrDisconnect({ state: "disconnected" }), "connect");
  assert.equal(
    connectOrDisconnect({ state: "closed", reason: { kind: "mud-closed", code: 4000 }, at: 0 }),
    "connect",
  );
  assert.equal(connectOrDisconnect({ state: "connecting" }), "disconnect");
  assert.equal(connectOrDisconnect({ state: "connected", since: 0 }), "disconnect");
  assert.equal(OPEN_WORLD.state, "open");
});

test("Copy: the output's selection first, then the input line's, never a masked line's", () => {
  assert.deepEqual(copySource({ output: "out", input: "in", masked: false }), {
    from: "output",
    text: "out",
  });
  assert.deepEqual(copySource({ output: "out", input: "in", masked: true }), {
    from: "output",
    text: "out",
  });
  assert.deepEqual(copySource({ output: null, input: "in", masked: false }), {
    from: "input",
    text: "in",
  });
  assert.equal(copySource({ output: null, input: "in", masked: true }), null);
  assert.equal(copySource({ output: "", input: "", masked: false }), null);
});

test("Select All: the input line unless the output has a selection and the line no focus", () => {
  assert.equal(selectAllTarget({ inputFocused: true, outputSelection: true }), "input");
  assert.equal(selectAllTarget({ inputFocused: false, outputSelection: false }), "input");
  assert.equal(selectAllTarget({ inputFocused: false, outputSelection: true }), "output");
});

test("Save Selection: selection.txt with Windows' line endings", () => {
  assert.deepEqual(selectionFile("a\nb\r\nc"), { name: "selection.txt", text: "a\r\nb\r\nc" });
});

test("Go To URL: trimmed, http:// added without a scheme, only openable addresses", () => {
  assert.deepEqual(urlFromSelection("  example.com/x "), { url: "http://example.com/x" });
  assert.deepEqual(urlFromSelection("https://example.com"), { url: "https://example.com" });
  assert.deepEqual(urlFromSelection(""), { problem: "No URL selected." });
  assert.deepEqual(urlFromSelection("x".repeat(513)), { problem: "URL too long." });
  // A scheme the page never opens is refused, not prefixed.
  const ftp = urlFromSelection("ftp://example.com");
  assert.ok("problem" in ftp && /only web/.test(ftp.problem));
  const script = urlFromSelection("javascript://x%0aalert(1)");
  assert.ok("problem" in script);
  // A space inside makes it no address.
  assert.ok("problem" in urlFromSelection("example.com/a b"));
});

test("Send Mail To: an @ needed, mailto: added once", () => {
  assert.deepEqual(mailFromSelection(" someone@example.com "), {
    url: "mailto:someone@example.com",
  });
  assert.deepEqual(mailFromSelection("MAILTO:someone@example.com"), {
    url: "MAILTO:someone@example.com",
  });
  assert.deepEqual(mailFromSelection(""), { problem: "No email address selected." });
  const noAt = mailFromSelection("someone");
  assert.ok("problem" in noAt && /does not contain/.test(noAt.problem));
  assert.ok("problem" in mailFromSelection(`${"a".repeat(130)}@b`));
});

test("a save in words", () => {
  assert.equal(
    savedText(null, "the disk is full"),
    "The world could not be saved: the disk is full.",
  );
  assert.match(savedText(0, null), /^The world was saved at .+\.$/);
  assert.equal(savedText(null, null), "The world was saved.");
});
