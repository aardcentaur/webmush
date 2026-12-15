// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The menu bar against MUSHclient's own (its labels and accelerators, in
// order, written out below from its resources), which items are present,
// disabled and ticked for the page's state, separators tidied once absent
// items go, and mnemonics.

import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMANDS } from "./commands.ts";
import type { CommandId } from "./commands.ts";
import type { MenuEntry, ShownEntry } from "./menus.ts";
import {
  absentReason,
  COMMAND_RULES,
  itemLabel,
  MENU_BAR,
  menuCommands,
  menuItemState,
  parseLabel,
  shownMenuBar,
  tidySeparators,
} from "./menus.ts";
import { BASE, input } from "./menufakes.test.ts";

// MUSHclient's world window menu: "#" a menu, ">" a submenu and "<" its end,
// "-" a separator, otherwise an item's label and, after a tab, its key.
const RC_MENU: readonly string[] = [
  "#&File",
  "&New World...\tCtrl+N",
  "&Open World...\tCtrl+O",
  "Open Worlds In Startup List\tCtrl+Alt+O",
  "&Close World",
  "&Import...\tCtrl+Alt+I",
  "Pl&ugins...\tShift+Ctrl+P",
  "Plugin Wizard...\tShift+Ctrl+Alt+P",
  "&Save World Details\tCtrl+S",
  "Save World Details &As...",
  "Save Selection...",
  "-",
  "&Print...\tCtrl+P",
  "Print Se&tup...",
  "-",
  "&Global Preferences...\tCtrl+Alt+G",
  "&Log Session...\tShift+Ctrl+J",
  "&Reload Defaults\tCtrl+Alt+R",
  "&World Properties...\tAlt+Enter",
  "Windows Socket Info...",
  "-",
  "Recent File",
  "-",
  "E&xit",
  "#&Edit",
  "&Undo\tCtrl+Z",
  "-",
  "Cu&t\tCtrl+X",
  "&Copy\tCtrl+C",
  "Copy as HTML\tCtrl+Alt+C",
  "&Paste\tCtrl+V",
  "-",
  "Paste To &World...\tShift+Ctrl+V",
  "Recall Last Word\tCtrl+Backspace",
  "-",
  "Select &All\tCtrl+A",
  "Sp&ell Check\tCtrl+J",
  "-",
  "&Generate Character Name...\tCtrl+Alt+N",
  "&Reload Names File...",
  "Generate Unique &ID...",
  "-",
  "&Notepad\tCtrl+Alt+W",
  "&Flip To Notepad\tCtrl+Alt+Space",
  "-",
  "Colour Picker\tCtrl+Alt+P",
  "Debug Packets\tCtrl+Alt+F11",
  "-",
  "Go To &Matching Brace\tCtrl+E",
  "Select To Matching &Brace\tShift+Ctrl+E",
  "-",
  "Convert Clipboard Forum Codes\tShift+Ctrl+Alt+Q",
  "#&View",
  "&Toolbar",
  "&World Toolbar",
  "&Activity Toolbar",
  "&Status Bar",
  "&Info Bar",
  "-",
  "&Reset Toolbar Locations",
  "Always &On Top",
  "&Full Screen Mode\tCtrl+Alt+F",
  "#&Connection",
  "&Quick Connect...\tCtrl+Alt+Shift+K",
  "-",
  "&Connect\tCtrl+K",
  "&Disconnect\tShift+Ctrl+K",
  "-",
  "&Auto Connect",
  "&Reconnect On Disconnect",
  "-",
  "Connect To All Open &Worlds\tCtrl+Alt+K",
  "Connect To Worlds &In Startup List",
  "#&Input",
  "Activate &Input Area\tTab",
  "-",
  "&Next Command\tAlt+Down",
  "&Previous Command\tAlt+Up",
  "&Repeat Last Command\tCtrl+R",
  "&Quit From This World...\tShift+Ctrl+Q",
  "-",
  "Command &History...\tCtrl+H",
  "&Clear Command History...\tShift+Ctrl+D",
  "&Discard Queued Commands\tCtrl+D",
  "-",
  "&Auto Say\tShift+Ctrl+A",
  "&Send File...\tShift+Ctrl+O",
  "Global Change...\tShift+Ctrl+G",
  "&Key Name...",
  "#&Display",
  "&Start\tCtrl+Home",
  "Page &Up\tPageUp",
  "Page &Down\tPageDown",
  "&End\tCtrl+End",
  "Line Up\tCtrl+Up",
  "Line Down\tCtrl+Down",
  "-",
  "&Activity List\tShift+Ctrl+L",
  "Pause &Output\tCtrl+Space",
  "-",
  "&Find...\tCtrl+F",
  "Find Again\tShift+Ctrl+F",
  "&Recall Text...\tCtrl+U",
  "Go To Line...\tCtrl+Alt+L",
  "-",
  "Go To URL...\tCtrl+Alt+J",
  "Send Mail To...",
  "-",
  "Clear Output Buffer...\tShift+Ctrl+C",
  "Stop Sound Playing\tCtrl+Alt+B",
  "-",
  "&Bookmark Selection\tShift+Ctrl+B",
  "&Go To Bookmark\tCtrl+B",
  "&Highlight Word...\tCtrl+Alt+H",
  "&Multi-Line Trigger...",
  "&Text Attributes...\tCtrl+Alt+A",
  "-",
  "No Command Echo\tCtrl+Alt+E",
  "#&Game",
  ">&Configure",
  "All &Configuration...\tAlt+Enter",
  "-",
  "MUD Name/IP address...\tAlt+1",
  "Connecting...\tAlt+2",
  "Chat...\tAlt+7",
  "Logging...\tAlt+3",
  "Notes...\tAlt+4",
  "-",
  "Output...\tAlt+5",
  "MXP / Pueblo...\tCtrl+Alt+U",
  "ANSI Colours...\tAlt+6",
  "Custom Colours...\tAlt+8",
  "Printing...\tAlt+9",
  "-",
  "Commands...\tAlt+0",
  "Keypad...\tShift+Ctrl+1",
  "Macros...\tShift+Ctrl+2",
  "Auto say...\tShift+Ctrl+3",
  "-",
  "Paste to world...\tShift+Ctrl+4",
  "Send file...\tShift+Ctrl+5",
  "-",
  "Scripting...\tShift+Ctrl+6",
  "Variables...\tShift+Ctrl+7",
  "-",
  "Timers...\tShift+Ctrl+0",
  "Triggers...\tShift+Ctrl+8",
  "Aliases...\tShift+Ctrl+9",
  "-",
  "Info...\tShift+Ctrl+I",
  "<",
  "Chat Sessions\tCtrl+Alt+Shift+C",
  "Wrap &Output",
  "-",
  "Test &Trigger...\tShift+Ctrl+F12",
  "-",
  "Minimize &Program\tCtrl+M",
  "-",
  "&Immediate...\tCtrl+I",
  "&Edit Script File...\tShift+Ctrl+H",
  "&Reload Script File\tShift+Ctrl+R",
  "Tr&ace\tCtrl+Alt+T",
  "-",
  "Reset All Timers\tShift+Ctrl+T",
  "-",
  "&Send To All Worlds...\tCtrl+Alt+S",
  "&Mapper\tCtrl+Alt+M",
  "&Do Mapper Special...\tCtrl+Alt+D",
  "Add Mapper Comment...\tCtrl+Alt+Shift+D",
  "#&Window",
  "&New Window",
  "&Cascade",
  "&Tile Horizontally",
  "Tile Vertically",
  "&Arrange Icons",
  "&Minimize\tShift+Ctrl+M",
  "Close A&ll Notepad Windows",
  "Maximize",
  "Restore",
  "#&Help",
  "&Tip Of The Day...",
  "-",
  "&Getting Started...",
  "-",
  "&Contents",
  "&Index",
  "&Using Help",
  "-",
  "&Bug Reports...",
  "&Documentation Web Page...",
  "&Forum...\tShift+Ctrl+Alt+F",
  "Functions &List...\tShift+Ctrl+Alt+L",
  "Fu&nctions Web Page ...\tShift+Ctrl+Alt+U",
  "&MUD Lists...",
  "MUSHclient &Web Page...\tShift+Ctrl+Alt+W",
  "&Plugins List...",
  "Regular &Expressions Web Page...",
  "-",
  "&About MUSHclient...",
];

