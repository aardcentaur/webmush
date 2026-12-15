// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's world window menu bar as data (`IDR_MUSHCLTYPE`,
// MUSHclient.rc), in its order with its separators and its one submenu
// (Game > Configure), and when each command is present, enabled and ticked
// for the page's state. The toolbars take their state from the same rules
// (`menuItemState`), so a button and its menu item never disagree.
//
// Every item MUSHclient's menu holds is here. An item with no meaning in a
// browser tab that holds one world is absent: kept in the data with the
// reason, never shown. An item whose function the page does not have yet is
// shown, always disabled, keeping its place and its words. New World, Open
// World and Close World are shown only in a client that keeps any number of
// worlds; a client for one MUD has one world, which it opens itself.

import type { ClientSettings } from "../protocol/client-settings.ts";
import type { ConnectionStatus, WorldStatus } from "../protocol/session.ts";
import type { CommandId } from "./commands.ts";
import { commandOf } from "./commands.ts";

/** The page's state, as far as the menus and toolbars need it. */
export interface MenuInput {
  /** The engine is ready. */
  readonly ready: boolean;
  readonly world: WorldStatus;
  readonly connection: ConnectionStatus;
  /** One MUD, or any number of worlds. */
  readonly mode: ClientSettings["mode"];
  /** The info bar is shown, as the engine last said. */
  readonly infoBar: boolean;
  /** The output is paused (frozen): it does not follow new lines. */
  readonly frozen: boolean;
  /** Packet debugging is on. */
  readonly debugPackets: boolean;
  /** The toolbar, the world toolbar and the status bar are shown. */
  readonly toolbar: boolean;
  readonly worldToolbar: boolean;
  readonly statusBar: boolean;
  /** The debug log is shown. */
  readonly debugLog: boolean;
  /** The page is full screen. */
  readonly fullScreen: boolean;
  /** Text is selected in the output. */
  readonly outputSelection: boolean;
  /** Text is selected in the input line. */
  readonly inputSelection: boolean;
  /** The input line is masked for a password. */
  readonly masked: boolean;
  /** At least one notepad exists. */
  readonly notepad: boolean;
  /** Find has a text to find again. */
  readonly findAgain: boolean;
  /** The command history holds at least one command. */
  readonly history: boolean;
  /** The world is logging, as the engine last said. */
  readonly logOpen: boolean;
  /** The world's `wrap` option, as the engine last said. */
  readonly wrap: boolean;
  /** Echo is off (the MUD's telnet echo or No Command Echo), as the engine last said. */
  readonly noCommandEcho: boolean;
}

/** When a command can be used. */
type Condition =
  | "always"
  | "never"
  | "ready"
  | "open"
  | "connected"
  | "canConnect"
  | "canDisconnect"
  | "openUnmasked"
  | "openWithHistory"
  | "openUnmaskedWithHistory"
  | "connectedUnmasked"
  | "outputSelection"
  | "saveSelection"
  | "cut"
  | "copy"
  | "notepad"
  | "findAgain";

const open = (v: MenuInput): boolean => v.world.state === "open";
const connected = (v: MenuInput): boolean => v.connection.state === "connected";
const live = (v: MenuInput): boolean =>
  v.connection.state === "connected" || v.connection.state === "connecting";

const CONDITIONS: Readonly<Record<Condition, (v: MenuInput) => boolean>> = {
  always: () => true,
  never: () => false,
  ready: (v) => v.ready,
  open,
  connected: (v) => open(v) && connected(v),
  canConnect: (v) => open(v) && !live(v),
  canDisconnect: (v) => open(v) && live(v),
  openUnmasked: (v) => open(v) && !v.masked,
  // MUSHclient enables Repeat Last Command and Clear Command History only
  // while the history holds a command.
  openWithHistory: (v) => open(v) && v.history,
  openUnmaskedWithHistory: (v) => open(v) && !v.masked && v.history,
  connectedUnmasked: (v) => open(v) && connected(v) && !v.masked,
  outputSelection: (v) => v.outputSelection,
  saveSelection: (v) => open(v) && v.outputSelection,
  cut: (v) => v.inputSelection && !v.masked,
  // The output's selection can always be copied; the input line's only
  // while it is not masked for a password.
  copy: (v) => v.outputSelection || (v.inputSelection && !v.masked),
  notepad: (v) => v.notepad,
  findAgain: (v) => v.findAgain,
};

