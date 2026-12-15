// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What the loader of MUSHclient world and plugin files produces, and the
// steps it leaves to others. Types only; the loader is in engine/script/xml.
//
// The description keeps MUSHclient's own names: every trigger, alias and
// timer field is named as the XML attribute MUSHclient reads it from, with
// the value MUSHclient would hold after loading (its default when the
// attribute is absent, its conversions applied). World options are keyed by
// the option names scripts use with GetOption and GetAlphaOption, which are
// the world file's attribute names. So the engine can build its model from a
// description without a table of renames.
//
// STRINGS ARE BYTES. Every `ByteString` holds one byte per UTF-16 code unit
// (U+0000..U+00FF), exactly as MUSHclient holds it in a CString. Whether the
// bytes are UTF-8 depends on the world's `utf_8` option; decode only to
// display.

/** One byte per character: a CString's bytes. */
export type ByteString = string;

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

/**
 * A trigger, as `Load_One_Trigger_XML` reads it. Fields MUSHclient keeps
 * packed (the style and match-flag bits) are kept as the separate attributes
 * they are written as.
 */
export interface TriggerDescription {
  /** The label (may be empty). Trimmed. */
  readonly name: ByteString;
  /** The pattern as written (not trimmed). */
  readonly match: ByteString;
  /** The `<send>` text. */
  readonly send: ByteString;
  readonly group: ByteString;
  readonly variable: ByteString;
  /** Script function to call. */
  readonly script: ByteString;
  readonly sound: ByteString;

  readonly enabled: boolean;
  readonly expand_variables: boolean;
  readonly ignore_case: boolean;
  readonly keep_evaluating: boolean;
  readonly multi_line: boolean;
  readonly omit_from_log: boolean;
  readonly omit_from_output: boolean;
  readonly regexp: boolean;
  readonly repeat: boolean;
  readonly sound_if_inactive: boolean;
  readonly lowercase_wildcard: boolean;
  readonly temporary: boolean;
  readonly one_shot: boolean;
  /** Style to apply (iStyle bits). */
  readonly make_bold: boolean;
  readonly make_italic: boolean;
  readonly make_underline: boolean;
  /** Style to match (iMatch bits). */
  readonly bold: boolean;
  readonly inverse: boolean;
  readonly italic: boolean;
  readonly match_back_colour: boolean;
  readonly match_bold: boolean;
  readonly match_inverse: boolean;
  readonly match_italic: boolean;
  readonly match_text_colour: boolean;
  readonly match_underline: boolean;

  readonly clipboard_arg: number;
  /** As written: 0 means no change, 1 to 16 a custom colour, 17 the "other" colours. */
  readonly custom_colour: number;
  readonly lines_to_match: number;
  readonly colour_change_type: number;
  readonly send_to: number;
  readonly sequence: number;
  readonly user: number;
  /** ANSI colour to match, 0 to 15. */
  readonly text_colour: number;
  readonly back_colour: number;
  /** Windows COLORREF (0x00BBGGRR). */
  readonly other_text_colour: number;
  readonly other_back_colour: number;

  /** Not an attribute: the trigger came from an included file, so a saved
   * world file names the file instead of holding the trigger. */
  readonly included: boolean;
}

/** An alias, as `Load_One_Alias_XML` reads it. The legacy `speed_walk`,
 * `set_variable` and `queue` attributes are folded into `send_to`, as
 * MUSHclient folds them. */
export interface AliasDescription {
  readonly name: ByteString;
  readonly match: ByteString;
  readonly send: ByteString;
  readonly group: ByteString;
  readonly variable: ByteString;
  readonly script: ByteString;

  readonly enabled: boolean;
  readonly echo_alias: boolean;
  readonly expand_variables: boolean;
  readonly ignore_case: boolean;
  readonly keep_evaluating: boolean;
  readonly menu: boolean;
  readonly omit_from_command_history: boolean;
  readonly omit_from_log: boolean;
  readonly omit_from_output: boolean;
  readonly one_shot: boolean;
  readonly regexp: boolean;
  readonly temporary: boolean;

