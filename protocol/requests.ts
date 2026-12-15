// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Requests from the page and their replies.
//
// For the page's editors, lists and tools. Each request has an id and gets
// exactly one reply with the same id, possibly late (the engine applies
// requests between tasks, never in the middle of one). If the engine restarts, every
// pending request is answered with the outcome "restarted". A
// change request carries what the player edited, not a whole world, and its
// reply says exactly what the engine now holds.
//
// Each request type is paired with its result type in `RequestTypes`, so a
// caller gets the right reply type from the request type (`ReplyFor`).
//
// Paths. Every request that takes a path or a folder of the store (`path`,
// `file`, `folder`) takes it relative to the install folder (`C:\MUSHclient\`,
// so `worlds\plugins\x.xml`), or as a full path (`C:\...`). Never relative to
// the folder a script made current with `ChangeDir`: what the page names does
// not move when a script changes folder. `\` and `/` both separate names.

import type { Bytes, Encoding, MessageBase } from "./envelope.ts";
import { encodingSchema, envelopeFields } from "./envelope.ts";
import type { Line } from "./lines.ts";
import { lineSchema } from "./lines.ts";
import * as s from "./schema.ts";
import type { ClientWorld, WorldEntry } from "./startup.ts";
import { clientWorldSchema, worldEntrySchema } from "./startup.ts";

/** The kinds of item a world and each plugin hold. Options are read and set apart. */
export type ItemType = "trigger" | "alias" | "timer" | "variable";

/**
 * An item's attributes, or a set of options, by MUSHclient's own names and
 * with MUSHclient's values: the attribute names of the world
 * file's XML (`match`, `enabled`, `sequence`, `send`, ...). Text values are
 * bytes in the world's encoding; numbers and flags as numbers and booleans.
 * A variable is `{ name, contents }`.
 */
export interface ItemFields {
  readonly [attribute: string]: Bytes | number | boolean;
}

/** Which world or plugin: a plugin's id, or null for the world itself. */
export type Owner = string | null;

/**
 * A plugin in the list. `language` is its script language as the file names
 * it, lower case (`lua`, `vbscript`), empty for a plugin with no script.
 */
export interface PluginSummary {
  readonly id: string;
  readonly name: Bytes;
  readonly enabled: boolean;
  readonly language: Bytes;
}

/**
 * One line of the loader's report on a plugin file, as MUSHclient writes it
 * in the output under `[WARNING] <file>`: `Line <line>: <message> (<type>)`.
 * `file` is the file being read (a full path, `C:\...`; an included file's
 * own path), `line` its line, `type` MUSHclient's heading (`Cannot load`,
 * `trigger not loaded`, `Script error`, ...), `message` the text.
 */
export interface LoadMessage {
  readonly file: Bytes;
  readonly line: number;
  readonly type: Bytes;
  readonly message: Bytes;
}

/**
 * How loading one plugin file went: why it did not load (`failure`, null
 * when it loaded) and every warning, in the order the loader met them. A
 * Lua error in the plugin's script is the warning of type `Script error`,
 * whose message names the line in the script (`[string "Plugin: x"]:12:`).
 */
export interface PluginLoadReport {
  readonly file: Bytes;
  readonly failure: LoadMessage | null;
  readonly warnings: readonly LoadMessage[];
  /**
   * Present only for a plugin that did not load, when its script asked for
   * files the store does not have while it loaded (from the start of its
   * file until its install callbacks had run): the first of them, in the
   * order asked, and how many there were in all (`total`, at least
   * `files.length`).
   */
  readonly missing?: MissingFiles;
}

/** The files a plugin asked for as it loaded and did not get (`PluginLoadReport.missing`). */
export interface MissingFiles {
  readonly files: readonly MissingFile[];
  readonly total: number;
}

/**
 * One thing a plugin's script asked for and did not get.
 *
 * - `file`: a file it opened to read or run (`io.open`, `io.lines`,
 *   `dofile`, `loadfile`; `use` "open"), a database it opened without
 *   creating it (`use` "database"), or a file WebMUSH read for it (an image,
 *   a font, a sound; `use` "read"): `asked` is the path as the script gave
 *   it, `resolved` the full path the store made of it;
 * - `module`: a `require` that found the module on no search path and by
 *   no replacement module: its `name`, and `folder`, the first place
 *   searched (the folder of the first path tried, full).
 */
export type MissingFile =
  | {
      readonly kind: "file";
      readonly use: "open" | "database" | "read";
      readonly asked: Bytes;
      readonly resolved: Bytes;
    }
  | { readonly kind: "module"; readonly name: Bytes; readonly folder: Bytes };

/**
 * Why PCRE refused a regular expression: its own message and the offset in
 * bytes into the pattern it was given where it stopped. For a pattern that
 * is not a regular expression the offset is into the expression WebMUSH
 * made from it, as MUSHclient makes one.
 */
export interface PatternError {
  readonly message: string;
  readonly offset: number;
}

/** Missing world functions called, by name, and how often. */
export interface MissingCalls {
  readonly name: string;
  readonly calls: number;
}

/** A plugin in full: its summary, its file in the store, and its header's attributes by MUSHclient's names. */
export interface PluginInfo extends PluginSummary {
  readonly file: Bytes;
  readonly header: ItemFields;
}

/**
 * A file to import: a file the player picked, by its name without a folder,
 * or a zip (a name ending in `.zip`), whose contents are imported.
 *
 * `folder`: the folder the file sat in, relative to what the player dropped
 * or picked (a dropped folder, or a folder chosen in the browser's folder
 * picker), its names joined with `\`: no drive, no separator at either end,
 * no empty, `.` or `..` name. Absent for a loose file. A file with a folder
 * goes to the chosen folder's `folder\name`, its folders are made as a
 * zip's are, and its plan row's `source` is `folder\name`; files that all
 * sit under one top folder offer it for dropping as a zip's do
 * (`topFolders`, with an empty `zip`). A `.zip` with a folder is stored as
 * a file, not opened. Files with folders need a chosen `folder`.
 */
export interface ImportFile {
  readonly name: Bytes;
  readonly data: Uint8Array;
  readonly folder?: Bytes;
}

/**
 * Which existing files an import may replace: every one (`"all"`), or those
 * whose planned target (a full path, `C:\...`, as `planImport` gave it) is
 * listed. Any other file already there is kept.
 */
export type ImportReplace = "all" | readonly Bytes[];

/**
 * Where one file of an import would go. `source` is the picked file's name,
 * or `zip name/path in the zip`; `target` the full path it would be written
 * to (`C:\...`, empty when refused). `new`: nothing is there; `replaces`: a
 * file is there and is replaced only if the player says so; `refused`: it
 * cannot go in, and `reason` says why in a plain sentence. `size` is its
 * length in bytes. `/` separates the zip's name and every name inside it.
 * A world file (a target ending `.mcl`) that the engine could read as one
 * also has `site`: the host its `site` option names, as written (empty when
 * it names none), so the page can say when it is for another MUD.
 */
export interface PlannedImport {
  readonly source: Bytes;
  readonly target: Bytes;
  readonly status: "new" | "replaces" | "refused";
  readonly reason: string | null;
  readonly size: number;
  readonly site?: Bytes;
}

