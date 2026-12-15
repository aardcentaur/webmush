// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The toolbars against MUSHclient's (its buttons' tooltips in order, with
// its separators), their state from the menus' rules, and their icons.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommandId } from "./commands.ts";
import { commandOf } from "./commands.ts";
import { ICONS } from "./icons.ts";
import { menuItemState } from "./menus.ts";
import type { MenuInput } from "./menus.ts";
import { input } from "./menufakes.test.ts";
import type { ShownToolbarEntry, Toolbar } from "./toolbars.ts";
import { shownToolbar, toolbarIcons, toolbarKey, TOOLBARS } from "./toolbars.ts";

/** A bar as tooltips, "-" for a separator. */
function tips(bar: Toolbar): string[] {
  return bar.entries.map((e) =>
    e.kind === "separator" ? "-" : (commandOf(e.command).tooltip ?? `(${e.command})`),
  );
}

const bar = (id: Toolbar["id"]): Toolbar => {
  const b = TOOLBARS.find((t) => t.id === id);
  if (b === undefined) throw new Error(id);
  return b;
};

test("the bars are MUSHclient's, in its order, with its titles and tooltips", () => {
  assert.deepEqual(
    TOOLBARS.map((t) => [t.id, t.title]),
    [
      ["toolbar", "Toolbar"],
      ["world", "World"],
    ],
  );
  assert.deepEqual(tips(bar("toolbar")), [
    "New world",
    "-",
    "Open world",
    "Save world",
    "Print",
    "-",
    "Notepad",
    "-",
    "Cut",
    "Copy",
    "Paste",
    "-",
    "About",
    "Help",
  ]);
  assert.deepEqual(tips(bar("world")), [
    "Line wrap",
    "Log session (Shift+Ctrl+J)",
    "-",
    "Connect / Disconnect",
    "-",
    "World details (Ctrl+G)",
    "Triggers (Shift+Ctrl+8)",
    "Aliases (Shift+Ctrl+9)",
    "Timers (Shift+Ctrl+0)",
    "Output (Alt+5)",
    "Commands (Alt+0)",
    "Scripting (Shift+Ctrl+6)",
    "Notes (Alt+4)",
    "Variables (Shift+Ctrl+7)",
    "-",
    "Reset timers (Shift+Ctrl+T)",
    "Reload script (Shift+Ctrl+R)",
    "-",
    "Auto Say (Shift+Ctrl+A)",
    "Pause (Ctrl+Space)",
    "-",
    "Find (Ctrl+F)",
    "Find again forwards (Shift+Ctrl+F)",
    "Find again backwards",
  ]);
});

/** A shown bar as "command:enabled[:pressed]". */
function states(b: Toolbar, v: MenuInput): string[] {
  return shownToolbar(b, v).map((e: ShownToolbarEntry) =>
    e.kind === "separator"
      ? "-"
      : `${e.command}:${e.enabled ? "on" : "off"}${e.pressed === null ? "" : `:${e.pressed}`}`,
  );
}

test("absent and disabled buttons; a client for one MUD has no New or Open world", () => {
  assert.deepEqual(states(bar("toolbar"), input()), [
    "New:on",
    "-",
    "Open:on",
    "Save:on",
    "-",
    "NotesWorkArea:on",
    "-",
    "Cut:off",
    "Copy:off",
    "Paste:on",
    "-",
    "About:on",
  ]);
  assert.deepEqual(states(bar("toolbar"), input({ mode: "single" })), [
    "Save:on",
    "-",
    "NotesWorkArea:on",
    "-",
    "Cut:off",
    "Copy:off",
    "Paste:on",
    "-",
    "About:on",
  ]);
  assert.deepEqual(states(bar("world"), input({ connection: { state: "disconnected" } })), [
    "WrapOutput:on:true",
    "LogSession:on:false",
    "-",
    "Connect_Or_Reconnect:on:false",
    "-",
    "Preferences:on",
    "ConfigureTriggers:on",
    "ConfigureAliases:on",
    "ConfigureTimers:on",
    "ConfigureOutput:on",
    "ConfigureCommands:on",
    "ConfigureScripting:on",
    "ConfigureNotes:on",
    "ConfigureVariables:on",
    "-",
    "ResetAllTimers:off",
    "ReloadScriptFile:off",
    "-",
    "AutoSay:off",
    "FreezeOutput:on:false",
    "-",
    "Find:on",
    "page:FindAgainForwards:off",
    "page:FindAgainBackwards:off",
  ]);
});

