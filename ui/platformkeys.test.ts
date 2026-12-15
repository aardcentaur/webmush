// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Keys per platform: which platform the page is on; keys written with a
// Mac's symbols in macOS's order; each command's key text and the keys it
// answers to on Windows and Linux (MUSHclient's, unchanged) and on a Mac;
// the Command keys a Mac adds; the Control, Option and Control+Option keys a
// Mac leaves alone; the keys reserved on each platform; tooltips and macro
// notes; the stop key; and the question before leaving the page.

import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMANDS } from "./commands.ts";
import type { CommandId } from "./commands.ts";
import {
  commandKeyName,
  isReserved,
  keyText,
  macKeyText,
  reachability,
  RESERVED_KEYS,
  typesCharacter,
} from "./keys.ts";
import { MACRO_NAMES, macroForKey, macroKeyLabel, macroKeyNote } from "./macros.ts";
import {
  altOpensMenus,
  commandForKey,
  commandKeys,
  commandKeyShortcut,
  commandKeysOf,
  itemKeyShortcut,
  leftAloneOnMac,
  MAC_COMMAND_KEYS,
  MENU_ACCELERATORS,
  menuKeyText,
  reservedAccelerators,
  stopsScript,
  TABLE_ACCELERATORS,
  takesKey,
  tooltipText,
} from "./menukeys.ts";
import { input } from "./menufakes.test.ts";
import type { ChoiceStore, LeaveTarget } from "./pagesettings.ts";
import {
  ALIASES_UTF8_KEY,
  ASK_BEFORE_LEAVING_KEY,
  ASK_BEFORE_LEAVING_LABEL,
  DOWNLOAD_LOG_KEY,
  HIDE_TYPING_KEY,
  KEEP_AWAKE_KEY,
  LeaveQuestion,
  OFF,
  SHOW_DEBUG_LOG_KEY,
  SHOW_STATUS_BAR_KEY,
  SHOW_TOOLBAR_KEY,
  SHOW_WORLD_TOOLBAR_KEY,
} from "./pagesettings.ts";
import { forcePlatform, pagePlatform, platformNamed, platformOf } from "./platform.ts";
import { shownToolbar, TOOLBARS } from "./toolbars.ts";

const disconnected = input({ connection: { state: "disconnected" } });
const all = input({ inputSelection: true, outputSelection: true, findAgain: true });
const LETTERS_AND_DIGITS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"];

test("the platform: a Mac (an iPad asking for desktop pages too) or not, from what the browser reports", () => {
  assert.equal(platformOf({ uaPlatform: "macOS" }), "mac");
  assert.equal(platformOf({ platform: "MacIntel" }), "mac");
  assert.equal(platformOf({ platform: "iPad" }), "mac");
  assert.equal(platformOf({ platform: "iPhone" }), "mac");
  assert.equal(
    platformOf({ uaPlatform: "Windows", platform: "MacIntel" }),
    "other",
    "client hints first",
  );
  assert.equal(
    platformOf({ uaPlatform: "", platform: "MacIntel" }),
    "mac",
    "an empty hint is none",
  );
  assert.equal(platformOf({ uaPlatform: "Windows" }), "other");
  assert.equal(platformOf({ platform: "Win32" }), "other");
  assert.equal(platformOf({ platform: "Linux x86_64" }), "other");
  assert.equal(platformOf({ uaPlatform: "Linux" }), "other");
  assert.equal(platformOf({ uaPlatform: "Chrome OS" }), "other");
  assert.equal(platformOf({ uaPlatform: "Android" }), "other");
  assert.equal(platformOf({}), "other");
  // Named in a development page's address.
  assert.equal(platformNamed("mac"), "mac");
  assert.equal(platformNamed("Windows"), "other");
  assert.equal(platformNamed("linux"), "other");
  assert.equal(platformNamed("solaris"), null);
  assert.equal(platformNamed(null), null);
  // Decided once; a development page may set it before anything asks.
  forcePlatform("mac");
  assert.equal(pagePlatform(), "mac");
  forcePlatform("other");
  assert.equal(pagePlatform(), "other");
});