/**
 * What an import did: the full paths written, the full paths kept because a
 * file was there and the player did not choose to replace it, and the files
 * not written with why.
 */
export interface ImportResult {
  readonly written: readonly Bytes[];
  readonly kept: readonly Bytes[];
  readonly failed: readonly { readonly source: Bytes; readonly reason: string }[];
}

/**
 * A file in the store, as `listFiles` lists it: its path relative to the
 * install folder (`\` separators, names in the case they were stored with),
 * its size in bytes, when it last changed (milliseconds since 1970), and its
 * layer: `bundle` for a file of the client's own read-only files that the
 * player has not changed (and for one that has been deleted), `player` for
 * one the player or a script wrote.
 */
export interface StoredFile {
  readonly path: Bytes;
  readonly size: number;
  readonly modifiedMs: number;
  readonly layer: "bundle" | "player";
  /**
   * How the file stands against the files that came with the client:
   * `default`: one of them, unmodified; `modified`: one of them that the
   * player or a script has written; `deleted`: one of them that has been
   * deleted (listed only when asked for; `size` and `modifiedMs` are the
   * default's); `own`: no file of the client's is behind it.
   */
  readonly state: "default" | "modified" | "deleted" | "own";
  /** Why the file cannot be deleted now, a plain sentence for the player; absent when it can. */
  readonly noDelete?: string;
  /**
   * Why its default cannot be restored now, a plain sentence; absent when
   * it can or there is none to restore.
   */
  readonly noRestore?: string;
}

/**
 * The open world's colours as MUSHclient keeps them, each `0x00BBGGRR`:
 * the eight ANSI colours (`normal`, black, red, green, yellow, blue,
 * magenta, cyan, white) and their eight bold colours (`bold`, in the same
 * order), the sixteen custom colours' text and background colours
 * (`customText`, `customBack`, custom colour 1 first) and their names
 * (`customNames`, bytes in the world's encoding).
 */
export interface WorldColours {
  readonly normal: readonly number[];
  readonly bold: readonly number[];
  readonly customText: readonly number[];
  readonly customBack: readonly number[];
  readonly customNames: readonly Bytes[];
}

/**
 * One colour to change: which table (`normal` and `bold` as `SetNormalColour`
 * and `SetBoldColour`, `customText` and `customBack` as
 * `SetCustomColourText` and `SetCustomColourBackground`), which colour in it
 * numbered from 1 as those functions number them, and the colour,
 * `0x00BBGGRR`.
 */
export interface ColourChange {
  readonly table: "normal" | "bold" | "customText" | "customBack";
  readonly which: number;
  readonly rgb: number;
}

/** A custom colour's new name, as `SetCustomColourName`: which colour (1 to 16) and the name. */
export interface ColourNameChange {
  readonly which: number;
  readonly name: Bytes;
}

/**
 * The ways `AdjustColour` changes a colour (its methods 1 to 5): inverted,
 * lighter, darker, less colourful, more colourful.
 */
export type ColourAdjustment = "invert" | "lighter" | "darker" | "lessColour" | "moreColour";

/**
 * Every request, its parameters and the result of a successful reply.
 * Groups: read, change, worlds, files.
 */
export interface RequestTypes {
  // Read
  /** The names of a world's or plugin's items of one type, in MUSHclient's order. */
  listItems: {
    params: { readonly type: ItemType; readonly owner: Owner };
    result: { readonly names: readonly Bytes[] };
  };
  /** One item. */
  getItem: {
    params: { readonly type: ItemType; readonly owner: Owner; readonly name: Bytes };
    result: { readonly item: ItemFields };
  };
  /**
   * Every option of the open world, by MUSHclient's names: each numeric
   * option as a number (flags 0 or 1, colours `0x00BBGGRR`) and each text
   * option as bytes, the password options left out; and the 30 keypad
   * strings, as `keypad:<key>` with MUSHclient's key names (`keypad:0` to
   * `keypad:9`, `keypad:.`, `keypad:/`, `keypad:*`, `keypad:-`, `keypad:+`,
   * and the same with `Ctrl+`, `keypad:Ctrl+0` and so on), MUSHclient's
   * default strings where the world file sets none; and the 69 macros
   * (function keys and the rest), as `macro:<name>` (what it sends, bytes)
   * and `macro_type:<name>` (0 replace the command, 1 send now, 2 insert at
   * the caret) with MUSHclient's macro names (`macro:F2`, `macro:F2+Shift`,
   * `macro:Alt+A`, `macro:north`), MUSHclient's defaults where the world
   * file sets none. `owner` must be null: a plugin has no options
   * (`rejected`).
   */
  getOptions: {
    params: { readonly owner: Owner };
    result: { readonly options: ItemFields };
  };
  /**
   * The plugins, in load order; the plugin files of the open world that did
   * not load (when the world opened, or when one was reloaded), each with
   * the loader's report, until the same file loads; and the warnings the
   * world file itself gave as it opened (items skipped, attributes not
   * used), null when it gave none.
   */
  listPlugins: {
    params: Record<never, never>;
    result: {
      readonly plugins: readonly PluginSummary[];
      readonly notLoaded: readonly PluginLoadReport[];
      readonly worldWarnings: PluginLoadReport | null;
    };
  };
  /** One plugin. */
  getPlugin: {
    params: { readonly id: string };
    result: { readonly plugin: PluginInfo };
  };
  /** One line's details: the record as the engine's buffer holds it, or null if it has left the buffer. */
  getLine: {
    params: { readonly id: number };
    result: { readonly line: Line | null };
  };
  /**
   * Storage usage. Bytes; `quota` null when the browser does not say.
   * `persistent`: the store is on the browser's private file system (false:
   * on memory, nothing survives the tab). `evictionProtected`: the browser
   * agreed to keep the site's data (null when not known).
   *
   * Some browsers let a site hold only so many files open at once, and the
   * store keeps every file open. `ownFiles`: the player's own files and
   * folders, as the store counts them against `fileBudget`, how many this
   * browser lets it keep (null when no limit is known); `handleLimit`: the
   * browser's limit on files open at once (null when none is known). All
   * three are absent from an engine that does not report them.
   */
  storageUsage: {
    params: Record<never, never>;
    result: {
      readonly used: number;
      readonly quota: number | null;
      readonly persistent: boolean;
      readonly evictionProtected: boolean | null;
      readonly ownFiles?: number;
      readonly fileBudget?: number | null;
      readonly handleLimit?: number | null;
    };
  };
  /**
   * The missing world functions scripts have called, and how often: in all
   * (`missing`), and by whose script called them (`byOwner`: the world's own
   * script has owner null and an empty name; a plugin is named as it was
   * when it called, so one that has since gone, or never finished loading,
   * is still named). Each list most called first.
   */
  apiCoverage: {
    params: Record<never, never>;
    result: {
      readonly missing: readonly MissingCalls[];
      readonly byOwner: readonly {
        readonly owner: Owner;
        readonly name: Bytes;
        readonly missing: readonly MissingCalls[];
      }[];
    };
  };
  /**
   * Tries a line against a trigger's or alias's pattern with its flags
   * (`match`, `regexp`, `ignore_case`, and a trigger's `multi_line`; any
   * other field is ignored), compiled and matched by the engine's own
   * matcher as the item would be, with the open world's UTF-8 setting. A
   * pattern that is not a regular expression is first made into one as
   * MUSHclient makes it. `wildcards` are groups 0 (the whole match) to the
   * last, empty for a group that did not take part; `named` the named
   * groups. `problem`: PCRE gave up (its match limit, say), which MUSHclient
   * treats as no match. A pattern that does not compile is `rejected` with
   * `pattern` set.
   */
  testPattern: {
    params: {
      readonly type: "trigger" | "alias";
      readonly fields: ItemFields;
      readonly line: Bytes;
    };
    result: {
      readonly matched: boolean;
      readonly wildcards: readonly Bytes[];
      readonly named: readonly { readonly name: Bytes; readonly value: Bytes }[];
      readonly problem: string | null;
    };
  };
  /**
   * Tab in the input line: the line in the world's encoding and the caret as
   * a byte offset into it (the page asks only with no selection and a word
   * before the caret, and never while the MUD has echo off). The engine
   * completes the word before the caret as MUSHclient's command window does,
   * from the world's `tab_completion_defaults` and then its output buffer,
   * with the plugins' `OnPluginTabComplete`. `completion` is the new line and
   * the caret's byte offset in it, or null when nothing was found (the line
   * stays as it was).
   */
  tabComplete: {
    params: { readonly line: Bytes; readonly caret: number };
    result: { readonly completion: { readonly line: Bytes; readonly caret: number } | null };
  };
  /**
   * What MUSHclient's Shift+Tab menu offers (`FunctionMenu`): `functions`,
   * the world functions with their argument lists, and `lua`, the names of
   * the Lua functions (`functions`) and the constant tables' entries
   * (`tables`) a new Lua state has (null when the world has no Lua script
   * engine), all empty when a script asked for no functions
   * (`ShiftTabCompleteItem ("<nofunctions>")`); and `extra`, the names
   * scripts added with `ShiftTabCompleteItem`. The page filters them by the
   * word at the caret (never while echo is off).
   */
  functionMenu: {
    params: Record<never, never>;
    result: {
      readonly functions: readonly { readonly name: string; readonly args: string }[];
      readonly lua: {
        readonly functions: readonly string[];
        readonly tables: readonly string[];
      } | null;
      readonly extra: readonly Bytes[];
    };
  };

