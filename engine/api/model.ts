// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The world in memory, as the engine's core holds it: the world and its
// plugins, each with its own triggers, aliases, timers and variables, and the
// world's options. Types only; the implementation is engine/core/model.ts.
//
// Every field has MUSHclient's name and MUSHclient's default. Item fields
// take the names MUSHclient's world files and its `SetTriggerOption`,
// `SetAliasOption` and `SetTimerOption` functions use (`match`, `send_to`,
// `keep_evaluating` ...), so the script host can answer those functions by
// name. Text that came from a MUD, a world file or a script is a
// `ByteString`: one byte per character.

import type { Regex } from "./regex.ts";

/**
 * A string of bytes held as a JavaScript string with exactly one character
 * per byte (U+0000..U+00FF). MUSHclient's strings are byte strings and are
 * never decoded here: a world may be Windows-1252 or UTF-8, and scripts
 * handle binary data. Comparisons and sorting on these strings are byte
 * comparisons, as MUSHclient's `CString` comparisons are.
 */
export type ByteString = string;

/**
 * Who owns an item, a variable or a Lua state: `null` is the world itself;
 * a string is a plugin's id exactly as its file gives it (never invented).
 */
export type OwnerId = string | null;

/**
 * Where a trigger's, alias's or timer's text goes when it fires, with
 * MUSHclient's numbers (`OtherTypes.h`):
 *
 * | Value | Target |
 * |---|---|
 * | 0 | the MUD (`world`) |
 * | 1 | the command box, if it is empty |
 * | 2 | the output, as a note |
 * | 3 | the status line |
 * | 4, 5, 7 | a notepad: new, append, replace |
 * | 6 | the log file |
 * | 8 | the command queue (speedwalk delay) |
 * | 9 | a variable (the item's `variable`) |
 * | 10 | `Execute`: the whole command pipeline |
 * | 11 | a speedwalk, evaluated then queued |
 * | 12 | the owner's script, run as a chunk now |
 * | 13 | the MUD at once, past the queue |
 * | 14 | the owner's script, run after the line's omission (triggers) |
 */
export type SendTo = number;

/** A trigger's settings, by MUSHclient's names, with MUSHclient's defaults in brackets. */
export interface TriggerFields {
  /** The label ("" for an unlabelled trigger) [""]. */
  readonly name: ByteString;
  /** The match text, or a regular expression when `regexp` is set [""]. */
  readonly match: ByteString;
  /** What is sent when it fires; `%1`, `%<name>`, `@var` and the escape sequences expand [""]. */
  readonly send: ByteString;
  /** The name of a script function to call afterwards [""]. */
  readonly script: ByteString;
  readonly group: ByteString;
  /** The variable set by send-to 9 [""]. */
  readonly variable: ByteString;
  /** A sound file to play [""]. */
  readonly sound: ByteString;
  readonly enabled: boolean; // [true]
  readonly expand_variables: boolean; // [false]
  readonly ignore_case: boolean; // [false]
  readonly keep_evaluating: boolean; // [false]
  readonly multi_line: boolean; // [false]
  readonly omit_from_log: boolean; // [false]
  readonly omit_from_output: boolean; // [false]
  readonly regexp: boolean; // [false]
  readonly repeat: boolean; // [false]
  readonly sound_if_inactive: boolean; // [false]
  readonly lowercase_wildcard: boolean; // [false]
  readonly temporary: boolean; // [false]
  readonly one_shot: boolean; // [false]
  /** Wildcard copied to the clipboard, 0 for none (0..10) [0]. */
  readonly clipboard_arg: number;
  /** 0 both, 1 text only, 2 background only [0]. */
  readonly colour_change_type: number;
  /** 0 no change; 1..16 a custom colour; 17 the `other_*` colours [0]. */
  readonly custom_colour: number;
  /** Lines a multi-line trigger matches against (0..200) [0]. */
  readonly lines_to_match: number;
  /** MUSHclient's `iMatch`: style and colour conditions (bits documented in engine/core/triggers.ts) [0]. */
  readonly match_style: number;
  /** MUSHclient's `iStyle`: style bits set on the matched text (1 bold, 2 underline, 4 italic, 8 inverse) [0]. */
  readonly new_style: number;
  /** RGB, `0x00BBGGRR` [0]. */
  readonly other_text_colour: number;
  readonly other_back_colour: number;
  readonly send_to: SendTo; // [0]
  readonly sequence: number; // [100]
  readonly user: number; // [0]
}

