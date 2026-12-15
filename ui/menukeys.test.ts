// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The menu bar's keyboard: a walk through File, across to Game, into
// Configure and back; Escape, Home and End; mnemonics; a disabled item that
// takes the focus and does not run; the pointer. Then the accelerators: the
// key each command answers to, what the lookup leaves out, and the keys a
// browser reserves.

import assert from "node:assert/strict";
import { test } from "node:test";
import { RESERVED_KEYS } from "./keys.ts";
import type { ShownEntry, ShownMenu } from "./menus.ts";
import { shownMenuBar } from "./menus.ts";
import type { MenuKeyEvent, MenuKeyResult, MenuKeyState } from "./menukeys.ts";
import {
  acceleratorKey,
  ariaKeyShortcut,
  clampState,
  commandForKey,
  itemKeyShortcut,
  MENU_ACCELERATORS,
  MENU_CLOSED,
  menuKey,
  NOT_TAKEN,
  reservedAccelerators,
  TABLE_ACCELERATORS,
  takesKey,
  underlinedLabel,
} from "./menukeys.ts";
import { input } from "./menufakes.test.ts";

const disconnected = input({ connection: { state: "disconnected" } });
const BAR = shownMenuBar(disconnected);

/** The text of what has the focus: the top menu, then the active entries. */
function focus(s: MenuKeyState, bar: readonly ShownMenu[] = BAR): string {
  const top = bar[s.top];
  if (top === undefined) return "";
  if (!s.open) return `${top.text}${s.focused ? "" : " (not focused)"}`;
  const text = (e: ShownEntry | undefined): string =>
    e === undefined || e.kind === "separator" ? "?" : e.text;
  const item = s.item === null ? undefined : top.entries[s.item];
  let out = `${top.text} > ${s.item === null ? "(none)" : text(item)}`;
  if (s.subOpen && item?.kind === "submenu") {
    out += ` > ${s.subItem === null ? "(none)" : text(item.entries[s.subItem])}`;
  }
  return out;
}

/** Runs events from a state, giving each result. */
function run(from: MenuKeyState, events: MenuKeyEvent[], bar = BAR): MenuKeyResult[] {
  const out: MenuKeyResult[] = [];
  let s = from;
  for (const e of events) {
    const r = menuKey(s, e, bar);
    out.push(r);
    s = r.state;
  }
  return out;
}

const key = (k: Extract<MenuKeyEvent, { type: "key" }>["key"]): MenuKeyEvent => ({
  type: "key",
  key: k,
});

test("a walk: through File, across to Game, into Configure and back", () => {
  const r = run(MENU_CLOSED, [
    { type: "f10" },
    key("ArrowDown"),
    key("ArrowDown"),
    key("ArrowUp"),
    key("ArrowUp"),
    key("ArrowRight"),
    key("ArrowRight"),
    key("ArrowRight"),
    key("ArrowRight"),
    key("ArrowRight"),
    key("ArrowRight"),
    key("ArrowRight"),
    key("ArrowDown"),
    key("ArrowDown"),
    key("ArrowLeft"),
    key("Escape"),
    key("Escape"),
  ]);
  assert.deepEqual(
    r.map((x) => focus(x.state)),
    [
      "File",
      "File > New World...",
      "File > Open World...",
      "File > New World...",
      "File > World Properties...",
      "Edit > Undo",
      "View > Toolbar",
      "Connection > Connect",
      "Input > Activate Input Area",
      "Display > Start",
      "Game > Configure",
      "Game > Configure > All Configuration...",
      "Game > Configure > MUD Name/IP address...",
      "Game > Configure > Connecting...",
      "Game > Configure",
      "Game",
      "Game (not focused)",
    ],
  );
  // Up from the first item wrapped to the last: past it File holds only
  // absent items, so its menu ends at World Properties....
  assert.equal(r[16]?.restoreFocus, true, "Escape on the bar gives the focus back");
  assert.ok(r.every((x) => x.handled));
  assert.ok(r.every((x) => x.run === undefined));
});