/** The menu bar flattened as RC_MENU writes it. */
function flatten(): string[] {
  const out: string[] = [];
  const walk = (entries: readonly MenuEntry[]): void => {
    for (const e of entries) {
      if (e.kind === "separator") out.push("-");
      else if (e.kind === "submenu") {
        out.push(`>${e.label}`);
        walk(e.entries);
        out.push("<");
      } else {
        const c = COMMANDS.find((x) => x.id === e.command);
        const key = c?.accelerator ?? null;
        out.push(itemLabel(e) + (key === null ? "" : `\t${key}`));
      }
    }
  };
  for (const m of MENU_BAR) {
    out.push(`#${m.label}`);
    walk(m.entries);
  }
  return out;
}

test("the menu bar is MUSHclient's, in its order, with its words, and Export..., Files... and Debug Log", () => {
  const all = flatten();
  // This client's own items follow Import... in the File menu, Export... then Files....
  const own = all.indexOf("&Export...");
  assert.equal(all[own - 1], "&Import...\tCtrl+Alt+I");
  assert.equal(all[own + 1], "&Files...");
  assert.equal(all[own + 2], "Pl&ugins...\tShift+Ctrl+P");
  // And Debug Log follows Info Bar in the View menu, with View's other items that show or hide.
  const log = all.indexOf("&Debug Log");
  assert.equal(all[log - 1], "&Info Bar");
  assert.equal(all[log + 1], "-");
  const got = all.filter((_, i) => i !== own && i !== own + 1 && i !== log);
  assert.equal(got.length, RC_MENU.length);
  const differ = got.flatMap((g, i) => (g === RC_MENU[i] ? [] : [[RC_MENU[i], g]]));
  // The one other departure: Help's last item opens this client's About box.
  assert.deepEqual(differ, [["&About MUSHclient...", "&About..."]]);
});