/** What a ticked item's tick shows (a toolbar button shows it as pressed). */
type Tick =
  | "debugPackets"
  | "toolbar"
  | "worldToolbar"
  | "statusBar"
  | "debugLog"
  | "infoBar"
  | "fullScreen"
  | "frozen"
  | "live"
  | "log"
  | "wrap"
  | "noCommandEcho";

const TICKS: Readonly<Record<Tick, (v: MenuInput) => boolean>> = {
  debugPackets: (v) => v.debugPackets,
  toolbar: (v) => v.toolbar,
  worldToolbar: (v) => v.worldToolbar,
  statusBar: (v) => v.statusBar,
  debugLog: (v) => v.debugLog,
  infoBar: (v) => v.infoBar,
  fullScreen: (v) => v.fullScreen,
  frozen: (v) => v.frozen,
  live,
  log: (v) => v.logOpen,
  wrap: (v) => v.wrap,
  noCommandEcho: (v) => v.noCommandEcho,
};

/** A command's rule. */
export interface CommandRule {
  readonly enabled: Condition;
  /** The item has a tick (a button is pressed or not), showing this. */
  readonly checked?: Tick;
  /** Shown only in a client that keeps any number of worlds. */
  readonly manyWorldsOnly?: true;
  /** Why the command has no place in this client, in a few words; never shown when set. */
  readonly absent?: string;
}

const on = (enabled: Condition, checked?: Tick): CommandRule =>
  checked === undefined ? { enabled } : { enabled, checked };
/** Not built yet: shown, always disabled. */
const NOT_YET: CommandRule = { enabled: "never" };
const gone = (absent: string): CommandRule => ({ enabled: "never", absent });

const ONE_WORLD = "a tab holds one world";
const PRINTING = "the browser prints the page";
const WINDOW_SIZE = "a page cannot minimize or size its window";
const HELP_FILE = "MUSHclient's help file is not part of this client";
const WEB_SITE = "a page of MUSHclient's web site, not this client's";
const CHAT = "a browser cannot make or accept chat connections";
const MAPPER = "MUSHclient's built-in mapper is left out";