test("Mac symbols in macOS's order: Control, Option, Shift, Command, then the key", () => {
  assert.equal(macKeyText("Shift+Ctrl+Alt+Cmd+K"), "⌃⌥⇧⌘K");
  assert.equal(macKeyText("Shift+Cmd+G"), "⇧⌘G");
  assert.equal(macKeyText("Shift+Ctrl+F5"), "⌃⇧F5");
  assert.equal(macKeyText("Ctrl+Alt+F11"), "⌃⌥F11");
  assert.equal(macKeyText("Cmd+,"), "⌘,");
  assert.equal(macKeyText("Cmd+."), "⌘.");
  assert.equal(macKeyText("Cmd+Up"), "⌘↑");
  assert.equal(macKeyText("Cmd+Down"), "⌘↓");
  assert.equal(macKeyText("Alt+Left"), "⌥←");
  assert.equal(macKeyText("Alt+Right"), "⌥→");
  assert.equal(macKeyText("Alt+Enter"), "⌥↩");
  assert.equal(macKeyText("Ctrl+Space"), "⌃Space");
  assert.equal(macKeyText("PageUp"), "⇞");
  assert.equal(macKeyText("PageDown"), "⇟");
  assert.equal(macKeyText("Home"), "↖");
  assert.equal(macKeyText("End"), "↘");
  assert.equal(macKeyText("Esc"), "⎋");
  assert.equal(macKeyText("Ctrl+Backspace"), "⌃⌫");
  assert.equal(macKeyText("Delete"), "⌦");
  assert.equal(macKeyText("Tab"), "⇥");
  assert.equal(macKeyText("F11"), "F11");
  assert.equal(macKeyText("Alt+A"), "⌥A");
  assert.equal(keyText("Shift+Ctrl+F5", "other"), "Shift+Ctrl+F5", "MUSHclient's form elsewhere");
  assert.equal(keyText("Shift+Ctrl+F5", "mac"), "⌃⇧F5");
});

test("key presses named with Command for the page's own keys; scripts' keys never have it", () => {
  const p = (code: string, key: string, mods: string) => ({
    code,
    key,
    shift: mods.includes("s"),
    ctrl: mods.includes("c"),
    alt: mods.includes("a"),
    meta: mods.includes("m"),
  });
  assert.equal(commandKeyName(p("KeyS", "s", "m")), "Cmd+S");
  assert.equal(commandKeyName(p("KeyG", "G", "sm")), "Shift+Cmd+G");
  assert.equal(commandKeyName(p("Comma", ",", "m")), "Cmd+,");
  assert.equal(commandKeyName(p("ArrowUp", "ArrowUp", "m")), "Cmd+Up");
  assert.equal(commandKeyName(p("KeyK", "k", "c")), "Ctrl+K");
  assert.equal(commandKeyName(p("KeyK", "k", "sca")), "Shift+Ctrl+Alt+K");
  assert.equal(commandKeyName(p("Unidentified", "", "m")), null);
});

test("Windows and Linux: every command's key text and key exactly as MUSHclient's menus have them", () => {
  for (const c of COMMANDS) {
    const k = commandKeysOf(c.id, "other");
    assert.equal(k.text, c.accelerator, c.id);
    assert.equal(menuKeyText(c.id, "other"), c.accelerator, c.id);
    assert.equal(commandKeyShortcut(c.id, "other"), itemKeyShortcut(c.accelerator), c.id);
    assert.equal(tooltipText(c.id, "other"), c.tooltip ?? "", c.id);
  }
  // The lookup answers as the menus' keys and the table's, and nothing with Command.
  assert.deepEqual(
    commandKeys("other").map((k) => [k.command, k.keys]),
    MENU_ACCELERATORS.map((a) => [a.command, [a.key]]),
  );
  for (const a of MENU_ACCELERATORS) {
    if (!takesKey(a.key)) continue;
    const got = commandForKey(a.key, all, "other");
    assert.equal(got, commandForKey(a.key, all), a.key);
  }
  for (const k of Object.values(MAC_COMMAND_KEYS).flat()) {
    if (k.includes("Cmd+")) assert.equal(commandForKey(k, all, "other"), null, k);
  }
  assert.equal(commandForKey("Ctrl+F", input(), "other"), "Find");
  assert.equal(commandForKey("Ctrl+K", disconnected, "other"), "Connect");
  assert.equal(commandForKey("Ctrl+Alt+G", input(), "other"), "GlobalPreferences");
  assert.equal(commandForKey("Alt+1", input(), "other"), "ConfigureMudaddress");
  assert.equal(commandForKey("Ctrl+Space", input(), "other"), "FreezeOutput");
  assert.equal(altOpensMenus("other"), true);
});