/** An alias's settings, by MUSHclient's names, with MUSHclient's defaults in brackets. */
export interface AliasFields {
  readonly name: ByteString; // [""]
  readonly match: ByteString; // [""]
  readonly send: ByteString; // [""]
  readonly script: ByteString; // [""]
  readonly group: ByteString; // [""]
  readonly variable: ByteString; // [""]
  readonly enabled: boolean; // [true]
  readonly expand_variables: boolean; // [false]
  readonly ignore_case: boolean; // [false]
  readonly omit_from_log: boolean; // [false]
  readonly omit_from_command_history: boolean; // [false]
  readonly omit_from_output: boolean; // [false]
  readonly regexp: boolean; // [false]
  readonly menu: boolean; // [false]
  readonly keep_evaluating: boolean; // [false]
  readonly echo_alias: boolean; // [false]
  readonly temporary: boolean; // [false]
  readonly one_shot: boolean; // [false]
  readonly send_to: SendTo; // [0]
  readonly sequence: number; // [100]
  readonly user: number; // [0]
}

/**
 * A timer's settings. MUSHclient keeps the "at" time and the "every"
 * interval in separate fields; its world files use `hour`, `minute` and
 * `second` for whichever `at_time` selects.
 */
export interface TimerFields {
  readonly name: ByteString; // [""]
  readonly send: ByteString; // [""]
  readonly script: ByteString; // [""]
  readonly group: ByteString; // [""]
  readonly variable: ByteString; // [""]
  /** [true: MUSHclient's own object leaves it unset; its files and `AddTimer` always give it] */
  readonly enabled: boolean;
  readonly at_time: boolean; // [false]
  readonly one_shot: boolean; // [false]
  readonly omit_from_output: boolean; // [false]
  readonly omit_from_log: boolean; // [false]
  readonly active_closed: boolean; // [false]
  readonly temporary: boolean; // [false]
  readonly at_hour: number; // [0]
  readonly at_minute: number; // [0]
  readonly at_second: number; // [0]
  readonly every_hour: number; // [0]
  readonly every_minute: number; // [0]
  readonly every_second: number; // [0]
  readonly offset_hour: number; // [0]
  readonly offset_minute: number; // [0]
  readonly offset_second: number; // [0]
  readonly send_to: SendTo; // [0]
  readonly user: number; // [0]
}

/** What the engine counts and remembers about an item while it runs (none of it saved). */
export interface ItemRuntime {
  /** The name it is filed under: the lower-cased label, or `*trigger…`, `*alias…`, `*timer…` for unlabelled ones. */
  readonly internalName: ByteString;
  /** Times it matched (or fired, for a timer). */
  readonly matched: number;
  /** Times its script function was called. */
  readonly invocations: number;
  /** When it last matched or fired, milliseconds since 1970; 0 if never. */
  readonly whenMatched: number;
  /** Its send-to action or script function is running now: it cannot be deleted. */
  readonly executing: boolean;
  /**
   * Its script function failed (or was not found) and is not called again
   * until the owner's script is reloaded; the item goes on firing, with a
   * notice each time.
   */
  readonly scriptFailed: boolean;
}

/** A trigger as stored: its fields, its runtime state, and its compiled pattern. */
export interface Trigger extends ItemRuntime {
  readonly fields: TriggerFields;
  /**
   * The compiled pattern; `null` if it failed at run time (it is then off
   * until compiled again) or could not be compiled.
   */
  readonly regex: Regex | null;
  /** Matches tried with the present pattern (`m_iMatchAttempts`; a new pattern starts at 0). */
  readonly matchAttempts: number;
  /**
   * Milliseconds spent matching, by the high-resolution clock (`iTimeTaken`):
   * a new pattern from the item's own changes starts at 0; one compiled
   * again because the variables in it changed keeps the time.
   */
  readonly matchTime: number;
  /** PCRE's code for the run-time failure that put the pattern out of use; 0 if none (`m_iExecutionError`). */
  readonly executionError: number;
}

export interface Alias extends ItemRuntime {
  readonly fields: AliasFields;
  readonly regex: Regex | null;
  /** As a trigger's. */
  readonly matchAttempts: number;
  readonly matchTime: number;
  readonly executionError: number;
}