/** Each command's rule, by id. */
export const COMMAND_RULES: Readonly<Record<CommandId, CommandRule>> = {
  // File
  New: { enabled: "ready", manyWorldsOnly: true },
  Open: { enabled: "ready", manyWorldsOnly: true },
  OpenWorldsInStartupList: gone(`${ONE_WORLD}; there is no startup list`),
  Close: { enabled: "open", manyWorldsOnly: true },
  Import: on("ready"),
  "page:Export": on("ready"),
  "page:Files": on("ready"),
  Plugins: on("open"),
  PluginWizard: NOT_YET,
  Save: on("open"),
  SaveAs: on("open"),
  SaveSelection: on("saveSelection"),
  Print: gone(PRINTING),
  PrintSetup: gone(PRINTING),
  GlobalPreferences: on("always"),
  LogSession: on("open", "log"),
  ReloadDefaults: NOT_YET,
  Preferences: on("open"),
  WindowsSocketInformation: gone("a browser has no Windows sockets"),
  "page:RecentFile": gone("worlds are opened from the worlds list"),
  ExitClient: gone("closing the tab ends the client"),
  // Edit
  Undo: on("openUnmasked"),
  Cut: on("cut"),
  Copy: on("copy"),
  CopyAsHTML: NOT_YET,
  Paste: on("openUnmasked"),
  PasteToMush: on("connectedUnmasked"),
  RepeatLastWord: NOT_YET,
  SelectAll: on("open"),
  SpellCheck: gone("the browser checks spelling in the input line"),
  GenerateCharacterName: NOT_YET,
  ReloadNamesFile: NOT_YET,
  GenerateUniqueID: NOT_YET,
  NotesWorkArea: on("ready"),
  FlipToNotepad: on("notepad"),
  ColourPicker: NOT_YET,
  DebugIncomingPackets: on("open", "debugPackets"),
  GoToMatchingBrace: NOT_YET,
  SelectMatchingBrace: NOT_YET,
  ConvertForumCodes: NOT_YET,
  // View
  ViewToolbar: on("always", "toolbar"),
  ViewWorldToolbar: on("always", "worldToolbar"),
  ActivityToolbar: gone(ONE_WORLD),
  ViewStatusbar: on("always", "statusBar"),
  InfoBar: on("ready", "infoBar"),
  "page:DebugLog": on("always", "debugLog"),
  ResetToolbars: on("always"),
  AlwaysOnTop: gone("a page cannot keep its window on top"),
  FullScreenMode: on("always", "fullScreen"),
  // Connection
  QuickConnect: gone(ONE_WORLD),
  Connect: on("canConnect"),
  Disconnect: on("canDisconnect"),
  AutoConnect: NOT_YET,
  ReconnectOnDisconnect: NOT_YET,
  ConnectToAllOpenWorlds: gone(ONE_WORLD),
  ConnectToWorldsInStartupList: gone(`${ONE_WORLD}; there is no startup list`),
  // Input
  ActivateInputArea: on("open"),
  NextCommand: on("openUnmasked"),
  PreviousCommand: on("openUnmasked"),
  RepeatLastCommand: on("openUnmaskedWithHistory"),
  Quit: on("connected"),
  CommandHistory: NOT_YET,
  ClearCommandHistory: on("openWithHistory"),
  DiscardQueuedCommands: NOT_YET,
  AutoSay: NOT_YET,
  PasteFile: on("connectedUnmasked"),
  InputGlobalChange: NOT_YET,
  KeyName: NOT_YET,
  // Display
  Start: on("open"),
  Pageup: on("open"),
  PageDown: on("open"),
  End: on("open"),
  LineUp: on("open"),
  LineDown: on("open"),
  ActivityList: gone(ONE_WORLD),
  FreezeOutput: on("open", "frozen"),
  Find: on("always"),
  // Always enabled, as in MUSHclient: with nothing to find again it opens Find.
  FindAgain: on("always"),
  RecallText: NOT_YET,
  GoToLine: NOT_YET,
  GoToURL: on("outputSelection"),
  SendMailTo: on("outputSelection"),
  ClearOutput: NOT_YET,
  StopSoundPlaying: NOT_YET,
  BookmarkSelection: NOT_YET,
  GoToBookmark: NOT_YET,
  HighlightWord: NOT_YET,
  MakeMultiLineTrigger: NOT_YET,
  TextAttributes: NOT_YET,
  NoCommandEcho: on("open", "noCommandEcho"),
  // Game > Configure (All Configuration... is Preferences, above)
  ConfigureMudaddress: on("open"),
  ConfigureNameAndPassword: on("open"),
  ConfigureChat: gone(CHAT),
  ConfigureLogging: on("open"),
  ConfigureNotes: on("open"),
  ConfigureOutput: on("open"),
  // MXP itself is not supported, but the page holds the hyperlink settings scripts' links use.
  ConfigureMxpPueblo: on("open"),
  ConfigureColours: on("open"),
  ConfigureCustomColours: on("open"),
  ConfigurePrinting: gone(PRINTING),
  ConfigureCommands: on("open"),
  ConfigureKeypad: on("open"),
  ConfigureMacros: on("open"),
  ConfigureAutosay: on("open"),
  ConfigurePasteToWorld: on("open"),
  ConfigureSendFile: on("open"),
  ConfigureScripting: on("open"),
  ConfigureVariables: on("open"),
  ConfigureTimers: on("open"),
  ConfigureTriggers: on("open"),
  ConfigureAliases: on("open"),
  Info: on("open"),
  // Game
  ChatSessions: gone(CHAT),
  WrapOutput: on("open", "wrap"),
  DebugWorldInput: NOT_YET,
  MinimiseProgram: gone(WINDOW_SIZE),
  Immediate: NOT_YET,
  EditScriptFile: NOT_YET,
  ReloadScriptFile: NOT_YET,
  Trace: NOT_YET,
  ResetAllTimers: NOT_YET,
  SendToAllWorlds: gone(ONE_WORLD),
  Mapper: gone(MAPPER),
  DoMapperSpecial: gone(MAPPER),
  DoMapperComment: gone(MAPPER),
  // Window
  NewWindow: gone(ONE_WORLD),
  CascadeWindows: gone(ONE_WORLD),
  TileWindows: gone(ONE_WORLD),
  TileWindowsVertically: gone(ONE_WORLD),
  ArrangeIcons: gone(ONE_WORLD),
  Minimize: gone(WINDOW_SIZE),
  CloseAllNotepadWindows: NOT_YET,
  Maximize: gone(WINDOW_SIZE),
  Restore: gone(WINDOW_SIZE),
  // Help
  TipOfTheDay: gone(HELP_FILE),
  GettingStarted: gone(HELP_FILE),
  HelpContents: gone(HELP_FILE),
  HelpIndex: gone(HELP_FILE),
  UsingHelp: gone(HELP_FILE),
  BugReports: gone(WEB_SITE),
  "page:DocumentationWebPage": gone(WEB_SITE),
  Forum: gone(WEB_SITE),
  FunctionList: NOT_YET,
  FunctionsWebPage: gone(WEB_SITE),
  MudLists: gone(WEB_SITE),
  WebPage: gone(WEB_SITE),
  "page:PluginsList": gone(WEB_SITE),
  "page:RegularExpressionsWebPage": gone(WEB_SITE),
  About: on("always"),
  // Only on a toolbar
  Connect_Or_Reconnect: on("open", "live"),
  "page:FindAgainForwards": on("findAgain"),
  "page:FindAgainBackwards": on("findAgain"),
  ContextHelp: gone(HELP_FILE),
};