test("every command has a rule, and every menu item names a command", () => {
  for (const c of COMMANDS) assert.ok(COMMAND_RULES[c.id] !== undefined, c.id);
  for (const id of menuCommands())
    assert.ok(
      COMMANDS.some((c) => c.id === id),
      id,
    );
});

/** Each menu item as "Menu/Item" (or "Menu/Submenu/Item"), by its text. */
function items(): { path: string; id: CommandId }[] {
  const out: { path: string; id: CommandId }[] = [];
  const walk = (entries: readonly MenuEntry[], at: string): void => {
    for (const e of entries) {
      if (e.kind === "submenu") walk(e.entries, `${at}/${parseLabel(e.label).text}`);
      else if (e.kind === "item") {
        out.push({ path: `${at}/${parseLabel(itemLabel(e)).text}`, id: e.command });
      }
    }
  };
  for (const m of MENU_BAR) walk(m.entries, parseLabel(m.label).text);
  return out;
}

const ALWAYS_DISABLED = [
  "File/Plugin Wizard...",
  "File/Reload Defaults",
  "Edit/Copy as HTML",
  "Edit/Recall Last Word",
  "Edit/Generate Character Name...",
  "Edit/Reload Names File...",
  "Edit/Generate Unique ID...",
  "Edit/Colour Picker",
  "Edit/Go To Matching Brace",
  "Edit/Select To Matching Brace",
  "Edit/Convert Clipboard Forum Codes",
  "Connection/Auto Connect",
  "Connection/Reconnect On Disconnect",
  "Input/Command History...",
  "Input/Discard Queued Commands",
  "Input/Auto Say",
  "Input/Global Change...",
  "Input/Key Name...",
  "Display/Recall Text...",
  "Display/Go To Line...",
  "Display/Clear Output Buffer...",
  "Display/Stop Sound Playing",
  "Display/Bookmark Selection",
  "Display/Go To Bookmark",
  "Display/Highlight Word...",
  "Display/Multi-Line Trigger...",
  "Display/Text Attributes...",
  "Game/Test Trigger...",
  "Game/Immediate...",
  "Game/Edit Script File...",
  "Game/Reload Script File",
  "Game/Trace",
  "Game/Reset All Timers",
  "Window/Close All Notepad Windows",
  "Help/Functions List...",
];

const ABSENT = [
  "File/Open Worlds In Startup List",
  "File/Print...",
  "File/Print Setup...",
  "File/Windows Socket Info...",
  "File/Recent File",
  "File/Exit",
  "Edit/Spell Check",
  "View/Activity Toolbar",
  "View/Always On Top",
  "Connection/Quick Connect...",
  "Connection/Connect To All Open Worlds",
  "Connection/Connect To Worlds In Startup List",
  "Display/Activity List",
  "Game/Configure/Chat...",
  "Game/Configure/Printing...",
  "Game/Chat Sessions",
  "Game/Minimize Program",
  "Game/Send To All Worlds...",
  "Game/Mapper",
  "Game/Do Mapper Special...",
  "Game/Add Mapper Comment...",
  "Window/New Window",
  "Window/Cascade",
  "Window/Tile Horizontally",
  "Window/Tile Vertically",
  "Window/Arrange Icons",
  "Window/Minimize",
  "Window/Maximize",
  "Window/Restore",
  "Help/Tip Of The Day...",
  "Help/Getting Started...",
  "Help/Contents",
  "Help/Index",
  "Help/Using Help",
  "Help/Bug Reports...",
  "Help/Documentation Web Page...",
  "Help/Forum...",
  "Help/Functions Web Page ...",
  "Help/MUD Lists...",
  "Help/MUSHclient Web Page...",
  "Help/Plugins List...",
  "Help/Regular Expressions Web Page...",
];