/** On a Mac: the key text a command's menu item shows, null for none. */
const MAC_TEXT: Readonly<Partial<Record<CommandId, string | null>>> = {
  New: "⌃N",
  Open: "⌃O",
  Import: null,
  Plugins: "⌃⇧P",
  Save: "⌘S",
  GlobalPreferences: "⌘,",
  LogSession: "⌃⇧J",
  Preferences: "⌥↩",
  Undo: "⌘Z",
  Cut: "⌘X",
  Copy: "⌘C",
  Paste: "⌘V",
  PasteToMush: "⌃⇧V",
  SelectAll: "⌘A",
  NotesWorkArea: null,
  FlipToNotepad: null,
  DebugIncomingPackets: "⌃⇧F11",
  GoToMatchingBrace: null,
  FullScreenMode: null,
  Connect: "⌘K",
  Disconnect: "⌃⇧K",
  ActivateInputArea: "⇥",
  NextCommand: "⌥↓",
  PreviousCommand: "⌥↑",
  RepeatLastCommand: "⌃R",
  Quit: "⌃⇧Q",
  CommandHistory: null,
  ClearCommandHistory: "⌃⇧D",
  DiscardQueuedCommands: null,
  PasteFile: "⌃⇧O",
  Start: "⌘↑",
  Pageup: "⇞",
  PageDown: "⇟",
  End: "⌘↓",
  LineUp: null,
  LineDown: null,
  FreezeOutput: null,
  Find: "⌘F",
  FindAgain: "⌘G",
  GoToURL: null,
  GoToBookmark: null,
  NoCommandEcho: null,
  ConfigureMudaddress: null,
  ConfigureNameAndPassword: null,
  ConfigureLogging: null,
  ConfigureNotes: null,
  ConfigureOutput: null,
  ConfigureCommands: null,
  ConfigureColours: null,
  ConfigureCustomColours: null,
  ConfigureMxpPueblo: null,
  ConfigureKeypad: "⌃⇧1",
  ConfigureTriggers: "⌃⇧8",
  Info: "⌃⇧I",
  ResetAllTimers: "⌃⇧T",
  "page:FindAgainBackwards": "⇧⌘G",
};

test("a Mac: each command's key text, written with the Mac's symbols", () => {
  for (const [id, text] of Object.entries(MAC_TEXT)) {
    assert.equal(menuKeyText(id as CommandId, "mac"), text, id);
  }
  // Every key shown on a Mac is in the Mac's symbols: no "Ctrl+", "Alt+" or "Cmd+" words.
  for (const c of COMMANDS) {
    const t = menuKeyText(c.id, "mac");
    if (t !== null) assert.ok(!/Ctrl|Alt|Shift|Cmd|\+/.test(t), c.id);
  }
});