  // Change
  /** Add an item. The result is the item as the engine now holds it. */
  addItem: {
    params: { readonly type: ItemType; readonly owner: Owner; readonly fields: ItemFields };
    result: { readonly item: ItemFields };
  };
  /** Change some of an item's attributes (only those edited). */
  updateItem: {
    params: {
      readonly type: ItemType;
      readonly owner: Owner;
      readonly name: Bytes;
      readonly fields: ItemFields;
    };
    result: { readonly item: ItemFields };
  };
  /** Delete an item. */
  deleteItem: {
    params: { readonly type: ItemType; readonly owner: Owner; readonly name: Bytes };
    result: Record<never, never>;
  };
  /** Enable or disable a trigger, alias or timer. */
  enableItem: {
    params: {
      readonly type: "trigger" | "alias" | "timer";
      readonly owner: Owner;
      readonly name: Bytes;
      readonly enabled: boolean;
    };
    result: { readonly item: ItemFields };
  };
  /**
   * Change some options of the open world, by the names `getOptions` uses
   * (the password options cannot be set: `rejected`; macros and the
   * keypad strings can, as text for a `keypad:<key>` name, and are saved
   * with the world as MUSHclient saves them; the world is marked changed). A
   * value of the wrong kind, an unknown name or a number out of the
   * option's range is `rejected` before anything changes. The result is
   * every option as the engine now holds it.
   */
  setOptions: {
    params: { readonly owner: Owner; readonly options: ItemFields };
    result: { readonly options: ItemFields };
  };
  /**
   * Change some of the open world's colours and custom colour names, each
   * as the world function that changes it does (so MUD output decoded from
   * then on is drawn in the new colours; lines already shown keep theirs).
   * Every change is checked before any is made: a `which` outside 1 to 8
   * (`normal`, `bold`) or 1 to 16 (the custom colours and names), a colour
   * that is not a whole number from 0 to `0xFFFFFF`, an empty name or one
   * longer than 30 bytes (`SetCustomColourName`'s limits) is `rejected` and
   * nothing changes. The world is marked changed and its colours are saved
   * with it, as MUSHclient saves them. The result is every colour and name
   * as the engine now holds them.
   */
  setColours: {
    params: {
      readonly colours: readonly ColourChange[];
      readonly names: readonly ColourNameChange[];
    };
    result: { readonly colours: WorldColours };
  };
  /**
   * The ANSI Colour page's Save...: the open world's colours alone (its
   * eight normal and eight bold ANSI colours, and the sixteen custom
   * colours with their names) written at `name` (full, or relative to the
   * install folder) as MUSHclient writes a colours file: its XML prolog and
   * one `<colours>` section, nothing else. A file already there is replaced
   * only with `replace`; without it `saved` is false and nothing is
   * written, so the page can ask first. `path` is the file's full path. A
   * file that cannot be written is `failed` with MUSHclient's message.
   */
  saveColours: {
    params: { readonly name: Bytes; readonly replace: boolean };
    result: { readonly saved: boolean; readonly path: Bytes };
  };
  /**
   * The ANSI Colour page's Load...: the file at `name` read as MUSHclient
   * reads a colours file, with the colours mask, so nothing but its
   * `<colours>` is taken (no item, option or plugin, whatever kind of
   * file it is). Each ANSI colour, custom colour and custom colour name it
   * holds replaces the world's, as the world functions change them; the
   * rest stay. The loader's warnings are written to the output as
   * MUSHclient writes them. The world is marked changed, as MUSHclient
   * marks it after any load; the page then saves it, as after
   * `setColours`. The result is every colour and name as the engine now
   * holds them. Refusals carry MUSHclient's messages, one message box a
   * line: a file that cannot be read is `failed`; one that is not
   * MUSHclient's XML, or does not load, is `rejected` (what loaded before a
   * failure stays, so the page reads the colours again).
   */
  loadColours: {
    params: { readonly name: Bytes };
    result: { readonly colours: WorldColours };
  };
  /**
   * Install a plugin from a file in the store (`file` relative to the
   * install folder), as `LoadPlugin`. The result has the loader's warnings;
   * when it does not load the error carries the loader's report (`load`).
   */
  installPlugin: {
    params: { readonly file: Bytes };
    result: { readonly plugin: PluginInfo; readonly warnings: readonly LoadMessage[] };
  };
  /** Remove a plugin. */
  removePlugin: {
    params: { readonly id: string };
    result: Record<never, never>;
  };
  /** Enable or disable a plugin. */
  enablePlugin: {
    params: { readonly id: string; readonly enabled: boolean };
    result: { readonly plugin: PluginInfo };
  };
  /**
   * Reload a plugin from its file, as `ReloadPlugin`; warnings and a
   * failure's report as for `installPlugin`. A plugin that fails to reload
   * is no longer installed.
   */
  reloadPlugin: {
    params: { readonly id: string };
    result: { readonly plugin: PluginInfo; readonly warnings: readonly LoadMessage[] };
  };
  /**
   * What File > Log Session's dialog starts from, as MUSHclient's
   * `OnFileLogsession` fills it: `raw` (the world logs raw: no dialog, only
   * the file name is asked for), `lines` (the lines in the output buffer:
   * the dialog's starting count and its most), `append` (MUSHclient's global
   * "append to log files"), `worldName` and `preamble` (the world's "write
   * world name" and file preamble), the three "what to log" choices (the
   * world's `log_output`, `log_input`, `log_notes`), and `name`, the file
   * name suggested: the world's automatic log file name through its time
   * format, or else "<world name> log" (without `< > " | ? : # % ; / \`) in
   * the log folder, with ".txt" added when it has no extension.
   */
  logSession: {
    params: Record<never, never>;
    result: {
      readonly raw: boolean;
      readonly lines: number;
      readonly append: boolean;
      readonly worldName: boolean;
      readonly preamble: Bytes;
      readonly output: boolean;
      readonly commands: boolean;
      readonly notes: boolean;
      readonly name: Bytes;
    };
  };
  /**
   * The open world's figures as MUSHclient's Info page reads them
   * (`LoadPrefsP15`), each as the engine's `GetInfo` gives it where a
   * selector does:
   * - `address`: the IP address the proxy said the latest connection to
   *   the MUD reached, kept after it closes (`GetInfo (61)`); while none has
   *   been told in this world, the address entered in the world, its `site`
   *   option as it is (a host name or an address; empty when empty), where
   *   `GetInfo (61)` gives 0.0.0.0;
   * - `lines`: lines in the output buffer (`GetInfo (224)`), and `maxLines`
   *   the world's `max_output_lines`;
   * - `bufferBytes`: the bytes of text the buffer's lines hold, and
   *   `styles` the style runs they hold (MUSHclient's "Calculate" counts
   *   the styles, and works out its memory figure from the sizes of its own
   *   C++ objects, which an engine in a browser cannot give);
   * - `connected`: the connection is made (`GetInfo (227)` is 9); then
   *   `connectTime`, when it was made, ms since 1970 (`GetInfo (301)` in
   *   whole seconds; 0 if never), and `connectedSeconds`, whole seconds
   *   connected in the world's past connections and this one;
   * - `triggers`, `aliases`, `timers`: the world's own items, plugins' not
   *   counted (`GetInfo` 219, 221, 220 from the world); `triggersMatched`,
   *   `aliasesMatched`, `timersFired`: the sums of those items' match and
   *   fire counts (each item's `GetTriggerInfo (name, 21)` and the like);
   *   `triggerSeconds`, seconds spent matching the world's triggers
   *   (`GetInfo (233)` from the world);
   * - `bytesReceived`, `bytesSent` (`GetInfo` 216, 217);
   * - `compressing` (`GetInfo (103)`), `mccpVersion` (`GetInfo (208)`),
   *   `compressedBytes` and `uncompressedBytes`, the compressed bytes
   *   received and what they inflated to (`GetInfo` 207, 206), and
   *   `compressionSeconds`, seconds spent inflating them, by the
   *   high-resolution clock.
   * `failed` when no world is open.
   */
  worldInfo: {
    params: Record<never, never>;
    result: {
      readonly address: string;
      readonly lines: number;
      readonly maxLines: number;
      readonly bufferBytes: number;
      readonly styles: number;
      readonly connected: boolean;
      readonly connectTime: number;
      readonly connectedSeconds: number;
      readonly triggers: number;
      readonly triggersMatched: number;
      readonly triggerSeconds: number;
      readonly aliases: number;
      readonly aliasesMatched: number;
      readonly timers: number;
      readonly timersFired: number;
      readonly bytesReceived: number;
      readonly bytesSent: number;
      readonly compressing: boolean;
      readonly mccpVersion: number;
      readonly compressedBytes: number;
      readonly uncompressedBytes: number;
      readonly compressionSeconds: number;
    };
  };
  /**
   * The font families the engine holds: those of the font files in the
   * store's `C:\Windows\Fonts\` and, with a world open, those its scripts
   * added with `AddFont`, each once (names compared without regard to case,
   * the first spelling kept), sorted by name without regard to case.
   * `fixedPitch`: a face of the family is fixed pitch (a TrueType or OpenType
   * face whose `post` table says so or whose PANOSE proportion is
   * monospaced; a Windows bitmap face whose pitch bit says so). Answered with
   * or without a world.
   */
  fontFamilies: {
    params: Record<never, never>;
    result: {
      readonly families: readonly { readonly name: string; readonly fixedPitch: boolean }[];
    };
  };
  /**
   * The open world's colours, as the ANSI Colour and Custom Colour pages
   * show them and `GetNormalColour`, `GetBoldColour`, `GetCustomColourText`,
   * `GetCustomColourBackground` and `GetCustomColourName` give them.
   * `failed` when no world is open.
   */
  worldColours: {
    params: Record<never, never>;
    result: { readonly colours: WorldColours };
  };
  /**
   * `colours` adjusted one by one by `AdjustColour` with `method`, in the
   * same order. Changes nothing: the page then sets what it wants with
   * `setColours`. A colour is taken as 24 bits, as `AdjustColour` takes it.
   * Answered with or without a world.
   */
  adjustColours: {
    params: { readonly colours: readonly number[]; readonly method: ColourAdjustment };
    result: { readonly colours: readonly number[] };
  };
  /**
   * Open the log as File > Log Session's dialog was answered. `name` is the
   * file (".txt" added when it has no extension; relative to where the
   * store's relative paths start, as `OpenLog` takes it); `lines` how many
   * of the buffer's last lines to write first, and `linesThen` the count
   * `logSession` gave (lines added since are written too); `worldName`,
   * `preamble`, `append` as the dialog says. Unless the world logs raw,
   * `output`, `commands` and `notes` become the world's `log_output`,
   * `log_input` and `log_notes`, and the comment, heading and lines already
   * shown are written as MUSHclient writes them. Unless `append` or `replace`, a
   * file already there is left alone and the result is `opened` false (the
   * save dialog's "already exists" question is the page's to ask); then
   * `opened` true and `path`, the file in full. `failed` with MUSHclient's
   * sentence when the file cannot be opened; `rejected` when a log is
   * already open.
   */
  openLog: {
    params: {
      readonly name: Bytes;
      readonly append: boolean;
      readonly lines: number;
      readonly linesThen: number;
      readonly worldName: boolean;
      readonly preamble: Bytes;
      readonly output: boolean;
      readonly commands: boolean;
      readonly notes: boolean;
      readonly replace: boolean;
    };
    result: { readonly opened: boolean; readonly path: Bytes };
  };
  /** Close the log, writing its postamble, as `CloseLog`; nothing when none is open. */
  closeLog: {
    params: Record<never, never>;
    result: Record<never, never>;
  };
  /** Save the world file now. `savedAt`: milliseconds since 1970. */
  saveWorld: {
    params: Record<never, never>;
    result: { readonly savedAt: number };
  };