const MANY_ONLY = ["File/New World...", "File/Open World...", "File/Close World"];

test("the items always disabled are exactly those not built yet", () => {
  const got = items()
    .filter((i) => {
      const r = COMMAND_RULES[i.id];
      return r.absent === undefined && r.enabled === "never";
    })
    .map((i) => i.path);
  assert.deepEqual(got, ALWAYS_DISABLED);
  // Disabled whatever the state, though present.
  for (const i of items()) {
    if (!ALWAYS_DISABLED.includes(i.path)) continue;
    const s = menuItemState(i.id, input({ outputSelection: true, inputSelection: true }));
    assert.deepEqual([s.present, s.enabled], [true, false], i.path);
  }
});

test("the absent items, each with a reason; New, Open and Close World only with many worlds", () => {
  const absent = (mode: "many" | "single"): string[] =>
    items()
      .filter((i) => !menuItemState(i.id, input({ mode })).present)
      .map((i) => i.path);
  assert.deepEqual(absent("many"), ABSENT);
  assert.deepEqual(
    absent("single"),
    items()
      .map((i) => i.path)
      .filter((p) => ABSENT.includes(p) || MANY_ONLY.includes(p)),
  );
  for (const i of items()) {
    const reason = absentReason(i.id, input({ mode: "single" }));
    if (ABSENT.includes(i.path) || MANY_ONLY.includes(i.path)) {
      assert.ok(reason !== null && reason.length > 0, i.path);
    } else assert.equal(reason, null, i.path);
  }
  // Nowhere in the menu as shown in a client for one MUD.
  const shown = JSON.stringify(shownMenuBar(input({ mode: "single" })));
  for (const id of ["New", "Open", "Close"]) assert.ok(!shown.includes(`"command":"${id}"`), id);
  assert.ok(JSON.stringify(shownMenuBar(BASE)).includes(`"command":"New"`));
});