  readonly send_to: number;
  readonly sequence: number;
  readonly user: number;

  readonly included: boolean;
}

/** A timer, as `Load_One_Timer_XML` reads it. `hour`, `minute` and `second`
 * are the time of day when `at_time` is set, the interval otherwise. The
 * legacy `speed_walk` and `note` attributes are folded into `send_to`. */
export interface TimerDescription {
  readonly name: ByteString;
  readonly send: ByteString;
  readonly group: ByteString;
  readonly variable: ByteString;
  readonly script: ByteString;

  readonly enabled: boolean;
  readonly at_time: boolean;
  readonly one_shot: boolean;
  readonly active_closed: boolean;
  readonly omit_from_output: boolean;
  readonly omit_from_log: boolean;
  readonly temporary: boolean;

  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly offset_hour: number;
  readonly offset_minute: number;
  readonly offset_second: number;
  readonly send_to: number;
  readonly user: number;

  readonly included: boolean;
}

/** A variable. Variables are strings, as in MUSHclient. */
export interface VariableDescription {
  /** The name as written (MUSHclient keeps it so and looks it up in lower case). */
  readonly name: ByteString;
  readonly contents: ByteString;
}

// ---------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------

/** The `<plugin>` element, as `Load_Plugin_XML` reads it. */
export interface PluginHeader {
  readonly name: ByteString;
  readonly author: ByteString;
  readonly purpose: ByteString;
  /** 24 hex digits, lower case. */
  readonly id: ByteString;
  /** Lower case; empty when the plugin has no script. */
  readonly language: ByteString;
  /** "YYYY-MM-DD HH:MM:SS", or empty when absent. */
  readonly date_written: ByteString;
  readonly date_modified: ByteString;
  readonly sequence: number;
  readonly save_state: boolean;
  readonly requires: number;
  readonly version: number;
  /** The `<description>` text. */
  readonly description: ByteString;
  /** Not attributes: the file's path as MUSHclient records it (Windows
   * style), and its folder with a trailing backslash. */
  readonly source: ByteString;
  readonly directory: ByteString;
}

export interface PluginDescription {
  readonly header: PluginHeader;
  readonly triggers: readonly TriggerDescription[];
  readonly aliases: readonly AliasDescription[];
  readonly timers: readonly TimerDescription[];
  readonly variables: readonly VariableDescription[];
  /** Every `<script>` joined (included files' first), trimmed. */
  readonly script: ByteString;
}

// ---------------------------------------------------------------------------
// Worlds
// ---------------------------------------------------------------------------

export interface MacroDescription {
  readonly name: ByteString;
  /** "replace", "send_now" or "insert". */
  readonly type: ByteString;
  readonly send: ByteString;
}

export interface KeyDescription {
  readonly name: ByteString;
  readonly send: ByteString;
}

/** One `<colour>` of `<colours>`. Fields absent from the file under
 * `defaults="y"` are absent here (MUSHclient keeps its own default). */
export interface ColourDescription {
  readonly seq: number;
  readonly rgb?: number;
  readonly name?: ByteString;
  readonly text?: number;
  readonly back?: number;
}

/** One `<style>` of `<printing>`. */
export interface PrintStyleDescription {
  readonly seq: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
}

/**
 * A world file's contents. Options hold every option MUSHclient has, each
 * with the value MUSHclient holds after loading this file. Colours, macros,
 * keypad and printing hold what the file gave (MUSHclient's defaults for the
 * rest come from its global preferences, not from the file).
 */