/** A command's state for the page's state. `checked` is null for an item with no tick. */
export interface ItemState {
  readonly present: boolean;
  readonly enabled: boolean;
  readonly checked: boolean | null;
}

/** Why a command is not shown, in a few words; null when it is shown. */
export function absentReason(id: CommandId, v: Pick<MenuInput, "mode">): string | null {
  const r = COMMAND_RULES[id];
  if (r.absent !== undefined) return r.absent;
  if (r.manyWorldsOnly === true && v.mode === "single") {
    return "a client for one MUD keeps one world";
  }
  return null;
}

/** Whether a command is shown, can be used and is ticked, for the page's state. */
export function menuItemState(id: CommandId, v: MenuInput): ItemState {
  const r = COMMAND_RULES[id];
  const present = absentReason(id, v) === null;
  return {
    present,
    enabled: present && CONDITIONS[r.enabled](v),
    checked: r.checked === undefined ? null : present && TICKS[r.checked](v),
  };
}

// --- The menu bar ------------------------------------------------------------------------

export interface MenuItem {
  readonly kind: "item";
  readonly command: CommandId;
  /** The label where it is not the command's own (a second item for one command). */
  readonly label?: string;
}

export interface MenuSeparator {
  readonly kind: "separator";
}

export interface Submenu {
  readonly kind: "submenu";
  readonly label: string;
  readonly entries: readonly MenuEntry[];
}

export type MenuEntry = MenuItem | MenuSeparator | Submenu;