test("the wired items: enabled by the page's state", () => {
  const none = { state: "none" } as const;
  const disconnected = { state: "disconnected" } as const;
  const connecting = { state: "connecting" } as const;
  const e = (id: CommandId, changes: Parameters<typeof input>[0] = {}): boolean =>
    menuItemState(id, input(changes)).enabled;
  // No world: only what needs none.
  const noWorld = { world: none, connection: disconnected };
  for (const id of [
    "Import",
    "GlobalPreferences",
    "NotesWorkArea",
    "InfoBar",
    "New",
    "Open",
  ] as const) {
    assert.equal(e(id, noWorld), true, id);
  }
  for (const id of ["ViewToolbar", "ViewWorldToolbar", "ViewStatusbar", "ResetToolbars"] as const) {
    assert.equal(e(id, noWorld), true, id);
  }
  for (const id of ["FullScreenMode", "Find", "About"] as const) assert.equal(e(id, noWorld), true);
  for (const id of [
    "Close",
    "Plugins",
    "Save",
    "SaveAs",
    "Preferences",
    "SelectAll",
    "DebugIncomingPackets",
    "ActivateInputArea",
    "ClearCommandHistory",
    "Start",
    "Pageup",
    "PageDown",
    "End",
    "LineUp",
    "LineDown",
    "FreezeOutput",
    "ConfigureMacros",
    "ConfigureVariables",
    "ConfigureTimers",
    "ConfigureTriggers",
    "ConfigureAliases",
    "ConfigureCommands",
    "ConfigureKeypad",
    "ConfigureMudaddress",
    "ConfigureNameAndPassword",
    "ConfigureLogging",
    "ConfigureNotes",
    "ConfigureOutput",
    "ConfigureMxpPueblo",
    "ConfigureColours",
    "ConfigureCustomColours",
    "ConfigureAutosay",
    "ConfigurePasteToWorld",
    "ConfigureSendFile",
    "ConfigureScripting",
    "Info",
    "Undo",
    "Paste",
    "Connect",
  ] as const) {
    assert.equal(e(id, noWorld), false, id);
    assert.equal(e(id, { connection: disconnected }), true, id);
  }
  // The engine not ready.
  for (const id of ["Import", "NotesWorkArea", "InfoBar", "New", "Open"] as const) {
    assert.equal(e(id, { ready: false, ...noWorld }), false, id);
  }
  // Connect and Disconnect.
  assert.equal(e("Connect", { connection: disconnected }), true);
  assert.equal(e("Connect", { connection: connecting }), false);
  assert.equal(e("Connect"), false);
  assert.equal(e("Disconnect", { connection: disconnected }), false);
  assert.equal(e("Disconnect", { connection: connecting }), true);
  assert.equal(e("Disconnect"), true);
  // Needing the connection.
  for (const id of ["PasteToMush", "PasteFile", "Quit"] as const) {
    assert.equal(e(id), true, id);
    assert.equal(e(id, { connection: connecting }), false, id);
  }
  // Masked: nothing that would read or recall into the line.
  for (const id of [
    "Undo",
    "Paste",
    "PasteToMush",
    "PasteFile",
    "NextCommand",
    "PreviousCommand",
    "RepeatLastCommand",
  ] as const) {
    assert.equal(e(id), true, id);
    assert.equal(e(id, { masked: true }), false, id);
  }
  assert.equal(e("Quit", { masked: true }), true);
  // Selections.
  assert.equal(e("Cut"), false);
  assert.equal(e("Cut", { inputSelection: true }), true);
  assert.equal(e("Cut", { inputSelection: true, masked: true }), false);
  assert.equal(e("Cut", { outputSelection: true }), false);
  assert.equal(e("Copy"), false);
  assert.equal(e("Copy", { outputSelection: true }), true);
  assert.equal(e("Copy", { inputSelection: true }), true);
  assert.equal(e("Copy", { inputSelection: true, masked: true }), false);
  // The output's selection is copied whatever the input line holds.
  assert.equal(e("Copy", { outputSelection: true, masked: true }), true);
  for (const id of ["SaveSelection", "GoToURL", "SendMailTo"] as const) {
    assert.equal(e(id), false, id);
    assert.equal(e(id, { outputSelection: true }), true, id);
  }
  assert.equal(e("SaveSelection", { outputSelection: true, ...noWorld }), false);
  // Notepads and find.
  assert.equal(e("FlipToNotepad"), false);
  assert.equal(e("FlipToNotepad", { notepad: true }), true);
  // Find Again is always enabled, as in MUSHclient: with nothing to find again it opens Find.
  assert.equal(e("FindAgain"), true);
  assert.equal(e("FindAgain", { findAgain: true, ...noWorld }), true);
  // Repeat Last Command and Clear Command History need a command in the history.
  for (const id of ["RepeatLastCommand", "ClearCommandHistory"] as const) {
    assert.equal(e(id), true, id);
    assert.equal(e(id, { history: false }), false, id);
  }
});

test("ticks follow the state, and items without one have none", () => {
  const c = (id: CommandId, changes: Parameters<typeof input>[0] = {}): boolean | null =>
    menuItemState(id, input(changes)).checked;
  assert.equal(c("DebugIncomingPackets"), false);
  assert.equal(c("DebugIncomingPackets", { debugPackets: true }), true);
  assert.equal(c("ViewToolbar"), true);
  assert.equal(c("ViewToolbar", { toolbar: false }), false);
  assert.equal(c("ViewWorldToolbar", { worldToolbar: false }), false);
  assert.equal(c("ViewStatusbar", { statusBar: false }), false);
  assert.equal(c("page:DebugLog"), false, "hidden by default");
  assert.equal(c("page:DebugLog", { debugLog: true }), true);
  assert.equal(c("InfoBar"), false);
  assert.equal(c("InfoBar", { infoBar: true }), true);
  assert.equal(c("FullScreenMode"), false);
  assert.equal(c("FullScreenMode", { fullScreen: true }), true);
  assert.equal(c("FreezeOutput"), false);
  assert.equal(c("FreezeOutput", { frozen: true }), true);
  assert.equal(c("LogSession"), false);
  assert.equal(c("LogSession", { logOpen: true }), true);
  assert.equal(c("WrapOutput"), true);
  assert.equal(c("WrapOutput", { wrap: false }), false);
  assert.equal(c("NoCommandEcho"), false);
  assert.equal(c("NoCommandEcho", { noCommandEcho: true }), true);
  const ticked = new Set([
    "LogSession",
    "WrapOutput",
    "NoCommandEcho",
    "DebugIncomingPackets",
    "ViewToolbar",
    "ViewWorldToolbar",
    "ViewStatusbar",
    "page:DebugLog",
    "InfoBar",
    "FullScreenMode",
    "FreezeOutput",
  ]);
  for (const i of items()) {
    if (ticked.has(i.id)) continue;
    assert.equal(c(i.id), null, i.path);
  }
});