  // Worlds
  /** The worlds in the store, as `ready` lists them. Answered with or without a world open. */
  listWorlds: {
    params: Record<never, never>;
    result: { readonly worlds: readonly WorldEntry[] };
  };
  /**
   * Make a world: a world file named after the world in the player's
   * worlds folder, with `name`, `site` set to `target` (the proxy's target
   * name) and MUSHclient's defaults for everything else; `utf_8` on when
   * `encoding` is "utf-8". Never a password or connect text. Answered with
   * or without a world open. `rejected`: a name that is empty, longer than
   * 100 characters, holds a control character or one of `\ / : * ? " < > |`,
   * or is the name of an existing world (ignoring the case of ASCII
   * letters), or a target that is not 1 to 64 of `A-Z a-z 0-9 . _ -`;
   * `failed`: the store could not write it. Leading and trailing spaces of
   * the name are dropped.
   */
  createWorld: {
    params: { readonly name: Bytes; readonly target: Bytes; readonly encoding?: Encoding };
    result: { readonly world: WorldEntry };
  };
  /**
   * Delete a world file (`file` as `WorldEntry.file` names it). `rejected`
   * while that world is open, and for a file that is not a world in the
   * worlds folder; `not-found` when there is no such file. A world from the
   * bundle is hidden, as deleting any bundle file hides it.
   */
  deleteWorld: {
    params: { readonly file: Bytes };
    result: Record<never, never>;
  };
  /**
   * Choose which of the proxy's targets a world connects to (`file` as
   * `WorldEntry.file` names it), for a world whose `site` is not a target
   * name, such as one imported from MUSHclient. The world file keeps its
   * `site` and `port`; the choice is kept in the world itself and the world
   * is saved (the open world through its model, so its next save keeps
   * it). The result is the world as `listWorlds` now lists it. `rejected`:
   * a target that is not 1 to 64 of `A-Z a-z 0-9 . _ -`, or a file that is
   * not a world in the worlds folder; `not-found`: no such file. Answered
   * with or without a world open.
   */
  chooseTarget: {
    params: { readonly file: Bytes; readonly target: Bytes };
    result: { readonly world: WorldEntry };
  };
  /**
   * A client for one MUD (`start.client`): the world file it opens now, as
   * `ready.client` gave it at start. `rejected` when the client is not for
   * one MUD. Answered with or without a world open.
   */
  clientWorld: {
    params: Record<never, never>;
    result: ClientWorld;
  };
  /**
   * A client for one MUD: the world file it opens from now on, in place of
   * the configured one (`file` relative to the install folder, a world in
   * the worlds folder). Kept in the player's files, so it holds across
   * sessions; the configured file is never changed and stays the fallback
   * (naming it again goes back to it). Nothing is opened or closed.
   * `rejected`: not a client for one MUD, or not a world file in the worlds
   * folder; `not-found`: no such file. The result is the world file the
   * client now opens.
   */
  useWorld: {
    params: { readonly file: Bytes };
    result: ClientWorld;
  };

