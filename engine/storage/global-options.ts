// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's global preferences, as GetGlobalOption and GetGlobalOptionList
// report them (globalregistryoptions.cpp). MUSHclient keeps them in a
// preferences database beside the program and edits them in its Global
// Preferences dialog; WebMUSH has neither, so each answer below is a fixed
// value: the one a fresh install of the Aardwolf package reports where that
// is also true of WebMUSH, and WebMUSH's own where it differs (a browser
// loads no DLLs, checks no spelling, and opens no world or plugin list of its
// own at start).
//
// The names and their order are MUSHclient's: the numeric options, then the
// text options, each in its table's order. One name really ends in a space
// ("DefaultInputFontItalic "), and is matched only with it.

/** One preference: its name as MUSHclient spells it, and WebMUSH's answer. */
export interface GlobalOption {
  readonly name: string;
  /** A number for MUSHclient's numeric options, a byte string for its text ones. */
  readonly value: number | string;
}

const LUA_SCRIPT =
  "-- Put Lua initialization code (eg. sandbox) here.\r\n" +
  "-- Possible sandbox, and security tips: http://www.gammon.com.au/security\r\n";

const DELIMITERS = ".,()[]\"'";

/** The numeric options, in MUSHclient's order. */
const NUMERIC: readonly (readonly [string, number])[] = [
  ["AllTypingToCommandWindow", 1],
  ["AlwaysOnTop", 0],
  ["AppendToLogFiles", 0],
  ["AutoConnectWorlds", 0],
  ["AutoExpandConfig", 1],
  ["FlatToolbars", 1],
  ["AutoLogWorld", 0],
  ["BleedBackground", 0],
  ["ColourGradientConfig", 1],
  ["ConfirmBeforeClosingMXPdebug", 0],
  ["ConfirmBeforeClosingMushclient", 0],
  ["ConfirmBeforeClosingWorld", 1],
  ["ConfirmBeforeSavingVariables", 1],
  ["ConfirmLogFileClose", 1],
  // no spelling checker in WebMUSH
  ["EnableSpellCheck", 0],
  // a browser cannot load DLLs, so Lua's package.loadlib is never available
  ["AllowLoadingDlls", 0],
  ["F1macro", 0],
  ["FixedFontForEditing", 1],
  ["NotepadWordWrap", 1],
  ["NotifyIfCannotConnect", 1],
  ["ErrorNotificationToOutputWindow", 1],
  ["NotifyOnDisconnect", 1],
  ["OpenActivityWindow", 0],
  ["OpenWorldsMaximised", 1],
  ["WindowTabsStyle", 0],
  ["ReconnectOnLinkFailure", 0],
  ["RegexpMatchEmpty", 1],
  ["ShowGridLinesInListViews", 1],
  ["SmoothScrolling", 0],
  ["SmootherScrolling", 0],
  ["DisableKeyboardMenuActivation", 0],
  ["TriggerRemoveCheck", 1],
  ["NotepadBackColour", 0],
  ["NotepadTextColour", 0],
  ["ActivityButtonBarStyle", 0],
  ["AsciiArtLayout", 0],
  ["DefaultInputFontHeight", 9],
  ["DefaultInputFontItalic ", 0],
  ["DefaultInputFontWeight", 400],
  ["DefaultOutputFontHeight", 9],
  ["Icon Placement", 0],
  ["Tray Icon", 0],
  ["ActivityWindowRefreshInterval", 15],
  ["ActivityWindowRefreshType", 2],
  // nested braces, backslash and percent escapes
  ["ParenMatchFlags", 0x61],
  ["PrinterFontSize", 10],
  ["PrinterLeftMargin", 15],
  ["PrinterLinesPerPage", 60],
  ["PrinterTopMargin", 15],
  ["TimerInterval", 0],
  ["FixedPitchFontSize", 9],
  ["TabInsertsTabInMultiLineDialogs", 0],
];

/** The text options, in MUSHclient's order. */
const TEXT: readonly (readonly [string, string])[] = [
  ["AsciiArtFont", "fonts\\standard.flf"],
  ["DefaultAliasesFile", ""],
  ["DefaultColoursFile", ""],
  ["DefaultInputFont", "Courier New"],
  ["DefaultLogFileDirectory", ".\\logs\\"],
  ["DefaultMacrosFile", ""],
  ["DefaultNameGenerationFile", "names.txt"],
  ["DefaultOutputFont", "FixedSys"],
  ["DefaultTimersFile", ""],
  ["DefaultTriggersFile", ""],
  ["DefaultWorldFileDirectory", ".\\worlds\\"],
  ["NotepadQuoteString", "> "],
  // WebMUSH loads no global list of plugins into every world
  ["PluginList", ""],
  ["PluginsDirectory", ".\\worlds\\plugins\\"],
  ["StateFilesDirectory", ".\\worlds\\plugins\\state\\"],
  ["PrinterFont", "Courier New"],
  ["TrayIconFileName", ""],
  ["WordDelimiters", DELIMITERS],
  ["WordDelimitersDblClick", DELIMITERS],
  // WebMUSH opens the world the player picks, not a list kept from last time
  ["WorldList", ""],
  // no initialisation script runs before each script: the text MUSHclient
  // shows when there is none
  ["LuaScript", LUA_SCRIPT],
  ["Locale", "EN"],
  ["FixedPitchFont", "Courier"],
];

/** Every global option, numeric ones first, in MUSHclient's order. */
export const GLOBAL_OPTIONS: readonly GlobalOption[] = [
  ...NUMERIC.map(([name, value]) => ({ name, value })),
  ...TEXT.map(([name, value]) => ({ name, value })),
];

/** ASCII letters to lower case, as `_stricmp` compares in the C locale. */
function lowerAscii(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

const BY_NAME = new Map(GLOBAL_OPTIONS.map((o) => [lowerAscii(o.name), o]));

/**
 * `GetGlobalOption`: the option's value, found by its name without regard to
 * the case of ASCII letters; `undefined` for a name MUSHclient does not
 * know (a script sees nil).
 */
export function globalOption(name: string): number | string | undefined {
  return BY_NAME.get(lowerAscii(name))?.value;
}

/** `GetGlobalOptionList`: every name, in MUSHclient's order. */
export function globalOptionNames(): string[] {
  return GLOBAL_OPTIONS.map((o) => o.name);
}