test("a Mac: the Command keys run MUSHclient's commands, only when the command can be used", () => {
  assert.equal(commandForKey("Cmd+S", input(), "mac"), "Save");
  assert.equal(commandForKey("Cmd+S", input({ world: { state: "none" } }), "mac"), null);
  assert.equal(commandForKey("Cmd+G", input(), "mac"), "FindAgain");
  assert.equal(
    commandForKey("Shift+Cmd+G", input({ findAgain: true }), "mac"),
    "page:FindAgainBackwards",
  );
  assert.equal(commandForKey("Shift+Cmd+G", input(), "mac"), null, "nothing to find again");
  // With a search to repeat, Command+G always goes forwards (never the last direction).
  assert.equal(commandForKey("Cmd+G", input({ findAgain: true }), "mac"), "page:FindAgainForwards");
  assert.equal(commandForKey("Ctrl+G", input({ findAgain: true }), "other"), "Preferences");
  assert.equal(commandForKey("Shift+Ctrl+F", input({ findAgain: true }), "other"), "FindAgain");
  assert.equal(commandForKey("Cmd+,", input(), "mac"), "GlobalPreferences");
  assert.equal(commandForKey("Cmd+K", disconnected, "mac"), "Connect");
  assert.equal(commandForKey("Cmd+K", input(), "mac"), null, "Connect only while not connected");
  assert.equal(commandForKey("Cmd+Up", input(), "mac"), "Start");
  assert.equal(commandForKey("Cmd+Down", input(), "mac"), "End");
  assert.equal(commandForKey("Cmd+F", input(), "mac"), "Find");
  // MUSHclient's own keys that a Mac keeps still work.
  assert.equal(commandForKey("Ctrl+S", input(), "mac"), "Save");
  assert.equal(commandForKey("Shift+Ctrl+F", input(), "mac"), "FindAgain");
  assert.equal(commandForKey("Shift+Ctrl+K", input(), "mac"), "Connect_Or_Reconnect");
  assert.equal(commandForKey("Ctrl+G", input(), "mac"), "Preferences");
  assert.equal(commandForKey("Shift+Ctrl+F11", input(), "mac"), "DebugIncomingPackets");
  assert.equal(commandForKey("Ctrl+N", input(), "mac"), "New", "a Mac's browsers use Command+N");
  // The browser's editing keys are shown and left to the browser.
  for (const k of ["Cmd+Z", "Cmd+X", "Cmd+C", "Cmd+V", "Cmd+A", "Ctrl+Z", "Ctrl+A"]) {
    assert.equal(takesKey(k, "mac"), false, k);
    assert.equal(commandForKey(k, all, "mac"), null, k);
  }
  assert.equal(commandKeyShortcut("Undo", "mac"), null);
  // aria-keyshortcuts: every key taken, the one shown first.
  assert.equal(commandKeyShortcut("Save", "mac"), "Meta+S Control+S");
  assert.equal(commandKeyShortcut("FindAgain", "mac"), "Meta+G Shift+Control+F");
  assert.equal(commandKeyShortcut("Find", "mac"), "Meta+F");
  assert.equal(commandKeyShortcut("Start", "mac"), "Meta+ArrowUp");
  assert.equal(commandKeyShortcut("GlobalPreferences", "mac"), "Meta+,");
  assert.equal(commandKeyShortcut("page:FindAgainBackwards", "mac"), "Shift+Meta+G");
  // The table's keys are kept on a Mac.
  for (const a of TABLE_ACCELERATORS) assert.equal(takesKey(a.key, "mac"), true, a.key);
});

test("a Mac: Control+F, K, E, B, D and H are left to the text field, neither taken nor shown", () => {
  for (const k of ["Ctrl+F", "Ctrl+K", "Ctrl+E", "Ctrl+B", "Ctrl+D", "Ctrl+H"]) {
    assert.equal(takesKey(k, "mac"), false, k);
    assert.equal(commandForKey(k, all, "mac"), null, k);
    assert.equal(
      commandForKey(k, input({ connection: { state: "disconnected" } }), "mac"),
      null,
      k,
    );
    assert.ok(!commandKeys("mac").some((c) => c.keys.includes(k)), k);
  }
  for (const id of [
    "GoToMatchingBrace",
    "GoToBookmark",
    "DiscardQueuedCommands",
    "CommandHistory",
  ] as const) {
    assert.equal(menuKeyText(id, "mac"), null, id);
  }
});