export interface Timer extends ItemRuntime {
  readonly fields: TimerFields;
  /** When it is next due, milliseconds since 1970 (MUSHclient's `tFireTime`). */
  readonly fireTime: number;
  /** When it was last reset or fired (MUSHclient's `tWhenFired`). */
  readonly whenFired: number;
  /** Order of creation, for `*timer` names. */
  readonly createSequence: number;
}

/** MUSHclient's result codes, as numbers (`error_code` in scripts). 0 is success. */
export type ResultCode = number;

/**
 * Why PCRE refused an item's pattern (with result code 30021,
 * `eBadRegularExpression`): PCRE's own message and the byte offset where it
 * stopped. The offset is into the regular expression compiled, which for
 * match text that is not a regular expression is the expression made from
 * it, as MUSHclient makes one.
 */
export interface PatternFailure {
  readonly message: ByteString;
  readonly offset: number;
}

/** The outcome of adding or editing an item. */
export interface ItemChange {
  readonly code: ResultCode;
  /** The internal name the item is filed under (after the change); "" if none. */
  readonly internalName: ByteString;
  /** Present when the code is 30021: why the pattern was refused. */
  readonly pattern?: PatternFailure;
}

/**
 * One kind of item of one owner, filed by internal name. Changes made here
 * keep MUSHclient's rules: items are kept in evaluation order (sequence, then
 * match text), an item that is executing cannot be deleted, a pattern is
 * compiled when the item is added or its match text changes.
 */
export interface ItemStore<T, F> {
  /** By internal name (lower-cased label, or the `*…` name of an unlabelled item). */
  get(internalName: ByteString): T | undefined;
  /** Every internal name, in byte order. */
  names(): readonly ByteString[];
  /** In evaluation order (triggers and aliases) or byte order of names (timers). */
  ordered(): readonly T[];
  /**
   * Adds an item; absent fields take MUSHclient's defaults. With `replace`,
   * an existing item of the same label is replaced (MUSHclient does this
   * even while that item is executing); without it, an existing label is
   * refused. Returns the result code and the internal name it was filed
   * under, and PCRE's reason when the pattern did not compile.
   */
  add(fields: Partial<F>, options?: { readonly replace?: boolean }): ItemChange;
  /** Deletes an item; refused with 30063 (`eItemInUse`) while it is executing. */
  delete(internalName: ByteString): ResultCode;
  /**
   * Changes fields. A change that names the match text, `ignore_case`,
   * `multi_line` or `regexp` compiles the pattern again, even to the same
   * value (which clears a run-time failure); a change of any other field
   * leaves the pattern, and a failure, as they are. The label (`name`) is
   * never changed here: scripts cannot change a label in MUSHclient.
   */
  update(internalName: ByteString, fields: Partial<F>): ResultCode;
  /**
   * Changes fields as MUSHclient's edit dialog does, the label included:
   * a label (trimmed) can be given to an item that has none, changed, or
   * cleared. A label given must be a valid name (30008) and not the label
   * of another item of this kind and owner, compared without regard to
   * case (the store's "already exists" code). A changed label files the
   * item under the new name; a cleared one under a new `*…` name. Other
   * fields change as `update` changes them. Nothing changes if anything is
   * refused. Returns the internal name after the change.
   */
  edit(internalName: ByteString, fields: Partial<F>): ItemChange;
}

/** A trigger store also says whether its owner's evaluation must stop. */
export type TriggerStore = ItemStore<Trigger, TriggerFields>;
export type AliasStore = ItemStore<Alias, AliasFields>;
export interface TimerStore extends ItemStore<Timer, TimerFields> {
  /** Sets the next fire time from now, as MUSHclient's `ResetOneTimer`. */
  reset(internalName: ByteString): ResultCode;
  /** Resets every timer of this owner. */
  resetAll(): void;
}

/**
 * Variables: byte-string names (compared lower-cased, as MUSHclient files
 * them) and byte-string values.
 */
export interface VariableStore {
  get(name: ByteString): ByteString | undefined;
  set(name: ByteString, value: ByteString): void;
  delete(name: ByteString): boolean;
  /** Every name, lower-cased, in byte order. */
  names(): readonly ByteString[];
}