test("Home and End; Left and Right wrap across the bar", () => {
  const onBar = menuKey(MENU_CLOSED, { type: "f10" }, BAR).state;
  assert.equal(focus(menuKey(onBar, key("ArrowLeft"), BAR).state), "Help");
  assert.equal(focus(menuKey(onBar, key("End"), BAR).state), "Help");
  const help = menuKey(onBar, key("End"), BAR).state;
  assert.equal(focus(menuKey(help, key("ArrowRight"), BAR).state), "File");
  assert.equal(focus(menuKey(help, key("Home"), BAR).state), "File");
  const file = menuKey(onBar, key("ArrowDown"), BAR).state;
  assert.equal(focus(menuKey(file, key("End"), BAR).state), "File > World Properties...");
  assert.equal(
    focus(menuKey(menuKey(file, key("End"), BAR).state, key("Home"), BAR).state),
    "File > New World...",
  );
  assert.equal(focus(menuKey(onBar, key("ArrowUp"), BAR).state), "File > World Properties...");
  assert.equal(focus(menuKey(file, key("ArrowLeft"), BAR).state), "Help > Functions List...");
  // In a submenu, End and Home stay inside it; Right moves to the next menu.
  const game = run(onBar, [
    key("End"),
    key("ArrowLeft"),
    key("ArrowLeft"),
    key("ArrowDown"),
    key("ArrowRight"),
  ]);
  const inside = game[4]!.state;
  assert.equal(focus(inside), "Game > Configure > All Configuration...");
  assert.equal(focus(menuKey(inside, key("End"), BAR).state), "Game > Configure > Info...");
  assert.equal(
    focus(menuKey(inside, key("ArrowRight"), BAR).state),
    "Window > Close All Notepad Windows",
  );
});

test("Enter runs an enabled item and gives the focus back; a disabled one takes the focus only", () => {
  const save = run(MENU_CLOSED, [
    { type: "alt", char: "f" },
    { type: "char", char: "s" },
  ]);
  assert.equal(focus(save[0]!.state), "File > New World...");
  assert.equal(save[1]?.run, "Save");
  assert.equal(save[1]?.restoreFocus, true);
  assert.equal(save[1]?.state.open, false);
  // Reload Defaults is shown, disabled: its mnemonic moves the focus there.
  const reload = run(MENU_CLOSED, [
    { type: "alt", char: "F" },
    { type: "char", char: "r" },
    key("Enter"),
  ]);
  assert.equal(focus(reload[1]!.state), "File > Reload Defaults");
  assert.equal(reload[1]?.run, undefined);
  assert.equal(reload[2]?.run, undefined, "Enter on a disabled item does nothing");
  assert.equal(focus(reload[2]!.state), "File > Reload Defaults");
  // Log Session... is enabled: its mnemonic runs it.
  const log = run(MENU_CLOSED, [
    { type: "alt", char: "F" },
    { type: "char", char: "l" },
  ]);
  assert.equal(log[1]?.run, "LogSession");
  // Space works as Enter.
  const space = run(MENU_CLOSED, [{ type: "alt", char: "c" }, key(" ")]);
  assert.equal(focus(space[0]!.state), "Connection > Connect");
  assert.equal(space[1]?.run, "Connect");
});

test("mnemonics: a submenu opens; on the bar a mnemonic opens its menu; first letters move", () => {
  const configure = run(MENU_CLOSED, [
    { type: "alt", char: "g" },
    { type: "char", char: "c" },
  ]);
  assert.equal(focus(configure[1]!.state), "Game > Configure > All Configuration...");
  const all = menuKey(configure[1]!.state, { type: "char", char: "C" }, BAR);
  assert.equal(all.run, "Preferences");
  // Inside Configure, items without a mnemonic are reached by their first letter.
  const t = menuKey(configure[1]!.state, { type: "char", char: "t" }, BAR);
  assert.equal(focus(t.state), "Game > Configure > Timers...");
  const t2 = menuKey(t.state, { type: "char", char: "t" }, BAR);
  assert.equal(focus(t2.state), "Game > Configure > Triggers...");
  assert.equal(t2.run, undefined);
  // On the bar.
  const onBar = menuKey(MENU_CLOSED, { type: "f10" }, BAR).state;
  assert.equal(focus(menuKey(onBar, { type: "char", char: "d" }, BAR).state), "Display > Start");
  // Alt with a letter no menu has is not the bar's.
  assert.equal(menuKey(MENU_CLOSED, { type: "alt", char: "z" }, BAR).handled, false);
  // A typed character while the bar does not have the focus is not its.
  assert.equal(menuKey(MENU_CLOSED, { type: "char", char: "f" }, BAR).handled, false);
});