test("a Mac: no Option+letter, Option+digit or Control+Option key is taken or shown", () => {
  for (const c of commandKeys("mac")) {
    for (const k of c.keys) {
      const mods = k.split("+").slice(0, -1);
      assert.ok(!(mods.includes("Ctrl") && mods.includes("Alt")), `${c.command} ${k}`);
      assert.ok(!/^(Shift\+)?Alt\+[A-Z0-9]$/.test(k), `${c.command} ${k}`);
    }
    assert.ok(!/⌃⌥/.test(c.text ?? ""), c.command);
  }
  const mods = ["Alt", "Shift+Alt", "Ctrl+Alt", "Shift+Ctrl+Alt"];
  const names = [...LETTERS_AND_DIGITS, "Space", "F11", "Enter", "Up"];
  for (const m of mods) {
    for (const n of names) {
      const k = `${m}+${n}`;
      if (m.includes("Ctrl") || /^[A-Z0-9]$/.test(n)) {
        assert.equal(commandForKey(k, all, "mac"), null, k);
        assert.equal(commandForKey(k, disconnected, "mac"), null, k);
      }
    }
  }
  for (const k of ["Alt+E", "Alt+I", "Alt+C", "Alt+5", "Shift+Alt+K"]) {
    assert.equal(typesCharacter(k, "mac"), true, k);
    assert.equal(typesCharacter(k, "other"), false, k);
  }
  assert.equal(typesCharacter("Alt+Enter", "mac"), false);
  assert.equal(typesCharacter("Ctrl+Alt+E", "mac"), false);
  assert.equal(leftAloneOnMac("Ctrl+Alt+F11"), true);
  assert.equal(leftAloneOnMac("Shift+Ctrl+Alt+P"), true);
  assert.equal(leftAloneOnMac("Shift+Ctrl+F11"), false);
  assert.equal(leftAloneOnMac("Alt+E"), true);
  assert.equal(leftAloneOnMac("Shift+Alt+5"), true);
  assert.equal(leftAloneOnMac("Alt+Enter"), false);
  // The menu bar's letters with Option, and the Alt+letter macros, are not a Mac's.
  assert.equal(altOpensMenus("mac"), false);
  const key = (code: string, alt = true) => ({
    code,
    key: "",
    shift: false,
    ctrl: false,
    alt,
    meta: false,
  });
  for (const l of "ABJKLMNOPQRSTUXYZ") {
    assert.equal(macroForKey(key(`Key${l}`), "mac"), null, l);
    assert.equal(macroForKey(key(`Key${l}`), "other"), `Alt+${l}`, l);
  }
  // The function-key macros stay.
  assert.equal(macroForKey(key("F2", false), "mac"), "F2");
});

test("reserved keys per platform: Windows and Linux as before; the Mac's own", () => {
  // Windows and Linux: unchanged.
  assert.deepEqual(RESERVED_KEYS.other, [
    "Ctrl+N",
    "Shift+Ctrl+N",
    "Ctrl+T",
    "Shift+Ctrl+T",
    "Ctrl+W",
    "Shift+Ctrl+W",
    "Ctrl+Tab",
    "Shift+Ctrl+Tab",
    "Ctrl+PageUp",
    "Ctrl+PageDown",
    "Alt+F4",
    "Alt+Tab",
    "Shift+Alt+Tab",
    "Ctrl+Esc",
    "Alt+Esc",
    "Alt+Space",
    "F11",
    "Snapshot",
  ]);
  // A Mac: Command keeps the browser's windows and tabs, so these reach the page.
  for (const k of ["Ctrl+N", "Shift+Ctrl+N", "Ctrl+T", "Shift+Ctrl+T", "Ctrl+W", "Alt+F4"]) {
    assert.equal(isReserved(k, "mac"), false, k);
    assert.equal(reachability(k, "mac"), null, k);
    assert.match(reachability(k, "other") ?? "", /reserve/, k);
  }
  for (const k of [
    "Ctrl+Up",
    "Ctrl+Down",
    "Ctrl+Left",
    "Ctrl+Right",
    "Ctrl+Space",
    "Ctrl+Alt+Space",
    "Ctrl+F1",
    "Ctrl+F2",
    "Ctrl+F8",
    "F11",
    "Ctrl+Tab",
  ]) {
    assert.equal(isReserved(k, "mac"), true, k);
    assert.match(reachability(k, "mac") ?? "", /^browsers or the system reserve this key/, k);
  }
  assert.equal(isReserved("Ctrl+F9", "mac"), false);
  assert.equal(isReserved("Alt+Enter", "mac"), false);
  // Option with a letter or a digit reaches the page: a script may bind it,
  // and the World panel's list of bound keys does not call it unpressable.
  for (const k of ["Alt+E", "Alt+J", "Alt+5", "Shift+Alt+K"]) {
    assert.equal(isReserved(k, "mac"), false, k);
    assert.equal(reachability(k, "mac"), null, k);
  }
  // The commands whose MUSHclient key is reserved on each platform.
  assert.deepEqual(reservedAccelerators(input()), ["New", "ResetAllTimers"]);
  const mac = reservedAccelerators(input(), "mac");
  for (const id of ["FlipToNotepad", "LineUp", "LineDown", "FreezeOutput"]) {
    assert.ok(mac.includes(id as CommandId), id);
  }
  assert.ok(!mac.includes("New"));
  // MUSHclient's Option+digit keys (Alt+4 for ConfigureNotes) are not reserved
  // on a Mac, but the client's own commands leave them to type a character.
  assert.ok(!mac.includes("ConfigureNotes"));
  assert.equal(menuKeyText("ConfigureNotes", "mac"), null);
  assert.equal(commandForKey("Alt+4", all, "mac"), null);
  assert.equal(commandForKey("Alt+4", all, "other"), "ConfigureNotes");
});