  // Files
  /**
   * A folder (empty: the install folder, the whole layer; otherwise relative
   * to the install folder) as one zip file
   * whose top folder is the folder's own name. `layers` "player" gives what
   * the player or a script wrote; "merged" adds the bundle's files the
   * player has not changed. The zip is handed over (transfer.ts).
   */
  exportZip: {
    params: { readonly folder: Bytes; readonly layers: "player" | "merged" };
    result: { readonly zip: Uint8Array };
  };
  /**
   * One file for the player to download: its name as stored and its bytes
   * (handed over). `path` is relative to the install folder.
   */
  exportFile: {
    params: { readonly path: Bytes };
    result: { readonly name: Bytes; readonly data: Uint8Array };
  };
  /**
   * Where each picked file would go, and what it would replace; nothing is
   * written. `folder` is relative to the install folder. Without `folder`,
   * world files go to `worlds\`, `.xml` and `.lua` files to
   * `worlds\plugins\`, a zip of a MUSHclient folder to the install folder
   * keeping its folders, and anything else is refused until the player
   * names a folder. A file from a zip is named `zip name/path in the zip`,
   * with `/` between every name. The files are copied, not handed over, so
   * the page keeps them for the import that follows.
   *
   * A zip imported into `folder` keeps its folders. When every entry of
   * it sits under one top folder that is not one of MUSHclient's own (a
   * plugin zipped with its folder, say), `topFolders` names it, and with
   * `dropTopFolder` it is left out, so the zip's contents land in `folder`
   * itself (`dropped` says which happened). Default: kept.
   */
  planImport: {
    params: {
      readonly folder?: Bytes;
      readonly files: readonly ImportFile[];
      readonly dropTopFolder?: boolean;
    };
    result: {
      readonly files: readonly PlannedImport[];
      /** Folders a zip holds, created on import (full paths). */
      readonly folders: readonly Bytes[];
      /** Zips (by name) whose entries all sit in one top folder, and whether it is dropped. */
      readonly topFolders: readonly {
        readonly zip: Bytes;
        readonly folder: Bytes;
        readonly dropped: boolean;
      }[];
    };
  };
  /**
   * The picked files, placed as `planImport` places them (planned again,
   * so a file that appeared since is not replaced unasked), replacing only
   * what `replace` names. Handed over.
   */
  importFiles: {
    params: {
      readonly folder?: Bytes;
      readonly files: readonly ImportFile[];
      readonly replace: ImportReplace;
      readonly dropTopFolder?: boolean;
    };
    result: ImportResult;
  };
  /** A zip's contents, as `importFiles` with the zip as the one file. Handed over. */
  importZip: {
    params: {
      readonly folder?: Bytes;
      readonly zip: Uint8Array;
      readonly replace: ImportReplace;
      readonly dropTopFolder?: boolean;
    };
    result: ImportResult;
  };
  /**
   * One file's bytes (for sounds, and for the player to download). `path`
   * is relative to the install folder.
   */
  readFile: {
    params: { readonly path: Bytes };
    result: { readonly data: Uint8Array };
  };
  /**
   * Every file in a folder and the folders below it (without `folder`: the
   * install folder, so every file there is), both layers as scripts see
   * them, sorted by path; folders themselves are not listed. With
   * `deleted`, the files that came with the client and have been deleted
   * are listed too (state `deleted`); without it, only the files there now.
   * Answered with or without a world open. `not-found`: no such folder;
   * `rejected`: it names a file.
   */
  listFiles: {
    params: { readonly folder?: Bytes; readonly deleted?: boolean };
    result: { readonly files: readonly StoredFile[] };
  };
  /**
   * Delete one file. A file that came with the client can be deleted like
   * any other: it is then listed as deleted and can be restored
   * (`restoreDefault`). `rejected`: a folder; the open world's own file; the
   * file of a plugin that is loaded; a file that is open (a log being
   * written, a database a script holds); WebMUSH's own record files.
   * `not-found`: no such file. Answered with or without a world open.
   */
  deleteFile: {
    params: { readonly path: Bytes };
    result: Record<never, never>;
  };
  /**
   * Puts the client's own file back at `path` (relative to the install
   * folder): a modified file's copy or a deleted file's mark is dropped. A
   * file that is already the default: success, nothing changed.
   * `rejected`: no file of the client's at that path; the open world's own
   * file; a file that is open; a folder stands there. Answered with or
   * without a world open.
   */
  restoreDefault: {
    params: { readonly path: Bytes };
    result: Record<never, never>;
  };
  /**
   * A store open only for export (`exportOnly`): every file of it as one
   * zip, folders from the drive's root (`MUSHclient/worlds/x.mcl`). A file
   * that could not be read (or whose bytes, read without a handle, could
   * not be checked) is left out and named in `notExported` with why, a
   * plain sentence (its path relative to the install folder where it is in
   * it); `files` is how many files the zip holds. `notLatest`: files in the
   * zip that were read without a handle (the browser would not give one in
   * this session), which may not hold the latest changes; the copy is
   * complete only where it and `notExported` are both empty. `notCarried`:
   * files a zip cannot carry (a file's second stream), named with why.
   * `marks`: deletions of preloaded files and folders, which a zip cannot
   * carry (where the zip is imported elsewhere, those would be back).
   * `failed` when the zip is too
   * large to build in one piece (a plain sentence); `rejected` when the
   * store is open normally (`exportZip` serves then). The zip is handed
   * over.
   */
  exportEverything: {
    params: Record<never, never>;
    result: {
      readonly zip: Uint8Array;
      readonly files: number;
      readonly notExported: readonly { readonly path: Bytes; readonly reason: string }[];
      readonly notLatest: readonly { readonly path: Bytes; readonly reason: string }[];
      readonly notCarried: readonly { readonly path: Bytes; readonly reason: string }[];
      readonly marks: number;
    };
  };
}

