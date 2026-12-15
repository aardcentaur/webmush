// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The store's world functions: GetGlobalOption and GetGlobalOptionList
// against the names and values a fresh MUSHclient install reported on
// Windows; ChangeDir and the current folder (GetInfo 68) on the store.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LuaTable } from "../api/vm.ts";
import type { WorldArg, WorldContext, WorldRegistry, WorldReturn } from "../api/world.ts";
import { GLOBAL_OPTIONS, globalOption, globalOptionNames } from "./global-options.ts";
import {
  changeDir,
  createStorageRegistry,
  STORAGE_REGISTRY,
  STORAGE_SESSION_FUNCTIONS,
  STORAGE_STATIC_FUNCTIONS,
  workingFolder,
} from "./registry.ts";
import { bytes, err, memoryStore, ok, read, str, write } from "./support.test.ts";

const CTX = {} as WorldContext;

function call(reg: WorldRegistry, name: string, ...args: WorldArg[]): WorldReturn {
  const e = reg.functions[`world.${name}`];
  if (e === undefined || e.status !== "done") throw new Error(`${name} is not done`);
  return e.implementation(CTX, args);
}

/** The names and values a fresh install of MUSHclient (the Aardwolf build)
 * reported on Windows, where it reported the value itself (text values that
 * the recording kept only as a length are checked by length). */
const RECORDED: Record<string, number | string | { len: number }> = {
  ActivityButtonBarStyle: 0,
  ActivityWindowRefreshInterval: 15,
  ActivityWindowRefreshType: 2,
  AllTypingToCommandWindow: 1,
  AllowLoadingDlls: 1,
  AlwaysOnTop: 0,
  AppendToLogFiles: 0,
  AsciiArtFont: "fonts\\standard.flf",
  AsciiArtLayout: 0,
  AutoConnectWorlds: 0,
  AutoExpandConfig: 1,
  AutoLogWorld: 0,
  BleedBackground: 0,
  ColourGradientConfig: 1,
  ConfirmBeforeClosingMXPdebug: 0,
  ConfirmBeforeClosingMushclient: 0,
  ConfirmBeforeClosingWorld: 1,
  ConfirmBeforeSavingVariables: 1,
  ConfirmLogFileClose: 1,
  DefaultAliasesFile: { len: 0 },
  DefaultColoursFile: { len: 0 },
  DefaultInputFont: "Courier New",
  DefaultInputFontHeight: 9,
  "DefaultInputFontItalic ": 0,
  DefaultInputFontWeight: 400,
  DefaultLogFileDirectory: ".\\logs\\",
  DefaultMacrosFile: { len: 0 },
  DefaultNameGenerationFile: { len: 9 },
  DefaultOutputFont: "FixedSys",
  DefaultOutputFontHeight: 9,
  DefaultTimersFile: { len: 0 },
  DefaultTriggersFile: { len: 0 },
  DefaultWorldFileDirectory: ".\\worlds\\",
  DisableKeyboardMenuActivation: 0,
  EnableSpellCheck: 0,
  ErrorNotificationToOutputWindow: 1,
  F1macro: 0,
  FixedFontForEditing: 1,
  FixedPitchFont: "Courier",
  FixedPitchFontSize: 9,
  FlatToolbars: 1,
  "Icon Placement": 0,
  Locale: "EN",
  LuaScript: { len: 127 },
  NotepadBackColour: 0,
  NotepadQuoteString: { len: 2 },
  NotepadTextColour: 0,
  NotepadWordWrap: 1,
  NotifyIfCannotConnect: 1,
  NotifyOnDisconnect: 1,
  OpenActivityWindow: 0,
  OpenWorldsMaximised: 1,
  ParenMatchFlags: 97,
  PluginList: { len: 0 },
  PluginsDirectory: ".\\worlds\\plugins\\",
  PrinterFont: "Courier New",
  PrinterFontSize: 10,
  PrinterLeftMargin: 15,
  PrinterLinesPerPage: 60,
  PrinterTopMargin: 15,
  ReconnectOnLinkFailure: 0,
  RegexpMatchEmpty: 1,
  ShowGridLinesInListViews: 1,
  SmoothScrolling: 0,
  SmootherScrolling: 0,
  StateFilesDirectory: ".\\worlds\\plugins\\state\\",
  TabInsertsTabInMultiLineDialogs: 0,
  TimerInterval: 0,
  "Tray Icon": 0,
  TrayIconFileName: { len: 0 },
  TriggerRemoveCheck: 1,
  WindowTabsStyle: 0,
  WordDelimiters: { len: 8 },
  WordDelimitersDblClick: { len: 8 },
  WorldList: { len: 21 },
};

/** Where WebMUSH answers differently from that install, on purpose. */
const DIFFERS = new Set(["AllowLoadingDlls", "WorldList"]);

test("GetGlobalOptionList: the 75 names Windows listed, numeric ones first in MUSHclient's order", () => {
  const names = globalOptionNames();
  assert.equal(names.length, 75);
  assert.deepEqual([...names].sort(), Object.keys(RECORDED).sort());
  assert.equal(names[0], "AllTypingToCommandWindow");
  assert.equal(names[52], "AsciiArtFont");
  assert.equal(names[74], "FixedPitchFont");
  const t = call(STORAGE_REGISTRY, "GetGlobalOptionList") as LuaTable;
  assert.equal(t.kind, "table");
  assert.deepEqual(
    t.array.map((v) => str(v as Uint8Array)),
    names,
  );
});