test("the word is reserved, not kept, in everything the player reads about keys", () => {
  const texts = [
    reachability("Ctrl+W", "other"),
    reachability("Ctrl+Up", "mac"),
    ...MACRO_NAMES.flatMap((n) => [macroKeyNote(n, "other"), macroKeyNote(n, "mac")]),
  ].filter((t): t is string => t !== null);
  for (const t of texts) assert.ok(!/\bkeep|\bkept/.test(t), t);
  assert.equal(reachability("Ctrl+W"), "browsers or the system reserve this key for themselves");
});

test("the Macros page on a Mac: keys in the Mac's symbols, notes from the Mac's reserved keys", () => {
  assert.equal(macroKeyLabel("F2+Shift", "mac"), "⇧F2");
  assert.equal(macroKeyLabel("F2+Ctrl", "mac"), "⌃F2");
  assert.equal(macroKeyLabel("Alt+A", "mac"), "⌥A");
  assert.equal(macroKeyLabel("north", "mac"), "north (command)");
  assert.equal(macroKeyLabel("F2+Shift", "other"), "Shift+F2");
  assert.equal(macroKeyNote("F11", "mac"), "reserved by the browser or the system");
  assert.equal(macroKeyNote("F2+Ctrl", "mac"), "reserved by the browser or the system");
  assert.equal(macroKeyNote("F9+Ctrl", "mac"), null);
  assert.equal(macroKeyNote("Alt+A", "mac"), "reserved by the browser or the system");
  assert.equal(macroKeyNote("F10", "mac"), null, "Firefox's menu bar key is not a Mac's");
  assert.equal(macroKeyNote("Alt+S", "mac"), "reserved by the browser or the system");
  // Windows and Linux: as before.
  assert.match(macroKeyNote("F10", "other") ?? "", /Firefox on Windows and Linux/);
  assert.equal(macroKeyNote("F2+Ctrl", "other"), null);
});

test("tooltips: MUSHclient's on Windows and Linux; on a Mac the key that works, or none", () => {
  const tips = (platform: "mac" | "other") =>
    Object.fromEntries(
      TOOLBARS.flatMap((b) => shownToolbar(b, input({ findAgain: true }), platform)).flatMap((e) =>
        e.kind === "button" ? [[e.command, e.tooltip]] : [],
      ),
    );
  const mac = tips("mac");
  const other = tips("other");
  assert.equal(other["Find"], "Find (Ctrl+F)");
  assert.equal(mac["Find"], "Find (⌘F)");
  assert.equal(other["FreezeOutput"], "Pause (Ctrl+Space)");
  assert.equal(mac["FreezeOutput"], "Pause", "Control+Space is a Mac's input-source key");
  assert.equal(mac["ConfigureNotes"], "Notes", "Option+4 types a character");
  assert.equal(mac["ConfigureCommands"], "Commands");
  assert.equal(mac["Preferences"], "World details (⌃G)");
  assert.equal(mac["LogSession"], "Log session (⌃⇧J)");
  assert.equal(mac["ConfigureTriggers"], "Triggers (⌃⇧8)");
  assert.equal(mac["page:FindAgainForwards"], "Find again forwards (⌃⇧F)");
  assert.equal(mac["page:FindAgainBackwards"], "Find again backwards");
  assert.equal(mac["Save"], "Save world");
  for (const [id, t] of Object.entries(mac)) {
    assert.ok(!/Ctrl|Alt\+|Shift\+/.test(t), id);
  }
});