test("Connect / Disconnect, Pause and Find again follow the state", () => {
  const world = bar("world");
  const find = (v: MenuInput, id: CommandId) =>
    shownToolbar(world, v).find((e) => e.kind === "button" && e.command === id);
  const connect = (v: MenuInput) => find(v, "Connect_Or_Reconnect");
  assert.deepEqual(connect(input()), {
    kind: "button",
    command: "Connect_Or_Reconnect",
    icon: "plug-connected",
    tooltip: "Connect / Disconnect",
    status: "Connect or Disconnect from current world",
    enabled: true,
    pressed: true,
  });
  const connecting = connect(input({ connection: { state: "connecting" } }));
  assert.equal(connecting?.kind === "button" && connecting.pressed, true);
  const off = connect(input({ connection: { state: "disconnected" } }));
  assert.equal(off?.kind === "button" && off.icon, "plug-connected-x");
  const none = connect(input({ world: { state: "none" }, connection: { state: "disconnected" } }));
  assert.equal(none?.kind === "button" && none.enabled, false);
  const paused = find(input({ frozen: true }), "FreezeOutput");
  assert.equal(paused?.kind === "button" && paused.pressed, true);
  for (const id of ["page:FindAgainForwards", "page:FindAgainBackwards"] as const) {
    const b = find(input({ findAgain: true }), id);
    assert.equal(b?.kind === "button" && b.enabled, true, id);
  }
  // Log session is pressed while a log is open, Line wrap while the world wraps.
  const log = find(input({ logOpen: true }), "LogSession");
  assert.equal(log?.kind === "button" && log.pressed, true);
  const wrap = find(input({ wrap: false }), "WrapOutput");
  assert.equal(wrap?.kind === "button" && wrap.pressed, false);
  const closed = find(input({ world: { state: "none" }, logOpen: true }), "LogSession");
  assert.equal(closed?.kind === "button" && closed.enabled, false);
});

test("a button and its menu item never disagree", () => {
  const variants: Partial<MenuInput>[] = [
    {},
    { mode: "single" },
    { connection: { state: "disconnected" } },
    { connection: { state: "connecting" } },
    { world: { state: "none" }, connection: { state: "disconnected" } },
    { ready: false },
    { masked: true, inputSelection: true },
    { outputSelection: true, frozen: true, findAgain: true },
    { logOpen: true, wrap: false, noCommandEcho: true },
  ];
  for (const changes of variants) {
    const v = input(changes);
    for (const b of TOOLBARS) {
      for (const e of shownToolbar(b, v)) {
        if (e.kind !== "button") continue;
        const s = menuItemState(e.command, v);
        assert.deepEqual([e.enabled, e.pressed], [s.enabled, s.checked], e.command);
      }
    }
  }
});

test("every icon a button names exists, and every icon has a path", () => {
  for (const name of toolbarIcons()) assert.ok(name in ICONS, name);
  for (const [name, paths] of Object.entries(ICONS)) {
    assert.ok(paths.length > 0, name);
    for (const d of paths) assert.match(d, /^M/, name);
  }
  // Only the absent buttons have no icon.
  for (const b of TOOLBARS) {
    for (const e of b.entries) {
      if (e.kind === "button" && e.icon === null) {
        assert.ok(["Print", "ContextHelp"].includes(e.command), e.command);
      }
    }
  }
});

test("the toolbar's keys: one tab stop, the arrows along the bar wrapping, Home and End", () => {
  assert.equal(toolbarKey(0, 5, "ArrowRight"), 1);
  assert.equal(toolbarKey(4, 5, "ArrowRight"), 0);
  assert.equal(toolbarKey(0, 5, "ArrowLeft"), 4);
  assert.equal(toolbarKey(3, 5, "Home"), 0);
  assert.equal(toolbarKey(1, 5, "End"), 4);
  assert.equal(toolbarKey(1, 5, "ArrowDown"), null, "across a bar, Down is not the bar's");
  assert.equal(toolbarKey(1, 5, "Tab"), null);
  // A bar docked at a side runs down.
  assert.equal(toolbarKey(1, 5, "ArrowDown", true), 2);
  assert.equal(toolbarKey(0, 5, "ArrowUp", true), 4);
  assert.equal(toolbarKey(1, 5, "ArrowRight", true), null);
  assert.equal(toolbarKey(0, 0, "Home"), null);
});