/** What a plugin file's header says, with MUSHclient's names. */
export interface PluginHeader {
  /** 24 hex digits, as the file gives it. */
  readonly id: string;
  readonly name: ByteString;
  readonly author: ByteString;
  readonly purpose: ByteString;
  readonly description: ByteString;
  readonly version: number;
  readonly requires: number;
  readonly date_written: ByteString;
  readonly date_modified: ByteString;
  /** -10000..10000, default 5000. Negative plugins see lines and commands before the world. */
  readonly sequence: number;
  /** Whether its variables are written to its state file. */
  readonly save_state: boolean;
  /** Where the plugin file was loaded from (for messages and file names). */
  readonly source: ByteString;
}

/** The triggers, aliases, timers and variables of the world or of one plugin. */
export interface OwnerModel {
  readonly id: OwnerId;
  readonly triggers: TriggerStore;
  readonly aliases: AliasStore;
  readonly timers: TimerStore;
  readonly variables: VariableStore;
}

export interface PluginModel extends OwnerModel {
  readonly id: string;
  readonly header: PluginHeader;
  /** A disabled plugin's items do not run and it gets no callbacks. */
  readonly enabled: boolean;
}

/** How a numeric world option is stored, from MUSHclient's option table. */
export interface NumericOptionSpec {
  readonly name: string;
  readonly default: number;
  /** Inclusive range; a boolean option is 0..1. */
  readonly min: number;
  readonly max: number;
  /** MUSHclient's `OPT_*` flags (colour kind, who may write it). */
  readonly flags: number;
}

/** How a text world option is stored. */
export interface AlphaOptionSpec {
  readonly name: string;
  readonly default: ByteString;
  readonly flags: number;
}

/**
 * The world's options: every name in MUSHclient's two option tables, with
 * MUSHclient's defaults, types and ranges, including those WebMUSH does
 * nothing with.
 */
export interface WorldOptions {
  /** The numeric option, or `null` for an unknown name (MUSHclient returns -1 to scripts). `asPlugin` applies plugins' read restrictions. */
  getNumber(name: string, asPlugin?: boolean): number | null;
  /** 0, 30025 unknown, 30026 out of range, 30032 not settable by a plugin. */
  setNumber(name: string, value: number, asPlugin?: boolean): ResultCode;
  /** The text option, or `null` for an unknown name or one a plugin may not read. The password always reads as empty. */
  getAlpha(name: string, asPlugin?: boolean): ByteString | null;
  setAlpha(name: string, value: ByteString, asPlugin?: boolean): ResultCode;
  /**
   * `GetLoadedValue`, `GetDefaultValue`, `GetCurrentValue`: the option's value
   * as loaded from the world file (or its default, for a world never
   * loaded), its default, or its value now; a number or text by the option's
   * kind; null for an unknown name or one a plugin may not read.
   */
  valueOf(
    name: string,
    which: "loaded" | "default" | "current",
    asPlugin?: boolean,
  ): number | ByteString | null;
  readonly numericSpecs: readonly NumericOptionSpec[];
  readonly alphaSpecs: readonly AlphaOptionSpec[];
}

/**
 * The world: its id, options, own items and variables, and its plugins in
 * MUSHclient's list order (by sequence; equal sequences keep load order).
 */
export interface WorldModel extends OwnerModel {
  readonly id: null;
  /** The world's id (option `id`), as its file gives it. */
  readonly worldId: string;
  readonly options: WorldOptions;
  /** The 16 custom colours, text and background, RGB (`0x00BBGGRR`). */
  readonly customText: readonly number[];
  readonly customBack: readonly number[];
  /** The 16 custom colours' names (`Custom1` to `Custom16` unless the world file names them). */
  readonly customNames: readonly ByteString[];
  /**
   * The world's ANSI colours 0 to 7 (black, red, green, yellow, blue,
   * magenta, cyan, white), not bold and bold, RGB (`0x00BBGGRR`), as its file
   * gives them or MUSHclient's defaults. Eight each. MUD output is coloured
   * with these.
   */
  readonly ansiNormal: readonly number[];
  readonly ansiBold: readonly number[];
  /**
   * The world has changes not yet saved, as far as `SetChanged` and saving
   * tell (MUSHclient's document "modified" flag). Saving clears it.
   */
  readonly modified: boolean;
  /**
   * `SetVariable` was called (by the world or any plugin) since the world
   * was last saved (MUSHclient's `m_bVariablesChanged`). Saving clears it.
   */
  readonly variablesChanged: boolean;
  readonly plugins: readonly PluginModel[];
  /** The owner with this id: `null` is the world; `undefined` if no such plugin. */
  owner(id: OwnerId): OwnerModel | undefined;
  plugin(id: string): PluginModel | undefined;
}