test("the stop key: Control+. anywhere; on a Mac Command+. where the command keys are taken", () => {
  const k = (mods: string) => ({
    key: ".",
    ctrl: mods.includes("c"),
    alt: mods.includes("a"),
    shift: mods.includes("s"),
    meta: mods.includes("m"),
  });
  for (const platform of ["mac", "other"] as const) {
    assert.equal(stopsScript(k("c"), platform, false), true, platform);
    assert.equal(stopsScript(k("c"), platform, true), true, platform);
    assert.equal(stopsScript(k("ca"), platform, true), false, platform);
    assert.equal(stopsScript(k("cs"), platform, true), false, platform);
  }
  assert.equal(stopsScript(k("m"), "mac", true), true);
  assert.equal(
    stopsScript(k("m"), "mac", false),
    false,
    "not in a dialog, an editor or the find bar",
  );
  assert.equal(stopsScript(k("m"), "other", true), false);
  assert.equal(stopsScript(k("cm"), "mac", true), false);
  assert.equal(stopsScript({ ...k("m"), key: "," }, "mac", true), false);
});

function memory(value: string | null = null): ChoiceStore & { value: string | null } {
  const store = {
    value,
    get: () => store.value,
    set: (v: string | null) => {
      store.value = v;
    },
  };
  return store;
}

function target(): LeaveTarget & { listeners: ((e: Event) => void)[] } {
  const t = {
    listeners: [] as ((e: Event) => void)[],
    addEventListener: (_: "beforeunload", l: (e: Event) => void) => {
      t.listeners.push(l);
    },
    removeEventListener: (_: "beforeunload", l: (e: Event) => void) => {
      t.listeners = t.listeners.filter((x) => x !== l);
    },
  };
  return t;
}

test("asking before leaving the page: on by default, kept under its own key, active only while connected", () => {
  assert.equal(ASK_BEFORE_LEAVING_LABEL, "Ask before leaving this page while connected");
  const keys = [
    ASK_BEFORE_LEAVING_KEY,
    ALIASES_UTF8_KEY,
    DOWNLOAD_LOG_KEY,
    HIDE_TYPING_KEY,
    KEEP_AWAKE_KEY,
    SHOW_DEBUG_LOG_KEY,
    SHOW_STATUS_BAR_KEY,
    SHOW_TOOLBAR_KEY,
    SHOW_WORLD_TOOLBAR_KEY,
  ];
  assert.equal(new Set(keys).size, keys.length);
  assert.match(ASK_BEFORE_LEAVING_KEY, /^webmush\./);
  const store = memory();
  const t = target();
  const q = new LeaveQuestion(t, store);
  assert.equal(q.on, true, "on by default");
  assert.equal(q.active, false, "not connected: no listener");
  assert.equal(t.listeners.length, 0);
  q.connected(true);
  assert.equal(q.active, true);
  assert.equal(t.listeners.length, 1);
  q.connected(true);
  assert.equal(t.listeners.length, 1, "added once");
  // The listener asks the browser to confirm.
  let prevented = false;
  const e = {
    preventDefault: () => {
      prevented = true;
    },
    returnValue: undefined as unknown,
  } as unknown as Event & { returnValue: unknown };
  t.listeners[0]?.(e);
  assert.equal(prevented, true);
  assert.equal(e.returnValue, true);
  // Off: no listener, and the choice is kept.
  q.set(false);
  assert.equal(q.active, false);
  assert.equal(t.listeners.length, 0);
  assert.equal(store.value, OFF);
  assert.equal(new LeaveQuestion(target(), store).on, false, "kept as off");
  q.set(true);
  assert.equal(store.value, null);
  assert.equal(t.listeners.length, 1);
  q.connected(false);
  assert.equal(t.listeners.length, 0, "disconnected: no listener");
  // No storage: on.
  assert.equal(new LeaveQuestion(target(), null).on, true);
});