/** A menu of the menu bar: its label with its `&` mnemonic, and its entries. */
export interface Menu {
  readonly label: string;
  readonly entries: readonly MenuEntry[];
}

const SEPARATOR: MenuSeparator = { kind: "separator" };
const item = (command: CommandId, label?: string): MenuItem =>
  label === undefined ? { kind: "item", command } : { kind: "item", command, label };
const submenu = (label: string, entries: readonly MenuEntry[]): Submenu => ({
  kind: "submenu",
  label,
  entries,
});

/** The menu bar, left to right, each menu's entries top to bottom, as MUSHclient's. */
export const MENU_BAR: readonly Menu[] = [
  {
    label: "&File",
    entries: [
      item("New"),
      item("Open"),
      item("OpenWorldsInStartupList"),
      item("Close"),
      item("Import"),
      item("page:Export"),
      item("page:Files"),
      item("Plugins"),
      item("PluginWizard"),
      item("Save"),
      item("SaveAs"),
      item("SaveSelection"),
      SEPARATOR,
      item("Print"),
      item("PrintSetup"),
      SEPARATOR,
      item("GlobalPreferences"),
      item("LogSession"),
      item("ReloadDefaults"),
      item("Preferences"),
      item("WindowsSocketInformation"),
      SEPARATOR,
      item("page:RecentFile"),
      SEPARATOR,
      item("ExitClient"),
    ],
  },
  {
    label: "&Edit",
    entries: [
      item("Undo"),
      SEPARATOR,
      item("Cut"),
      item("Copy"),
      item("CopyAsHTML"),
      item("Paste"),
      SEPARATOR,
      item("PasteToMush"),
      item("RepeatLastWord"),
      SEPARATOR,
      item("SelectAll"),
      item("SpellCheck"),
      SEPARATOR,
      item("GenerateCharacterName"),
      item("ReloadNamesFile"),
      item("GenerateUniqueID"),
      SEPARATOR,
      item("NotesWorkArea"),
      item("FlipToNotepad"),
      SEPARATOR,
      item("ColourPicker"),
      item("DebugIncomingPackets"),
      SEPARATOR,
      item("GoToMatchingBrace"),
      item("SelectMatchingBrace"),
      SEPARATOR,
      item("ConvertForumCodes"),
    ],
  },
  {
    label: "&View",
    entries: [
      item("ViewToolbar"),
      item("ViewWorldToolbar"),
      item("ActivityToolbar"),
      item("ViewStatusbar"),
      item("InfoBar"),
      item("page:DebugLog"),
      SEPARATOR,
      item("ResetToolbars"),
      item("AlwaysOnTop"),
      item("FullScreenMode"),
    ],
  },
  {
    label: "&Connection",
    entries: [
      item("QuickConnect"),
      SEPARATOR,
      item("Connect"),
      item("Disconnect"),
      SEPARATOR,
      item("AutoConnect"),
      item("ReconnectOnDisconnect"),
      SEPARATOR,
      item("ConnectToAllOpenWorlds"),
      item("ConnectToWorldsInStartupList"),
    ],
  },
  {
    label: "&Input",
    entries: [
      item("ActivateInputArea"),
      SEPARATOR,
      item("NextCommand"),
      item("PreviousCommand"),
      item("RepeatLastCommand"),
      item("Quit"),
      SEPARATOR,
      item("CommandHistory"),
      item("ClearCommandHistory"),
      item("DiscardQueuedCommands"),
      SEPARATOR,
      item("AutoSay"),
      item("PasteFile"),
      item("InputGlobalChange"),
      item("KeyName"),
    ],
  },
  {
    label: "&Display",
    entries: [
      item("Start"),
      item("Pageup"),
      item("PageDown"),
      item("End"),
      item("LineUp"),
      item("LineDown"),
      SEPARATOR,
      item("ActivityList"),
      item("FreezeOutput"),
      SEPARATOR,
      item("Find"),
      item("FindAgain"),
      item("RecallText"),
      item("GoToLine"),
      SEPARATOR,
      item("GoToURL"),
      item("SendMailTo"),
      SEPARATOR,
      item("ClearOutput"),
      item("StopSoundPlaying"),
      SEPARATOR,
      item("BookmarkSelection"),
      item("GoToBookmark"),
      item("HighlightWord"),
      item("MakeMultiLineTrigger"),
      item("TextAttributes"),
      SEPARATOR,
      item("NoCommandEcho"),
    ],
  },
  {
    label: "&Game",
    entries: [
      submenu("&Configure", [
        item("Preferences", "All &Configuration..."),
        SEPARATOR,
        item("ConfigureMudaddress"),
        item("ConfigureNameAndPassword"),
        item("ConfigureChat"),
        item("ConfigureLogging"),
        item("ConfigureNotes"),
        SEPARATOR,
        item("ConfigureOutput"),
        item("ConfigureMxpPueblo"),
        item("ConfigureColours"),
        item("ConfigureCustomColours"),
        item("ConfigurePrinting"),
        SEPARATOR,
        item("ConfigureCommands"),
        item("ConfigureKeypad"),
        item("ConfigureMacros"),
        item("ConfigureAutosay"),
        SEPARATOR,
        item("ConfigurePasteToWorld"),
        item("ConfigureSendFile"),
        SEPARATOR,
        item("ConfigureScripting"),
        item("ConfigureVariables"),
        SEPARATOR,
        item("ConfigureTimers"),
        item("ConfigureTriggers"),
        item("ConfigureAliases"),
        SEPARATOR,
        item("Info"),
      ]),
      item("ChatSessions"),
      item("WrapOutput"),
      SEPARATOR,
      item("DebugWorldInput"),
      SEPARATOR,
      item("MinimiseProgram"),
      SEPARATOR,
      item("Immediate"),
      item("EditScriptFile"),
      item("ReloadScriptFile"),
      item("Trace"),
      SEPARATOR,
      item("ResetAllTimers"),
      SEPARATOR,
      item("SendToAllWorlds"),
      item("Mapper"),
      item("DoMapperSpecial"),
      item("DoMapperComment"),
    ],
  },
  {
    label: "&Window",
    entries: [
      item("NewWindow"),
      item("CascadeWindows"),
      item("TileWindows"),
      item("TileWindowsVertically"),
      item("ArrangeIcons"),
      item("Minimize"),
      item("CloseAllNotepadWindows"),
      item("Maximize"),
      item("Restore"),
    ],
  },
  {
    label: "&Help",
    entries: [
      item("TipOfTheDay"),
      SEPARATOR,
      item("GettingStarted"),
      SEPARATOR,
      item("HelpContents"),
      item("HelpIndex"),
      item("UsingHelp"),
      SEPARATOR,
      item("BugReports"),
      item("page:DocumentationWebPage"),
      item("Forum"),
      item("FunctionList"),
      item("FunctionsWebPage"),
      item("MudLists"),
      item("WebPage"),
      item("page:PluginsList"),
      item("page:RegularExpressionsWebPage"),
      SEPARATOR,
      item("About"),
    ],
  },
];