/** The name of a request. */
export type RequestOp = keyof RequestTypes;

/** A request of one op: its name and its parameters. */
export type RequestOf<K extends RequestOp> = K extends RequestOp
  ? { readonly op: K } & RequestTypes[K]["params"]
  : never;

/** Any request. */
export type Request = { [K in RequestOp]: RequestOf<K> }[RequestOp];

/**
 * Page to engine: a request. One reply with the same id
 * follows, once the engine is between tasks.
 */
export interface RequestMessage<K extends RequestOp = RequestOp> extends MessageBase<"request"> {
  /** Chosen by the page; unique among its requests for the session. */
  readonly id: number;
  readonly request: RequestOf<K>;
}

/**
 * Why a request failed. `not-found`: no such item, plugin, line or file;
 * `rejected`: the engine refused the change (for example a pattern that does
 * not compile, as MUSHclient would reject it); `failed`: anything else
 * (storage, the world not open). `message` is for the player: a plain
 * sentence, with no error number or prefix from inside the engine.
 */
export interface RequestError {
  readonly code: "not-found" | "rejected" | "failed";
  readonly message: string;
  /** `installPlugin`, `reloadPlugin`: the loader's report on the file that did not load. */
  readonly load?: PluginLoadReport;
  /** A regular expression PCRE refused (`addItem`, `updateItem`, `testPattern`). */
  readonly pattern?: PatternError;
  /**
   * What the engine logged about the failure (what the browser's storage
   * said, and what the store was doing), for a Details disclosure; never
   * shown by default. Present when the browser's storage itself refused or
   * failed a call of a file request.
   */
  readonly detail?: string;
}

/**
 * Engine to page: the reply to one request, by id, with
 * the request's op so the page can type it.
 *
 * - `ok`: done; `result` is the request's result type;
 * - `error`: not done, and why;
 * - `restarted`: the engine restarted before it could answer.
 *
 * Only `ok` is written out op by op (its result depends on the op); `error`
 * and `restarted` carry no result, so one member each serves every op. This
 * keeps the union small enough for the compiler to check a reply built
 * from a request whose op is not known statically (`op: request.op`).
 */
export type ReplyMessage<K extends RequestOp = RequestOp> =
  | {
      [Op in K]: MessageBase<"reply"> & {
        readonly id: number;
        readonly op: Op;
        readonly outcome: "ok";
        readonly result: RequestTypes[Op]["result"];
      };
    }[K]
  | (MessageBase<"reply"> & {
      readonly id: number;
      readonly op: K;
      readonly outcome: "error";
      readonly error: RequestError;
    })
  | (MessageBase<"reply"> & {
      readonly id: number;
      readonly op: K;
      readonly outcome: "restarted";
    });

/** The reply a request gets: `ReplyFor<RequestMessage<"getItem">>` is a reply whose result is `{ item }`. */
export type ReplyFor<Q extends RequestMessage> = ReplyMessage<Q["request"]["op"]>;

// ---------------------------------------------------------------------------
// The table: each request's group and the schemas of its parameters and result.

const ownerSchema = s.nullable(s.string);
const itemTypeSchema = s.oneOf("trigger", "alias", "timer", "variable");
const fieldsSchema = s.record(s.union(s.bytes, s.number, s.boolean));
const pluginSummaryFields = {
  id: s.string,
  name: s.bytes,
  enabled: s.boolean,
  language: s.bytes,
} as const;
const loadMessageSchema = s.object({
  file: s.bytes,
  line: s.integer,
  type: s.bytes,
  message: s.bytes,
});
export const missingFilesSchema = s.object({
  files: s.array(
    s.union(
      s.object({
        kind: s.literal("file"),
        use: s.oneOf("open", "database", "read"),
        asked: s.bytes,
        resolved: s.bytes,
      }),
      s.object({ kind: s.literal("module"), name: s.bytes, folder: s.bytes }),
    ),
  ),
  total: s.integer,
});
export const loadReportSchema = s.object({
  file: s.bytes,
  failure: s.nullable(loadMessageSchema),
  warnings: s.array(loadMessageSchema),
  missing: s.optional(missingFilesSchema),
});
const missingCallsSchema = s.array(s.object({ name: s.string, calls: s.integer }));
const pluginInfoSchema = s.object({ ...pluginSummaryFields, file: s.bytes, header: fieldsSchema });
const none = s.object({});
const importFileSchema = s.object({ name: s.bytes, data: s.bytes, folder: s.optional(s.bytes) });
const replaceSchema = s.union(s.literal("all"), s.array(s.bytes));
const worldColoursSchema = s.object({
  normal: s.array(s.integer),
  bold: s.array(s.integer),
  customText: s.array(s.integer),
  customBack: s.array(s.integer),
  customNames: s.array(s.bytes),
});
const importResultSchema = s.object({
  written: s.array(s.bytes),
  kept: s.array(s.bytes),
  failed: s.array(s.object({ source: s.bytes, reason: s.string })),
});