export interface WorldDescription {
  /** Numeric options as GetOption returns them: booleans 0 or 1, colours as COLORREF. */
  readonly numericOptions: Readonly<Record<string, number>>;
  /** String options as GetAlphaOption returns them. `password` and
   * `proxy_password` are always empty: the loader drops them. */
  readonly alphaOptions: Readonly<Record<string, ByteString>>;
  readonly triggers: readonly TriggerDescription[];
  readonly aliases: readonly AliasDescription[];
  readonly timers: readonly TimerDescription[];
  readonly variables: readonly VariableDescription[];
  readonly macros: readonly MacroDescription[];
  readonly keypad: readonly KeyDescription[];
  readonly colours: {
    readonly normal: readonly ColourDescription[];
    readonly bold: readonly ColourDescription[];
    readonly custom: readonly ColourDescription[];
  };
  readonly printing: {
    readonly normal: readonly PrintStyleDescription[];
    readonly bold: readonly PrintStyleDescription[];
  };
  /** Files the world includes (not plugins), names as written. */
  readonly includes: readonly ByteString[];
  /** The world's plugins that loaded, by their `source`, in plugin order. */
  readonly plugins: readonly ByteString[];
}

// ---------------------------------------------------------------------------
// What the loader reports
// ---------------------------------------------------------------------------

/** One line of MUSHclient's load report ("Line n: message (type)"). */
export interface LoadMessage {
  /** The file being read (Windows-style path). */
  readonly file: ByteString;
  readonly line: number;
  /** MUSHclient's heading for it: "Cannot load", "trigger not loaded", "Not loaded", ... */
  readonly type: ByteString;
  /** MUSHclient's message text. */
  readonly message: ByteString;
  /** A short category for counting and tests (not MUSHclient's). */
  readonly code: string;
}

export interface ItemCounts {
  readonly triggers: number;
  readonly aliases: number;
  readonly timers: number;
  readonly variables: number;
}

/** A step of loading one plugin, in MUSHclient's order. */
export type PluginLoadStepName =
  "state-file" | "items" | "script" | "entry-points" | "placed" | "install";

export interface PluginLoadStep {
  readonly step: PluginLoadStepName;
  /** "done", "skipped" (nothing to do, or no stand-in supplied), "failed". */
  readonly outcome: "done" | "skipped" | "failed";
  readonly detail?: string;
}

export interface PluginLoadResult {
  /** 0 when loaded; 30030 (the file was not found) or 30031 (any other
   * problem), MUSHclient's `LoadPlugin` codes. */
  readonly code: number;
  /** The plugin, when it loaded. */
  readonly plugin: PluginDescription | null;
  /** The "Cannot load" message when it did not. */
  readonly failure: LoadMessage | null;
  /** Every warning, in order (skipped items, unused tags and attributes,
   * includes not loaded, an install callback's error). */
  readonly warnings: readonly LoadMessage[];
  /** What the plugin has after loading: from the script host when it can
   * count (items the script added included), else from the file. */
  readonly counts: ItemCounts | null;
  readonly countsAfterScript: boolean;
  /** Its index in the plugin list after it was placed by sequence. */
  readonly position: number;
  readonly steps: readonly PluginLoadStep[];
  /** Whether trigger and alias patterns were compiled (a compiler was given). */
  readonly patternsChecked: boolean;
}

export interface WorldLoadResult {
  readonly ok: boolean;
  readonly world: WorldDescription | null;
  readonly failure: LoadMessage | null;
  readonly warnings: readonly LoadMessage[];
  /** Every plugin the world tried to load, in order, with its result. */
  readonly pluginLoads: readonly { readonly name: ByteString; readonly result: PluginLoadResult }[];
  /** The loaded plugins, in plugin order (sequence, then load order). */
  readonly plugins: readonly PluginDescription[];
  /** Names of the password options that held a value and were dropped
   * ("password", "proxy_password"). The values appear nowhere in the result. */
  readonly droppedPasswords: readonly string[];
}

// ---------------------------------------------------------------------------
// What the loader is given
// ---------------------------------------------------------------------------