/** A menu item's label: its own where the menu gives one, otherwise its command's. */
export function itemLabel(entry: MenuItem): string {
  return entry.label ?? commandOf(entry.command).label ?? entry.command;
}

/** A label without its `&` marker, and the mnemonic it marks (lower case), or null. */
export interface ParsedLabel {
  readonly text: string;
  readonly mnemonic: string | null;
  /** Where the mnemonic is in `text`, or -1. */
  readonly index: number;
}

/**
 * A label as Windows reads it: `&` marks the next character as the
 * mnemonic (the first `&` that does; any later one is dropped), `&&` is a
 * literal ampersand, and a trailing lone `&` is dropped.
 */
export function parseLabel(label: string): ParsedLabel {
  let text = "";
  let mnemonic: string | null = null;
  let index = -1;
  for (let i = 0; i < label.length; i++) {
    const c = label[i] ?? "";
    if (c !== "&") {
      text += c;
      continue;
    }
    const next = label[i + 1];
    if (next === undefined) break;
    i++;
    if (next === "&") {
      text += "&";
      continue;
    }
    if (mnemonic === null) {
      mnemonic = next.toLowerCase();
      index = text.length;
    }
    text += next;
  }
  return { text, mnemonic, index };
}

/**
 * Entries with separators tidied: none at the start or the end, and never
 * two together. Used once absent items are dropped.
 */