/** Every request, as data: its group, and the schemas of its parameters and of its result. */
export const REQUESTS = {
  listItems: {
    group: "read",
    params: s.object({ type: itemTypeSchema, owner: ownerSchema }),
    result: s.object({ names: s.array(s.bytes) }),
  },
  getItem: {
    group: "read",
    params: s.object({ type: itemTypeSchema, owner: ownerSchema, name: s.bytes }),
    result: s.object({ item: fieldsSchema }),
  },
  getOptions: {
    group: "read",
    params: s.object({ owner: ownerSchema }),
    result: s.object({ options: fieldsSchema }),
  },
  listPlugins: {
    group: "read",
    params: none,
    result: s.object({
      plugins: s.array(s.object(pluginSummaryFields)),
      notLoaded: s.array(loadReportSchema),
      worldWarnings: s.nullable(loadReportSchema),
    }),
  },
  getPlugin: {
    group: "read",
    params: s.object({ id: s.string }),
    result: s.object({ plugin: pluginInfoSchema }),
  },
  getLine: {
    group: "read",
    params: s.object({ id: s.integer }),
    result: s.object({ line: s.nullable(lineSchema) }),
  },
  storageUsage: {
    group: "read",
    params: none,
    result: s.object({
      used: s.number,
      quota: s.nullable(s.number),
      persistent: s.boolean,
      evictionProtected: s.nullable(s.boolean),
      ownFiles: s.optional(s.integer),
      fileBudget: s.optional(s.nullable(s.integer)),
      handleLimit: s.optional(s.nullable(s.integer)),
    }),
  },
  apiCoverage: {
    group: "read",
    params: none,
    result: s.object({
      missing: missingCallsSchema,
      byOwner: s.array(
        s.object({
          owner: ownerSchema,
          name: s.bytes,
          missing: missingCallsSchema,
        }),
      ),
    }),
  },
  testPattern: {
    group: "read",
    params: s.object({ type: s.oneOf("trigger", "alias"), fields: fieldsSchema, line: s.bytes }),
    result: s.object({
      matched: s.boolean,
      wildcards: s.array(s.bytes),
      named: s.array(s.object({ name: s.bytes, value: s.bytes })),
      problem: s.nullable(s.string),
    }),
  },
  tabComplete: {
    group: "read",
    params: s.object({ line: s.bytes, caret: s.integer }),
    result: s.object({
      completion: s.nullable(s.object({ line: s.bytes, caret: s.integer })),
    }),
  },
  functionMenu: {
    group: "read",
    params: none,
    result: s.object({
      functions: s.array(s.object({ name: s.string, args: s.string })),
      lua: s.nullable(s.object({ functions: s.array(s.string), tables: s.array(s.string) })),
      extra: s.array(s.bytes),
    }),
  },
  addItem: {
    group: "change",
    params: s.object({ type: itemTypeSchema, owner: ownerSchema, fields: fieldsSchema }),
    result: s.object({ item: fieldsSchema }),
  },
  updateItem: {
    group: "change",
    params: s.object({
      type: itemTypeSchema,
      owner: ownerSchema,
      name: s.bytes,
      fields: fieldsSchema,
    }),
    result: s.object({ item: fieldsSchema }),
  },
  deleteItem: {
    group: "change",
    params: s.object({ type: itemTypeSchema, owner: ownerSchema, name: s.bytes }),
    result: none,
  },
  enableItem: {
    group: "change",
    params: s.object({
      type: s.oneOf("trigger", "alias", "timer"),
      owner: ownerSchema,
      name: s.bytes,
      enabled: s.boolean,
    }),
    result: s.object({ item: fieldsSchema }),
  },
  setOptions: {
    group: "change",
    params: s.object({ owner: ownerSchema, options: fieldsSchema }),
    result: s.object({ options: fieldsSchema }),
  },
  installPlugin: {
    group: "change",
    params: s.object({ file: s.bytes }),
    result: s.object({ plugin: pluginInfoSchema, warnings: s.array(loadMessageSchema) }),
  },
  removePlugin: { group: "change", params: s.object({ id: s.string }), result: none },
  enablePlugin: {
    group: "change",
    params: s.object({ id: s.string, enabled: s.boolean }),
    result: s.object({ plugin: pluginInfoSchema }),
  },
  reloadPlugin: {
    group: "change",
    params: s.object({ id: s.string }),
    result: s.object({ plugin: pluginInfoSchema, warnings: s.array(loadMessageSchema) }),
  },
  logSession: {
    group: "read",
    params: none,
    result: s.object({
      raw: s.boolean,
      lines: s.integer,
      append: s.boolean,
      worldName: s.boolean,
      preamble: s.bytes,
      output: s.boolean,
      commands: s.boolean,
      notes: s.boolean,
      name: s.bytes,
    }),
  },
  worldInfo: {
    group: "read",
    params: none,
    result: s.object({
      address: s.string,
      lines: s.integer,
      maxLines: s.integer,
      bufferBytes: s.integer,
      styles: s.integer,
      connected: s.boolean,
      connectTime: s.number,
      connectedSeconds: s.integer,
      triggers: s.integer,
      triggersMatched: s.integer,
      triggerSeconds: s.number,
      aliases: s.integer,
      aliasesMatched: s.integer,
      timers: s.integer,
      timersFired: s.integer,
      bytesReceived: s.integer,
      bytesSent: s.integer,
      compressing: s.boolean,
      mccpVersion: s.integer,
      compressedBytes: s.integer,
      uncompressedBytes: s.integer,
      compressionSeconds: s.number,
    }),
  },
  fontFamilies: {
    group: "read",
    params: none,
    result: s.object({
      families: s.array(s.object({ name: s.string, fixedPitch: s.boolean })),
    }),
  },
  worldColours: {
    group: "read",
    params: none,
    result: s.object({ colours: worldColoursSchema }),
  },
  adjustColours: {
    group: "read",
    params: s.object({
      colours: s.array(s.integer),
      method: s.oneOf("invert", "lighter", "darker", "lessColour", "moreColour"),
    }),
    result: s.object({ colours: s.array(s.integer) }),
  },
  setColours: {
    group: "change",
    params: s.object({
      colours: s.array(
        s.object({
          table: s.oneOf("normal", "bold", "customText", "customBack"),
          which: s.integer,
          rgb: s.integer,
        }),
      ),
      names: s.array(s.object({ which: s.integer, name: s.bytes })),
    }),
    result: s.object({ colours: worldColoursSchema }),
  },
  saveColours: {
    group: "change",
    params: s.object({ name: s.bytes, replace: s.boolean }),
    result: s.object({ saved: s.boolean, path: s.bytes }),
  },
  loadColours: {
    group: "change",
    params: s.object({ name: s.bytes }),
    result: s.object({ colours: worldColoursSchema }),
  },
  openLog: {
    group: "change",
    params: s.object({
      name: s.bytes,
      append: s.boolean,
      lines: s.integer,
      linesThen: s.integer,
      worldName: s.boolean,
      preamble: s.bytes,
      output: s.boolean,
      commands: s.boolean,
      notes: s.boolean,
      replace: s.boolean,
    }),
    result: s.object({ opened: s.boolean, path: s.bytes }),
  },
  closeLog: { group: "change", params: none, result: none },
  saveWorld: { group: "change", params: none, result: s.object({ savedAt: s.number }) },
  listWorlds: {
    group: "worlds",
    params: none,
    result: s.object({ worlds: s.array(worldEntrySchema) }),
  },
  createWorld: {
    group: "worlds",
    params: s.object({ name: s.bytes, target: s.bytes, encoding: s.optional(encodingSchema) }),
    result: s.object({ world: worldEntrySchema }),
  },
  deleteWorld: { group: "worlds", params: s.object({ file: s.bytes }), result: none },
  chooseTarget: {
    group: "worlds",
    params: s.object({ file: s.bytes, target: s.bytes }),
    result: s.object({ world: worldEntrySchema }),
  },
  clientWorld: { group: "worlds", params: none, result: clientWorldSchema },
  useWorld: { group: "worlds", params: s.object({ file: s.bytes }), result: clientWorldSchema },
  exportZip: {
    group: "files",
    params: s.object({ folder: s.bytes, layers: s.oneOf("player", "merged") }),
    result: s.object({ zip: s.bytes }),
  },
  exportFile: {
    group: "files",
    params: s.object({ path: s.bytes }),
    result: s.object({ name: s.bytes, data: s.bytes }),
  },
  planImport: {
    group: "files",
    params: s.object({
      folder: s.optional(s.bytes),
      files: s.array(importFileSchema),
      dropTopFolder: s.optional(s.boolean),
    }),
    result: s.object({
      files: s.array(
        s.object({
          source: s.bytes,
          target: s.bytes,
          status: s.oneOf("new", "replaces", "refused"),
          reason: s.nullable(s.string),
          size: s.integer,
          site: s.optional(s.bytes),
        }),
      ),
      folders: s.array(s.bytes),
      topFolders: s.array(s.object({ zip: s.bytes, folder: s.bytes, dropped: s.boolean })),
    }),
  },
  importFiles: {
    group: "files",
    params: s.object({
      folder: s.optional(s.bytes),
      files: s.array(importFileSchema),
      replace: replaceSchema,
      dropTopFolder: s.optional(s.boolean),
    }),
    result: importResultSchema,
  },
  importZip: {
    group: "files",
    params: s.object({
      folder: s.optional(s.bytes),
      zip: s.bytes,
      replace: replaceSchema,
      dropTopFolder: s.optional(s.boolean),
    }),
    result: importResultSchema,
  },
  readFile: {
    group: "files",
    params: s.object({ path: s.bytes }),
    result: s.object({ data: s.bytes }),
  },
  listFiles: {
    group: "files",
    params: s.object({ folder: s.optional(s.bytes), deleted: s.optional(s.boolean) }),
    result: s.object({
      files: s.array(
        s.object({
          path: s.bytes,
          size: s.integer,
          modifiedMs: s.number,
          layer: s.oneOf("bundle", "player"),
          state: s.oneOf("default", "modified", "deleted", "own"),
          noDelete: s.optional(s.string),
          noRestore: s.optional(s.string),
        }),
      ),
    }),
  },
  deleteFile: { group: "files", params: s.object({ path: s.bytes }), result: none },
  restoreDefault: { group: "files", params: s.object({ path: s.bytes }), result: none },
  exportEverything: {
    group: "files",
    params: none,
    result: s.object({
      zip: s.bytes,
      files: s.integer,
      notExported: s.array(s.object({ path: s.bytes, reason: s.string })),
      notLatest: s.array(s.object({ path: s.bytes, reason: s.string })),
      notCarried: s.array(s.object({ path: s.bytes, reason: s.string })),
      marks: s.integer,
    }),
  },
} as const satisfies {
  readonly [K in RequestOp]: {
    readonly group: "read" | "change" | "worlds" | "files";
    readonly params: s.Schema;
    readonly result: s.Schema;
  };
};