/** MUSHclient's folders, Windows-style, each ending in a backslash. */
export interface LoaderDirectories {
  /** Where MUSHclient.exe is ($PROGRAMDIR). */
  readonly program: ByteString;
  /** The default world-file folder: where a world's relative includes are found. */
  readonly worlds: ByteString;
  /** The plugins folder: where a plugin's relative includes are found ($PLUGINSDEFAULTDIR). */
  readonly plugins: ByteString;
  /** Where plugin state files are. */
  readonly state: ByteString;
}

/** Reads a file by the path MUSHclient would open; null when there is none. */
export type LoaderFileReader = (path: ByteString) => Uint8Array | null;

/**
 * Compiles a trigger or alias pattern with PCRE compile options (PCRE's own
 * bits: caseless 0x1, multiline 0x2, UTF-8 0x800). Compatible with the
 * regular-expression service's `compile`; the loader only looks at whether
 * it compiled, and keeps nothing.
 */
export type PatternCompiler = (
  pattern: Uint8Array,
  options: number,
) =>
  | { readonly kind: "ok" }
  | { readonly kind: "error"; readonly message: Uint8Array; readonly offset: number };

export type ScriptOutcome =
  { readonly ok: true } | { readonly ok: false; readonly message: ByteString };

/**
 * A plugin's script engine, for one plugin, from `PluginScriptHost.open`.
 * The loader calls `run` once, then `hasFunction` for each script name its
 * items use, then (after placing it) `install`, then `counts`.
 */
export interface PluginScript {
  /** Compiles and runs the script in the plugin's own new state
   * (MUSHclient's `Parse`). A failure rejects the plugin. */
  run(script: ByteString, chunkName: ByteString): ScriptOutcome;
  /** Whether the script defines this function. Absent: the check for
   * missing functions is not done. */
  hasFunction?(name: ByteString): boolean;
  /** Calls `OnPluginInstall` if the script has it. A failure is reported and
   * the plugin stays loaded. Absent: not called. */
  install?(): ScriptOutcome;
  /** What the plugin has now, items the script added included. Absent:
   * the loader counts what the file declared. */
  counts?(): ItemCounts;
}

export interface PluginScriptHost {
  /** Creates the plugin's script engine, with its items already created
   * from `plugin`. Null: the engine could not be created ("Could not
   * initialise script engine"), which rejects the plugin. */
  open(plugin: PluginDescription): PluginScript | null;
}

/** A plugin already in the world's list (for the duplicate-id check and placing). */
export interface LoadedPluginRef {
  readonly id: ByteString;
  readonly name: ByteString;
  readonly sequence: number;
}

export interface LoaderOptions {
  readonly readFile: LoaderFileReader;
  /** Defaults: C:\MUSHclient\, C:\MUSHclient\worlds\, C:\MUSHclient\worlds\plugins\,
   * C:\MUSHclient\worlds\plugins\state\. */
  readonly dirs?: Partial<LoaderDirectories>;
  /** Plugin loads only: the id of the world loading it (names its state
   * file; a plugin cannot load without one). World loads take the id from
   * the world file. */
  readonly worldId?: ByteString;
  /** The open world file's path ($WORLDDIR); for a world load, its own path. */
  readonly worldPath?: ByteString;
  /** The world's `utf_8` option, for compiling trigger patterns (plugin loads). */
  readonly utf8?: boolean;
  /** Without it, patterns are not compiled and no item is rejected for its pattern. */
  readonly compilePattern?: PatternCompiler;
  /** Without it, no script runs: no script is rejected, and counts are the file's. */
  readonly scriptHost?: PluginScriptHost;
  /** Plugin loads only: the plugins the world already has. */
  readonly loadedPlugins?: readonly LoadedPluginRef[];
  /** A new world id (24 hex digits) for a world file that has none, as
   * MUSHclient makes one. Default: random. */
  readonly newWorldId?: () => ByteString;
  /**
   * World loads only: a plugin the world includes for which this answers
   * true (given its full path) is passed over: not read, not loaded, and not
   * among the result's `pluginLoads`. Default: every plugin loads.
   */
  readonly skipPlugin?: (path: ByteString) => boolean;
}