test("Tab closes everything and leaves the focus to the browser; F10 toggles", () => {
  const open = menuKey(MENU_CLOSED, { type: "alt", char: "e" }, BAR).state;
  const tab = menuKey(open, key("Tab"), BAR);
  assert.deepEqual([tab.state.open, tab.state.focused, tab.handled], [false, false, false]);
  assert.equal(tab.restoreFocus, undefined);
  const f10 = menuKey(open, { type: "f10" }, BAR);
  assert.deepEqual([f10.state.focused, f10.restoreFocus], [false, true]);
  // Keys are not the bar's while it is closed and unfocused.
  assert.equal(menuKey(MENU_CLOSED, key("ArrowDown"), BAR).handled, false);
});

test("the pointer: a click opens and closes, hovering moves while open, a click runs", () => {
  const opened = menuKey(MENU_CLOSED, { type: "pointerTop", top: 1 }, BAR);
  assert.equal(focus(opened.state), "Edit > (none)");
  const hovered = menuKey(opened.state, { type: "hoverTop", top: 2 }, BAR);
  assert.equal(focus(hovered.state), "View > (none)");
  assert.equal(focus(menuKey(hovered.state, key("ArrowDown"), BAR).state), "View > Toolbar");
  const closed = menuKey(hovered.state, { type: "pointerTop", top: 2 }, BAR);
  assert.equal(closed.state.open, false);
  assert.equal(menuKey(MENU_CLOSED, { type: "hoverTop", top: 3 }, BAR).state.open, false);
  const view = BAR[2]!;
  const toolbar = view.entries.findIndex((e) => e.kind === "item" && e.command === "ViewToolbar");
  const click = menuKey(hovered.state, { type: "pointerItem", item: toolbar }, BAR);
  assert.equal(click.run, "ViewToolbar");
  // Into Configure by the pointer.
  const game = menuKey(MENU_CLOSED, { type: "pointerTop", top: 6 }, BAR).state;
  const over = menuKey(game, { type: "hoverItem", item: 0 }, BAR).state;
  assert.equal(focus(over), "Game > Configure > (none)");
  const macros = (BAR[6]!.entries[0] as Extract<ShownEntry, { kind: "submenu" }>).entries.findIndex(
    (e) => e.kind === "item" && e.command === "ConfigureMacros",
  );
  const ran = menuKey(over, { type: "pointerItem", item: 0, sub: macros }, BAR);
  assert.equal(ran.run, "ConfigureMacros");
  // Blur closes without giving the focus back.
  const blur = menuKey(over, { type: "blur" }, BAR);
  assert.deepEqual(
    [blur.state.open, blur.state.focused, blur.restoreFocus],
    [false, false, undefined],
  );
});

test("absent items are never walked; a state outlives a change in the bar", () => {
  const single = shownMenuBar(input({ mode: "single", connection: { state: "disconnected" } }));
  const file = menuKey(MENU_CLOSED, { type: "alt", char: "f" }, single);
  assert.equal(focus(file.state, single), "File > Import...");
  const many = menuKey(MENU_CLOSED, { type: "alt", char: "f" }, BAR).state;
  const walked: string[] = [];
  let s = many;
  for (let i = 0; i < 20; i++) {
    s = menuKey(s, key("ArrowDown"), BAR).state;
    walked.push(focus(s));
  }
  for (const gone of ["Print...", "Exit", "Recent File", "Windows Socket Info..."]) {
    assert.ok(!walked.some((w) => w.endsWith(gone)), gone);
  }
  // An item index from the bar for many worlds, kept within the bar for one MUD.
  const clamped = clampState({ ...many, item: 40 }, single);
  assert.equal(clamped.item, null);
});