export function tidySeparators<T extends { readonly kind: string }>(entries: readonly T[]): T[] {
  const out: T[] = [];
  for (const e of entries) {
    if (e.kind === "separator" && (out.length === 0 || out[out.length - 1]?.kind === "separator")) {
      continue;
    }
    out.push(e);
  }
  while (out.length > 0 && out[out.length - 1]?.kind === "separator") out.pop();
  return out;
}

// --- The menu bar as shown ---------------------------------------------------------------

/** An item as shown: its words and its state. */
export interface ShownItem {
  readonly kind: "item";
  readonly command: CommandId;
  /** The label with its `&` marker. */
  readonly label: string;
  readonly text: string;
  readonly mnemonic: string | null;
  /** The key MUSHclient shows after the label, as it writes it; null for none. */
  readonly accelerator: string | null;
  /** The status line's text while the item is pointed at ("" for none). */
  readonly status: string;
  readonly enabled: boolean;
  /** null for an item with no tick. */
  readonly checked: boolean | null;
}

export interface ShownSubmenu {
  readonly kind: "submenu";
  readonly label: string;
  readonly text: string;
  readonly mnemonic: string | null;
  readonly entries: readonly ShownEntry[];
}

export type ShownEntry = ShownItem | MenuSeparator | ShownSubmenu;

export interface ShownMenu {
  readonly label: string;
  readonly text: string;
  readonly mnemonic: string | null;
  readonly entries: readonly ShownEntry[];
}

function shownEntries(entries: readonly MenuEntry[], v: MenuInput): ShownEntry[] {
  const out: ShownEntry[] = [];
  for (const e of entries) {
    if (e.kind === "separator") {
      out.push(e);
    } else if (e.kind === "submenu") {
      const inner = shownEntries(e.entries, v);
      if (inner.length === 0) continue;
      const p = parseLabel(e.label);
      out.push({
        kind: "submenu",
        label: e.label,
        text: p.text,
        mnemonic: p.mnemonic,
        entries: inner,
      });
    } else {
      const s = menuItemState(e.command, v);
      if (!s.present) continue;
      const label = itemLabel(e);
      const p = parseLabel(label);
      const c = commandOf(e.command);
      out.push({
        kind: "item",
        command: e.command,
        label,
        text: p.text,
        mnemonic: p.mnemonic,
        accelerator: c.accelerator,
        status: c.status,
        enabled: s.enabled,
        checked: s.checked,
      });
    }
  }
  return tidySeparators(out);
}

/** The menu bar as the page shows it now: absent items dropped, separators tidied, each item's state. */
export function shownMenuBar(v: MenuInput, bar: readonly Menu[] = MENU_BAR): ShownMenu[] {
  return bar.map((m) => {
    const p = parseLabel(m.label);
    return {
      label: m.label,
      text: p.text,
      mnemonic: p.mnemonic,
      entries: shownEntries(m.entries, v),
    };
  });
}

/** Every command the menu bar names, in its order (a command named twice is listed twice). */
export function menuCommands(bar: readonly Menu[] = MENU_BAR): CommandId[] {
  const out: CommandId[] = [];
  const walk = (entries: readonly MenuEntry[]): void => {
    for (const e of entries) {
      if (e.kind === "item") out.push(e.command);
      else if (e.kind === "submenu") walk(e.entries);
    }
  };
  for (const m of bar) walk(m.entries);
  return out;
}