test("separators: none at either end, never two together", () => {
  const s = { kind: "separator" } as const;
  const a = { kind: "item", id: "a" } as const;
  const b = { kind: "item", id: "b" } as const;
  assert.deepEqual(tidySeparators([s, a, s, s, b, s]), [a, s, b]);
  assert.deepEqual(tidySeparators([s, s]), []);
  assert.deepEqual(tidySeparators([a, b]), [a, b]);
  const check = (entries: readonly ShownEntry[], where: string): void => {
    assert.notEqual(entries[0]?.kind, "separator", where);
    assert.notEqual(entries[entries.length - 1]?.kind, "separator", where);
    entries.forEach((e, i) => {
      if (e.kind === "separator") assert.notEqual(entries[i + 1]?.kind, "separator", where);
      if (e.kind === "submenu") check(e.entries, `${where}/${e.text}`);
    });
  };
  for (const mode of ["many", "single"] as const) {
    for (const m of shownMenuBar(input({ mode }))) check(m.entries, m.text);
  }
  // Help keeps one item past the absent ones; Window keeps one.
  const help = shownMenuBar(BASE).find((m) => m.text === "Help");
  assert.deepEqual(
    help?.entries.map((e) => (e.kind === "separator" ? "-" : e.text)),
    ["Functions List...", "-", "About..."],
  );
  const win = shownMenuBar(BASE).find((m) => m.text === "Window");
  assert.deepEqual(
    win?.entries.map((e) => (e.kind === "separator" ? "-" : e.text)),
    ["Close All Notepad Windows"],
  );
});

test("labels: the mnemonic marker, a literal ampersand", () => {
  assert.deepEqual(parseLabel("&File"), { text: "File", mnemonic: "f", index: 0 });
  assert.deepEqual(parseLabel("Pl&ugins..."), { text: "Plugins...", mnemonic: "u", index: 2 });
  assert.deepEqual(parseLabel("Salt && &Pepper"), {
    text: "Salt & Pepper",
    mnemonic: "p",
    index: 7,
  });
  assert.deepEqual(parseLabel("Save Selection..."), {
    text: "Save Selection...",
    mnemonic: null,
    index: -1,
  });
  assert.deepEqual(parseLabel("A&b&c"), { text: "Abc", mnemonic: "b", index: 1 });
  assert.deepEqual(parseLabel("end&"), { text: "end", mnemonic: null, index: -1 });
});

test("mnemonics are unique within each menu among the items shown, and across the bar", () => {
  const unique = (list: (string | null)[], where: string): void => {
    const marked = list.filter((m): m is string => m !== null);
    assert.equal(new Set(marked).size, marked.length, where);
  };
  for (const mode of ["many", "single"] as const) {
    const bar = shownMenuBar(input({ mode }));
    unique(
      bar.map((m) => m.mnemonic),
      "the bar",
    );
    const walk = (entries: readonly ShownEntry[], where: string): void => {
      unique(
        entries.map((e) => (e.kind === "separator" ? null : e.mnemonic)),
        where,
      );
      for (const e of entries) if (e.kind === "submenu") walk(e.entries, `${where}/${e.text}`);
    };
    for (const m of bar) walk(m.entries, m.text);
  }
});

test("an item as shown carries its words and state", () => {
  const file = shownMenuBar(input({ connection: { state: "disconnected" } }))[0];
  const save = file?.entries.find((e) => e.kind === "item" && e.command === "Save");
  assert.deepEqual(save, {
    kind: "item",
    command: "Save",
    label: "&Save World Details",
    text: "Save World Details",
    mnemonic: "s",
    accelerator: "Ctrl+S",
    status: "Save the active world details",
    enabled: true,
    checked: null,
  });
  const game = shownMenuBar(BASE).find((m) => m.text === "Game");
  const configure = game?.entries[0];
  assert.equal(configure?.kind, "submenu");
  if (configure?.kind !== "submenu") return;
  const all = configure.entries[0];
  assert.equal(all?.kind === "item" ? all.label : "", "All &Configuration...");
  assert.equal(all?.kind === "item" ? all.command : "", "Preferences");
});