test("GetGlobalOption: each value as Windows reported it, except the two WebMUSH answers itself", () => {
  for (const o of GLOBAL_OPTIONS) {
    const want = RECORDED[o.name]!;
    const got = call(STORAGE_REGISTRY, "GetGlobalOption", bytes(o.name));
    if (DIFFERS.has(o.name)) continue;
    if (typeof want === "object") {
      assert.equal(typeof got, "string", o.name);
      assert.equal((got as string).length, want.len, o.name);
    } else {
      assert.equal(got, want, o.name);
    }
  }
  assert.equal(globalOption("AllowLoadingDlls"), 0);
  assert.equal(globalOption("WorldList"), "");
  assert.equal(
    globalOption("LuaScript"),
    GLOBAL_OPTIONS.find((o) => o.name === "LuaScript")!.value,
  );
});

test("GetGlobalOption: names match without regard to ASCII case; unknown names give nil", () => {
  assert.equal(call(STORAGE_REGISTRY, "GetGlobalOption", bytes("timerinterval")), 0);
  assert.equal(
    call(STORAGE_REGISTRY, "GetGlobalOption", "PLUGINSDIRECTORY"),
    ".\\worlds\\plugins\\",
  );
  // the name with the trailing space is matched only with it
  assert.equal(call(STORAGE_REGISTRY, "GetGlobalOption", bytes("DefaultInputFontItalic")), null);
  assert.equal(call(STORAGE_REGISTRY, "GetGlobalOption", bytes("DefaultInputFontItalic ")), 0);
  assert.equal(call(STORAGE_REGISTRY, "GetGlobalOption", bytes("")), null);
  assert.equal(call(STORAGE_REGISTRY, "GetGlobalOption", bytes("nonsense")), null);
  // only ASCII letters fold, as _stricmp in the C locale
  assert.equal(globalOption("Loc\xc1le"), undefined);
});

test("the registries name exactly the functions they implement", () => {
  assert.deepEqual(
    Object.keys(STORAGE_REGISTRY.functions).sort(),
    STORAGE_STATIC_FUNCTIONS.map((n) => (n.startsWith("utils.") ? n : `world.${n}`)).sort(),
  );
  const reload = STORAGE_REGISTRY.functions["utils.reload_global_prefs"]!;
  assert.equal(reload.status === "done" && reload.implementation(CTX, []), undefined);
  return memoryStore().then(({ store }) => {
    const reg = createStorageRegistry({ storage: store });
    assert.deepEqual(
      Object.keys(reg.functions).sort(),
      STORAGE_SESSION_FUNCTIONS.map((n) => `world.${n}`).sort(),
    );
  });
});

const L = "C:\\MUSHclient\\";

test("the current folder starts at the install folder, as GetInfo(68) reported on Windows", async () => {
  const { store } = await memoryStore();
  assert.equal(workingFolder(store), L);
  assert.equal(store.currentFolder(), L);
});

test("ChangeDir: 1 for an existing folder, which relative paths then start at; 0 otherwise", async () => {
  const { store } = await memoryStore([
    { path: "worlds\\plugins\\shipped.txt", kind: "file", data: bytes("from the bundle") },
  ]);
  const reg = createStorageRegistry({ storage: store });
  ok(store.mkdir(L + "logs\\Here"));
  write(store, L + "logs\\Here\\a.txt", "a");

  assert.equal(call(reg, "ChangeDir", bytes("logs\\here")), 1);
  // kept as written, as Windows keeps the current folder
  assert.equal(workingFolder(store), L + "logs\\here\\");
  assert.equal(read(store, "a.txt"), "a");
  assert.equal(ok(store.fullPath("a.txt")), L + "logs\\Here\\a.txt");

  // relative to the current folder, with .. and a trailing separator
  assert.equal(call(reg, "ChangeDir", bytes("..\\..\\worlds\\plugins\\")), 1);
  assert.equal(workingFolder(store), L + "worlds\\plugins\\");
  // a folder that exists only in the bundle counts
  assert.equal(read(store, "shipped.txt"), "from the bundle");

  // a missing folder, a file, a device and a bad name leave it alone
  assert.equal(call(reg, "ChangeDir", bytes("nowhere")), 0);
  assert.equal(call(reg, "ChangeDir", bytes("shipped.txt")), 0);
  assert.equal(call(reg, "ChangeDir", bytes("NUL")), 0);
  assert.equal(call(reg, "ChangeDir", bytes("a|b")), 0);
  assert.equal(workingFolder(store), L + "worlds\\plugins\\");

  // the root
  assert.equal(call(reg, "ChangeDir", bytes("\\")), 1);
  assert.equal(workingFolder(store), "C:\\");
  assert.equal(read(store, "MUSHclient\\logs\\Here\\a.txt"), "a");
  assert.equal(changeDir(store, L), true);
  assert.equal(workingFolder(store), L);
});

test("the current folder cannot be removed or renamed, as on Windows", async () => {
  const { store } = await memoryStore();
  ok(store.mkdir(L + "work"));
  ok(store.mkdir(L + "work\\inner"));
  ok(store.changeDir(L + "work\\inner"));
  assert.equal(err(store.rmdir(L + "work\\inner")).errno, 41);
  assert.equal(err(store.rename(L + "work", L + "moved")).errno, 13);
  ok(store.changeDir(".."));
  assert.equal(store.currentFolder(), L + "work\\");
  ok(store.rmdir(L + "work\\inner"));
});