test("accelerators: from the menu's text, named as key presses are", () => {
  assert.equal(acceleratorKey("Ctrl+Alt+Shift+K"), "Shift+Ctrl+Alt+K");
  assert.equal(acceleratorKey("Shift+Ctrl+Alt+P"), "Shift+Ctrl+Alt+P");
  assert.equal(acceleratorKey("Alt+Enter"), "Alt+Enter");
  assert.equal(acceleratorKey("Ctrl+Space"), "Ctrl+Space");
  assert.equal(acceleratorKey("PageUp"), "PageUp");
  const keys = MENU_ACCELERATORS.map((a) => a.key);
  assert.equal(new Set(keys).size, keys.length, "no two commands share a key");
  const of = (id: string): string | undefined =>
    MENU_ACCELERATORS.find((a) => a.command === id)?.key;
  assert.equal(of("Preferences"), "Alt+Enter");
  assert.equal(of("ConfigureTimers"), "Shift+Ctrl+0");
  assert.equal(of("QuickConnect"), "Shift+Ctrl+Alt+K");
  assert.equal(of("DebugIncomingPackets"), "Ctrl+Alt+F11");
  assert.equal(of("Close"), undefined);
  // Every key left out is one the menu shows.
  for (const k of Object.keys(NOT_TAKEN)) assert.ok(keys.includes(k), k);
});

test("the lookup: present, enabled commands only, never the keys left out", () => {
  assert.equal(commandForKey("Ctrl+S", disconnected), "Save");
  assert.equal(commandForKey("Alt+Enter", disconnected), "Preferences");
  assert.equal(commandForKey("Ctrl+K", disconnected), "Connect");
  assert.equal(commandForKey("Ctrl+K", input()), null, "Connect is disabled while connected");
  // MUSHclient's table binds Shift+Ctrl+K to the toolbar's Connect / Disconnect,
  // which the Disconnect item shows: it connects as well as disconnects.
  assert.equal(commandForKey("Shift+Ctrl+K", input()), "Connect_Or_Reconnect");
  assert.equal(commandForKey("Shift+Ctrl+K", disconnected), "Connect_Or_Reconnect");
  assert.equal(commandForKey("Ctrl+Space", input()), "FreezeOutput");
  assert.equal(commandForKey("Ctrl+F", input()), "Find");
  // Find Again is always enabled: with nothing to find again it opens Find.
  assert.equal(commandForKey("Shift+Ctrl+F", input()), "FindAgain");
  assert.equal(commandForKey("Shift+Ctrl+F", input({ findAgain: true })), "FindAgain");
  assert.equal(commandForKey("Shift+Ctrl+Alt+K", input()), null, "Quick Connect is absent");
  assert.equal(commandForKey("Shift+Ctrl+Alt+P", input()), null, "Plugin Wizard is disabled");
  assert.equal(commandForKey("Ctrl+O", input({ mode: "single" })), null, "no Open World");
  assert.equal(commandForKey("Ctrl+O", input()), "Open");
  assert.equal(commandForKey("Ctrl+Q", input()), null, "no command");
  // Left out whatever the state: the browser's editing, keys the page handles.
  const all = input({ inputSelection: true, outputSelection: true });
  for (const k of Object.keys(NOT_TAKEN)) assert.equal(commandForKey(k, all), null, k);
  // And keys the browsers reserve.
  for (const k of RESERVED_KEYS.other) assert.equal(commandForKey(k, all), null, k);
});

test("commands whose key a browser reserves, for the menu's display", () => {
  // Ctrl+N (new window) and Shift+Ctrl+T (reopen a closed tab); Reset All
  // Timers is shown, though disabled.
  assert.deepEqual(reservedAccelerators(input()), ["New", "ResetAllTimers"]);
  assert.deepEqual(reservedAccelerators(input({ mode: "single" })), ["ResetAllTimers"]);
});

test("keys from MUSHclient's accelerator table that its menu does not show", () => {
  assert.deepEqual(
    TABLE_ACCELERATORS.map((a) => [a.key, a.command]),
    [
      ["Ctrl+G", "Preferences"],
      ["Shift+Ctrl+K", "Connect_Or_Reconnect"],
      ["Shift+Ctrl+F11", "DebugIncomingPackets"],
    ],
  );
  assert.equal(commandForKey("Ctrl+G", input()), "Preferences");
  assert.equal(commandForKey("Ctrl+G", input({ world: { state: "none" } })), null);
  // Debug Packets answers to the menu's key and to the table's.
  assert.equal(commandForKey("Ctrl+Alt+F11", input()), "DebugIncomingPackets");
  assert.equal(commandForKey("Shift+Ctrl+F11", input()), "DebugIncomingPackets");
  // A key with Command (Meta) is never named as one of these (keys.ts); none of them is reserved.
  for (const a of TABLE_ACCELERATORS) assert.equal(takesKey(a.key), true, a.key);
  // Ctrl+F has one command.
  assert.equal(
    [...MENU_ACCELERATORS, ...TABLE_ACCELERATORS].filter((a) => a.key === "Ctrl+F").length,
    1,
  );
});