// The table and the types agree, op by op, and name the same ops.
type AgreeOp<K extends RequestOp> = [
  s.Equal<s.Infer<(typeof REQUESTS)[K]["params"]>, s.Flatten<RequestTypes[K]["params"]>>,
  s.Equal<s.Infer<(typeof REQUESTS)[K]["result"]>, s.Flatten<RequestTypes[K]["result"]>>,
];
type AllTrue<T> = T extends readonly true[] ? true : false;
export const requestsAgree: { readonly [K in RequestOp]: AllTrue<AgreeOp<K>> } = {
  listItems: true,
  getItem: true,
  getOptions: true,
  listPlugins: true,
  getPlugin: true,
  getLine: true,
  storageUsage: true,
  apiCoverage: true,
  testPattern: true,
  tabComplete: true,
  functionMenu: true,
  addItem: true,
  updateItem: true,
  deleteItem: true,
  enableItem: true,
  setOptions: true,
  installPlugin: true,
  removePlugin: true,
  enablePlugin: true,
  reloadPlugin: true,
  logSession: true,
  worldInfo: true,
  fontFamilies: true,
  worldColours: true,
  adjustColours: true,
  setColours: true,
  saveColours: true,
  loadColours: true,
  openLog: true,
  closeLog: true,
  saveWorld: true,
  listWorlds: true,
  createWorld: true,
  deleteWorld: true,
  chooseTarget: true,
  clientWorld: true,
  useWorld: true,
  exportZip: true,
  exportFile: true,
  planImport: true,
  importFiles: true,
  importZip: true,
  readFile: true,
  listFiles: true,
  deleteFile: true,
  restoreDefault: true,
  exportEverything: true,
};

// ---------------------------------------------------------------------------
// Run-time checks of the two messages, from the table.

const isOp = (op: unknown): op is RequestOp =>
  typeof op === "string" && Object.hasOwn(REQUESTS, op);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function requestProblems(value: unknown, path: string): string[] {
  if (!isRecord(value) || !isRecord(value["request"])) {
    return [`${path}: expected an object with a request object`];
  }
  const { request, ...head } = value;
  const problems = s.check(s.object({ ...envelopeFields("request"), id: s.integer }), head, path);
  const { op, ...params } = request;
  if (!isOp(op)) return [...problems, `${path}.request.op: not a request: ${JSON.stringify(op)}`];
  return [...problems, ...s.check(REQUESTS[op].params, params, `${path}.request`)];
}

const errorSchema = s.object({
  code: s.oneOf("not-found", "rejected", "failed"),
  message: s.string,
  load: s.optional(loadReportSchema),
  pattern: s.optional(s.object({ message: s.string, offset: s.integer })),
  detail: s.optional(s.string),
});

function replyProblems(value: unknown, path: string): string[] {
  if (typeof value !== "object" || value === null) return [`${path}: expected an object`];
  const op = (value as Record<string, unknown>)["op"];
  if (!isOp(op)) return [`${path}.op: not a request: ${JSON.stringify(op)}`];
  const head = { ...envelopeFields("reply"), id: s.integer, op: s.literal(op) };
  return s.check(
    s.union(
      s.object({ ...head, outcome: s.literal("ok"), result: REQUESTS[op].result }),
      s.object({ ...head, outcome: s.literal("error"), error: errorSchema }),
      s.object({ ...head, outcome: s.literal("restarted") }),
    ),
    value,
    path,
  );
}

export const requestSchema = s.custom(
  "a request",
  (value): value is RequestMessage => requestProblems(value, "$").length === 0,
  requestProblems,
);
export const replySchema = s.custom(
  "a reply",
  (value): value is ReplyMessage => replyProblems(value, "$").length === 0,
  replyProblems,
);