test("aria-keyshortcuts: only keys the page takes, written as the attribute wants", () => {
  assert.equal(ariaKeyShortcut("Shift+Ctrl+K"), "Shift+Control+K");
  assert.equal(ariaKeyShortcut("Ctrl+Alt+F11"), "Control+Alt+F11");
  assert.equal(ariaKeyShortcut("Alt+Enter"), "Alt+Enter");
  assert.equal(ariaKeyShortcut("Alt+Up"), "Alt+ArrowUp");
  assert.equal(itemKeyShortcut("Ctrl+Alt+Shift+K"), "Shift+Control+Alt+K");
  assert.equal(itemKeyShortcut("Ctrl+F"), "Control+F");
  assert.equal(itemKeyShortcut(null), null);
  // The browser's editing keys, keys the page uses otherwise, keys a browser reserves.
  for (const k of ["Ctrl+C", "Ctrl+V", "Tab", "PageUp", "Alt+Up", "Ctrl+N", "Shift+Ctrl+T"]) {
    assert.equal(itemKeyShortcut(k), null, k);
  }
});

test("a vertical list of menus: Up and Down move, Right opens, Left goes back", () => {
  const v = (s: MenuKeyState, e: MenuKeyEvent) => menuKey(s, e, BAR, "vertical");
  const walk = (from: MenuKeyState, events: MenuKeyEvent[]): MenuKeyState => {
    let s = from;
    for (const e of events) s = v(s, e).state;
    return s;
  };
  const onList = v(MENU_CLOSED, { type: "f10" }).state;
  assert.equal(focus(onList), "File");
  assert.equal(focus(walk(onList, [key("ArrowDown"), key("ArrowDown")])), "View");
  assert.equal(focus(walk(onList, [key("ArrowUp")])), "Help");
  assert.equal(focus(walk(onList, [key("ArrowLeft")])), "File");
  const opened = walk(onList, [key("ArrowDown"), key("ArrowRight")]);
  assert.equal(focus(opened), "Edit > Undo");
  // Right on an item without a submenu stays; Left goes back to the list.
  assert.equal(focus(v(opened, key("ArrowRight")).state), "Edit > Undo");
  assert.equal(focus(v(opened, key("ArrowLeft")).state), "Edit");
  // Into Game > Configure and back out, a level at a time.
  const game = walk(onList, [key("End"), key("ArrowUp"), key("ArrowUp"), key("Enter")]);
  assert.equal(focus(game), "Game > Configure");
  const inside = v(game, key("ArrowRight")).state;
  assert.equal(focus(inside), "Game > Configure > All Configuration...");
  assert.equal(
    focus(v(inside, key("ArrowRight")).state),
    "Game > Configure > All Configuration...",
  );
  const back = v(inside, key("ArrowLeft")).state;
  assert.equal(focus(back), "Game > Configure");
  assert.equal(focus(v(back, key("Escape")).state), "Game");
  // Escape on the list gives the focus back.
  assert.equal(v(onList, key("Escape")).restoreFocus, true);
  // Enter runs an enabled item as on a bar.
  const view = walk(onList, [key("ArrowDown"), key("ArrowDown"), key("Enter")]);
  assert.equal(v(view, key("Enter")).run, "ViewToolbar");
});

test("a menu label is underlined at its mnemonic except on a Mac, whose menus draw none", () => {
  assert.deepEqual(underlinedLabel("File", 0, "other"), ["", "F", "ile"]);
  assert.deepEqual(underlinedLabel("Configure", 3, "other"), ["Con", "f", "igure"]);
  assert.equal(underlinedLabel("File", 0, "mac"), null);
  assert.equal(underlinedLabel("Help", -1, "other"), null);
});
