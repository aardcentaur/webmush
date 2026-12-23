// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The world in memory: the world and its plugins, each with triggers,
// aliases, timers and variables, with MUSHclient's names and defaults (the
// item classes in OtherTypes.h and the option tables of
// scripting/methods/methods_triggers.cpp, methods_aliases.cpp and
// methods_timers.cpp), kept in MUSHclient's orders.

import type {
  Alias,
  AliasFields,
  ByteString,
  ItemChange,
  ItemStore,
  OwnerId,
  OwnerModel,
  PatternFailure,
  PluginHeader,
  PluginModel,
  ResultCode,
  Timer,
  TimerFields,
  TimerStore,
  Trigger,
  TriggerFields,
  VariableStore,
  WorldModel,
} from "../api/model.ts";
import type { Regex, RegexEngine } from "../api/regex.ts";
import { REGEX_COMPILE } from "../api/regex.ts";
import { WorldOptionsStore } from "./options.ts";
import { RESULT, SEND_TO } from "./results.ts";
import {
  asciiLower,
  convertToRegularExpression,
  cTrim,
  fromBytes,
  isValidLabel,
  toBytes,
} from "./text.ts";
import type { MatchState } from "./text.ts";

/** A trigger's defaults (the `CTrigger` constructor). */
export const TRIGGER_DEFAULTS: TriggerFields = {
  name: "",
  match: "",
  send: "",
  script: "",
  group: "",
  variable: "",
  sound: "",
  enabled: true,
  expand_variables: false,
  ignore_case: false,
  keep_evaluating: false,
  multi_line: false,
  omit_from_log: false,
  omit_from_output: false,
  regexp: false,
  repeat: false,
  sound_if_inactive: false,
  lowercase_wildcard: false,
  temporary: false,
  one_shot: false,
  clipboard_arg: 0,
  colour_change_type: 0,
  custom_colour: 0,
  lines_to_match: 0,
  match_style: 0,
  new_style: 0,
  other_text_colour: 0,
  other_back_colour: 0,
  send_to: SEND_TO.WORLD,
  sequence: 100,
  user: 0,
};

/** An alias's defaults (the `CAlias` constructor). */
export const ALIAS_DEFAULTS: AliasFields = {
  name: "",
  match: "",
  send: "",
  script: "",
  group: "",
  variable: "",
  enabled: true,
  expand_variables: false,
  ignore_case: false,
  omit_from_log: false,
  omit_from_command_history: false,
  omit_from_output: false,
  regexp: false,
  menu: false,
  keep_evaluating: false,
  echo_alias: false,
  temporary: false,
  one_shot: false,
  send_to: SEND_TO.WORLD,
  sequence: 100,
  user: 0,
};

/** A timer's defaults (the `CTimer` constructor). */
export const TIMER_DEFAULTS: TimerFields = {
  name: "",
  send: "",
  script: "",
  group: "",
  variable: "",
  enabled: true,
  at_time: false,
  one_shot: false,
  omit_from_output: false,
  omit_from_log: false,
  active_closed: false,
  temporary: false,
  at_hour: 0,
  at_minute: 0,
  at_second: 0,
  every_hour: 0,
  every_minute: 0,
  every_second: 0,
  offset_hour: 0,
  offset_minute: 0,
  offset_second: 0,
  send_to: SEND_TO.WORLD,
  user: 0,
};

/** Byte order, as `CString` comparison. */
export function byteCompare(a: ByteString, b: ByteString): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** What the stores need from the world while they run. */
export interface ModelContext {
  readonly regex: RegexEngine;
  /** The world is UTF-8: trigger patterns compile with PCRE's UTF-8 option. */
  utf8(): boolean;
  /**
   * Whether alias patterns also compile with PCRE's UTF-8 option in a UTF-8
   * world. MUSHclient never does: its aliases match the command's bytes, so
   * `.` is one byte and caseless matching folds ASCII only. Absent or false
   * is MUSHclient's behaviour.
   */
  aliasesUtf8?(): boolean;
  now(): number;
  /** A number that only rises, for `*trigger…` and `*alias…` names. */
  unique(): number;
  /** For `*timer…` names and creation order. */
  nextTimerSequence(): number;
}

/** The same type with every property writable. */
type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** A trigger or alias as the core changes it. */
interface MutableRuntime {
  internalName: ByteString;
  matched: number;
  invocations: number;
  whenMatched: number;
  executing: boolean;
  scriptFailed: boolean;
}

export interface TriggerItem extends Writable<Trigger> {
  fields: TriggerFields;
  regex: Regex | null;
  /**
   * The pattern's last successful match (`t_regexp`'s): the script's
   * wildcards are read from it when it is called, so a repeating trigger's
   * script sees the line's last match.
   */
  lastMatch: MatchState | null;
  /**
   * The wildcards kept when the trigger matched (`wildcards`, what
   * `GetTriggerInfo` 101 to 110 read): the first match of a line, not the
   * repeats (`EvaluateTrigger` fills them; the repeat loop of
   * `ProcessOneTriggerSequence` only runs the pattern again).
   */
  kept: MatchState | null;
  /** The pattern was compiled with variables expanded (`expand_variables`). */
  compiledFrom: ByteString | null;
}

export interface AliasItem extends Writable<Alias> {
  fields: AliasFields;
  regex: Regex | null;
  lastMatch: MatchState | null;
  /**
   * The wildcards kept (`wildcards`, what `GetAliasInfo` 101 to 110 read):
   * emptied each time the alias is evaluated and filled when it matches
   * (`ProcessOneAliasSequence`), so after a failed match they are empty,
   * while the pattern keeps its last match.
   */
  kept: MatchState | null;
}

export interface TimerItem extends Writable<Timer> {
  fields: TimerFields;
  fireTime: number;
  whenFired: number;
  readonly createSequence: number;
}

/**
 * Compiles an item's pattern as MUSHclient does (`regcomp`): the compiled
 * pattern, or PCRE's message and offset when it does not compile.
 */
export function compileItemPatternOrFailure(
  ctx: ModelContext,
  match: ByteString,
  regexp: boolean,
  ignoreCase: boolean,
  multiLine: boolean,
  utf8: boolean = ctx.utf8(),
): Regex | PatternFailure {
  const pattern = regexp ? match : convertToRegularExpression(match);
  const options =
    (ignoreCase ? REGEX_COMPILE.caseless : 0) |
    (multiLine ? REGEX_COMPILE.multiline : 0) |
    (utf8 ? REGEX_COMPILE.utf8 : 0);
  const result = ctx.regex.compile(toBytes(pattern), options);
  return result.kind === "ok"
    ? result.regex
    : { message: fromBytes(result.message), offset: result.offset };
}

/** Compiles an item's pattern as MUSHclient does; `null` if it does not compile. */
export function compileItemPattern(
  ctx: ModelContext,
  match: ByteString,
  regexp: boolean,
  ignoreCase: boolean,
  multiLine: boolean,
): Regex | null {
  const r = compileItemPatternOrFailure(ctx, match, regexp, ignoreCase, multiLine);
  return "kind" in r ? r : null;
}

abstract class Store<
  T extends MutableRuntime & { fields: F },
  F extends { readonly name: ByteString },
> implements ItemStore<T, F>
{
  protected readonly map = new Map<ByteString, T>();
  protected readonly ctx: ModelContext;
  protected readonly prefix: string;
  #ordered: T[] | null = null;
  /** Why the last pattern compiled by `make` or `onUpdate` was refused, until read. */
  protected patternFailure: PatternFailure | null = null;

  constructor(ctx: ModelContext, prefix: string) {
    this.ctx = ctx;
    this.prefix = prefix;
  }

  protected abstract defaults(): F;
  protected abstract make(fields: F, internalName: ByteString): T | ResultCode;
  protected abstract compare(a: T, b: T): number;
  protected abstract onUpdate(item: T, before: F, changed: Partial<F>): ResultCode;
  protected abstract readonly notFound: ResultCode;
  protected abstract readonly alreadyExists: ResultCode;

  get(internalName: ByteString): T | undefined {
    return this.map.get(internalName);
  }

  names(): readonly ByteString[] {
    return [...this.map.keys()].sort(byteCompare);
  }

  ordered(): readonly T[] {
    if (this.#ordered === null) {
      this.#ordered = [...this.map.values()].sort(
        (a, b) => this.compare(a, b) || byteCompare(a.internalName, b.internalName),
      );
    }
    return this.#ordered;
  }

  /** The item's internal name for a label, as MUSHclient files it. */
  internalNameFor(label: ByteString): ByteString {
    const trimmed = cTrim(label);
    if (trimmed === "" || trimmed.startsWith("*")) {
      return `*${this.prefix}${String(this.ctx.unique()).padStart(10, "0")}`;
    }
    return asciiLower(trimmed);
  }

  /** The failure `make` or `onUpdate` recorded, forgotten as it is read. */
  #takeFailure(): PatternFailure | undefined {
    const f = this.patternFailure;
    this.patternFailure = null;
    return f ?? undefined;
  }

  /** A refusal, with the pattern's failure when there is one. */
  #refused(code: ResultCode, internalName: ByteString): ItemChange {
    const pattern = this.#takeFailure();
    return code === RESULT.BAD_REGULAR_EXPRESSION && pattern !== undefined
      ? { code, internalName, pattern }
      : { code, internalName };
  }

  add(partial: Partial<F>, options: { readonly replace?: boolean } = {}): ItemChange {
    this.patternFailure = null;
    const fields = { ...this.defaults(), ...partial } as F;
    const label = cTrim(fields.name);
    if (label !== "" && !label.startsWith("*") && !isValidLabel(label)) {
      return { code: RESULT.INVALID_OBJECT_LABEL, internalName: "" };
    }
    const internalName = this.internalNameFor(fields.name);
    const existing = this.map.get(internalName);
    if (existing !== undefined && options.replace !== true) {
      return { code: this.alreadyExists, internalName };
    }
    const made = this.make(fields, internalName);
    if (typeof made === "number") return this.#refused(made, internalName);
    // Replacing does not check whether the old item is executing: MUSHclient
    // deletes it all the same (AddTriggerEx with the replace flag).
    this.map.set(internalName, made);
    this.changed();
    return { code: RESULT.OK, internalName };
  }

  /** Puts an already made item in (the loader's and the timer functions' path). */
  insert(item: T): void {
    this.map.set(item.internalName, item);
    this.changed();
  }

  delete(internalName: ByteString): ResultCode {
    const item = this.map.get(internalName);
    if (item === undefined) return this.notFound;
    if (item.executing) return RESULT.ITEM_IN_USE;
    this.map.delete(internalName);
    this.changed();
    return RESULT.OK;
  }

  /** Removes without the executing check (one-shot clean-up after the check was made). */
  remove(internalName: ByteString): void {
    if (this.map.delete(internalName)) this.changed();
  }

  update(internalName: ByteString, partial: Partial<F>): ResultCode {
    const item = this.map.get(internalName);
    if (item === undefined) return this.notFound;
    const code = this.#change(item, partial, item.fields.name);
    this.patternFailure = null;
    return code;
  }

  #change(item: T, partial: Partial<F>, label: ByteString): ResultCode {
    const before = item.fields;
    item.fields = { ...item.fields, ...partial, name: label };
    const code = this.onUpdate(item, before, partial);
    if (code !== RESULT.OK) {
      item.fields = before;
      return code;
    }
    this.changed();
    return RESULT.OK;
  }

  /**
   * What the trigger, alias and timer dialogs do when one is edited
   * (`CTriggerDlg::DoDataExchange` and its relatives check the label: valid,
   * and not another item's label without regard to case;
   * `CGenPropertyPage::EditItem` files the item again under its new name,
   * or under a made-up `*…` name when the label was deleted).
   */
  edit(internalName: ByteString, partial: Partial<F>): ItemChange {
    this.patternFailure = null;
    const item = this.map.get(internalName);
    if (item === undefined) return { code: this.notFound, internalName };
    if (!("name" in partial) || partial.name === undefined) {
      return this.#refusedOr(this.#change(item, partial, item.fields.name), internalName);
    }
    const label = cTrim(partial.name);
    const oldLabel = cTrim(item.fields.name);
    let target = internalName;
    if (label !== "") {
      if (!isValidLabel(label)) return { code: RESULT.INVALID_OBJECT_LABEL, internalName };
      const lower = asciiLower(label);
      for (const other of this.map.values()) {
        if (other !== item && asciiLower(cTrim(other.fields.name)) === lower) {
          return { code: this.alreadyExists, internalName };
        }
      }
      if (lower !== asciiLower(oldLabel)) target = lower;
    } else if (oldLabel !== "") {
      target = this.internalNameFor("");
    }
    if (target !== internalName && this.map.has(target)) {
      return { code: this.alreadyExists, internalName };
    }
    const code = this.#change(item, partial, label);
    if (code !== RESULT.OK) return this.#refused(code, internalName);
    if (target !== internalName) {
      this.map.delete(internalName);
      item.internalName = target;
      this.map.set(target, item);
      this.changed();
    }
    return { code, internalName: target };
  }

  #refusedOr(code: ResultCode, internalName: ByteString): ItemChange {
    return code === RESULT.OK ? { code, internalName } : this.#refused(code, internalName);
  }

  /** Compiles a pattern; on failure records why and returns null. */
  protected compile(
    match: ByteString,
    regexp: boolean,
    ignoreCase: boolean,
    multiLine: boolean,
  ): Regex | null {
    const r = compileItemPatternOrFailure(
      this.ctx,
      match,
      regexp,
      ignoreCase,
      multiLine,
      this.patternUtf8(),
    );
    if ("kind" in r) return r;
    this.patternFailure = r;
    return null;
  }

  /** Whether this kind of item's patterns compile with PCRE's UTF-8 option. */
  protected patternUtf8(): boolean {
    return this.ctx.utf8();
  }

  /** The item list changed: evaluation order is worked out again. */
  changed(): void {
    this.#ordered = null;
  }

  /** Forgets every script function failure (the owner's script was reloaded). */
  clearScriptFailures(): void {
    for (const item of this.map.values()) item.scriptFailed = false;
  }
}

function runtime(internalName: ByteString): MutableRuntime {
  return {
    internalName,
    matched: 0,
    invocations: 0,
    whenMatched: 0,
    executing: false,
    scriptFailed: false,
  };
}

export class TriggerStoreImpl extends Store<TriggerItem, TriggerFields> {
  protected readonly notFound = RESULT.TRIGGER_NOT_FOUND;
  protected readonly alreadyExists = RESULT.TRIGGER_ALREADY_EXISTS;

  constructor(ctx: ModelContext) {
    super(ctx, "trigger");
  }

  protected defaults(): TriggerFields {
    return TRIGGER_DEFAULTS;
  }

  protected make(fields: TriggerFields, internalName: ByteString): TriggerItem | ResultCode {
    if (fields.match === "") return RESULT.TRIGGER_CANNOT_BE_EMPTY;
    if (fields.sequence < 0 || fields.sequence > 10000) return RESULT.TRIGGER_SEQUENCE_OUT_OF_RANGE;
    if (fields.send_to < 0 || fields.send_to >= SEND_TO.LAST) return RESULT.TRIGGER_SEND_TO_INVALID;
    const regex = this.compile(fields.match, fields.regexp, fields.ignore_case, fields.multi_line);
    if (regex === null) return RESULT.BAD_REGULAR_EXPRESSION;
    return {
      ...runtime(internalName),
      fields,
      regex,
      compiledFrom: null,
      lastMatch: null,
      kept: null,
      matchAttempts: 0,
      matchTime: 0,
      executionError: 0,
    };
  }

  protected compare(a: TriggerItem, b: TriggerItem): number {
    // Sequence, then match text in byte order (CompareTrigger, doc.cpp).
    return a.fields.sequence - b.fields.sequence || byteCompare(a.fields.match, b.fields.match);
  }

  /**
   * `SetTriggerOption` (methods_triggers.cpp) compiles the pattern again when
   * it sets `match`, `ignore_case` or `multi_line`, whatever the old value,
   * and for no other option; `regexp` is not settable there, but the loader
   * may change it. A new pattern starts with no run-time failure and no
   * match attempts.
   */
  protected onUpdate(
    item: TriggerItem,
    _before: TriggerFields,
    changed: Partial<TriggerFields>,
  ): ResultCode {
    const f = item.fields;
    if (
      "match" in changed ||
      "regexp" in changed ||
      "ignore_case" in changed ||
      "multi_line" in changed
    ) {
      if (f.match === "") return RESULT.TRIGGER_CANNOT_BE_EMPTY;
      const regex = this.compile(f.match, f.regexp, f.ignore_case, f.multi_line);
      if (regex === null) return RESULT.BAD_REGULAR_EXPRESSION;
      if (item.regex !== null) this.ctx.regex.free(item.regex);
      item.regex = regex;
      item.compiledFrom = null;
      item.matchAttempts = 0;
      item.matchTime = 0;
      item.executionError = 0;
    }
    return RESULT.OK;
  }
}

export class AliasStoreImpl extends Store<AliasItem, AliasFields> {
  protected readonly notFound = RESULT.ALIAS_NOT_FOUND;
  protected readonly alreadyExists = RESULT.ALIAS_ALREADY_EXISTS;

  constructor(ctx: ModelContext) {
    super(ctx, "alias");
  }

  protected defaults(): AliasFields {
    return ALIAS_DEFAULTS;
  }

  /** An alias matches bytes, as in MUSHclient, unless the world's context says otherwise. */
  protected override patternUtf8(): boolean {
    return this.ctx.utf8() && (this.ctx.aliasesUtf8?.() ?? false);
  }

  protected make(fields: AliasFields, internalName: ByteString): AliasItem | ResultCode {
    if (fields.match === "") return RESULT.ALIAS_CANNOT_BE_EMPTY;
    if (fields.send_to < 0 || fields.send_to >= SEND_TO.LAST) return RESULT.TRIGGER_SEND_TO_INVALID;
    const regex = this.compile(fields.match, fields.regexp, fields.ignore_case, false);
    if (regex === null) return RESULT.BAD_REGULAR_EXPRESSION;
    return {
      ...runtime(internalName),
      fields,
      regex,
      lastMatch: null,
      kept: null,
      matchAttempts: 0,
      matchTime: 0,
      executionError: 0,
    };
  }

  protected compare(a: AliasItem, b: AliasItem): number {
    return a.fields.sequence - b.fields.sequence || byteCompare(a.fields.match, b.fields.match);
  }

  /**
   * `SetAliasOption` (methods_aliases.cpp) compiles the pattern again only
   * when it sets `match`, whatever the old value; the loader may also
   * change `regexp` or `ignore_case`.
   */
  protected onUpdate(
    item: AliasItem,
    _before: AliasFields,
    changed: Partial<AliasFields>,
  ): ResultCode {
    const f = item.fields;
    if ("match" in changed || "regexp" in changed || "ignore_case" in changed) {
      if (f.match === "") return RESULT.ALIAS_CANNOT_BE_EMPTY;
      const regex = this.compile(f.match, f.regexp, f.ignore_case, false);
      if (regex === null) return RESULT.BAD_REGULAR_EXPRESSION;
      if (item.regex !== null) this.ctx.regex.free(item.regex);
      item.regex = regex;
      item.matchAttempts = 0;
      item.matchTime = 0;
      item.executionError = 0;
    }
    return RESULT.OK;
  }

  /**
   * Compiles every alias's pattern again by the present rule (the rule for
   * matching aliases as text in a UTF-8 world changed). A pattern that no
   * longer compiles leaves its alias with no pattern, so it matches nothing
   * until it is edited, as after a pattern fails at run time; those aliases
   * are returned with PCRE's reasons.
   */
  recompile(): { readonly item: AliasItem; readonly failure: PatternFailure }[] {
    const failed: { item: AliasItem; failure: PatternFailure }[] = [];
    for (const item of this.map.values()) {
      const f = item.fields;
      const regex = this.compile(f.match, f.regexp, f.ignore_case, false);
      if (item.regex !== null) this.ctx.regex.free(item.regex);
      item.regex = regex;
      item.executionError = 0;
      if (regex === null) {
        failed.push({ item, failure: this.patternFailure ?? { message: "", offset: 0 } });
      }
      this.patternFailure = null;
    }
    return failed;
  }
}

/** Milliseconds in a timer's h:m:s. */
export function spanMs(hours: number, minutes: number, seconds: number): number {
  return ((hours * 60 + minutes) * 60 + seconds) * 1000;
}

export class TimerStoreImpl extends Store<TimerItem, TimerFields> implements TimerStore {
  protected readonly notFound = RESULT.TIMER_NOT_FOUND;
  protected readonly alreadyExists = RESULT.TIMER_ALREADY_EXISTS;

  constructor(ctx: ModelContext) {
    super(ctx, "timer");
  }

  protected defaults(): TimerFields {
    return TIMER_DEFAULTS;
  }

  override internalNameFor(label: ByteString): ByteString {
    const trimmed = cTrim(label);
    if (trimmed === "" || trimmed.startsWith("*")) {
      return `*timer${String(this.ctx.nextTimerSequence()).padStart(10, "0")}`;
    }
    return asciiLower(trimmed);
  }

  protected make(fields: TimerFields, internalName: ByteString): TimerItem | ResultCode {
    if (
      !fields.at_time &&
      spanMs(fields.every_hour, fields.every_minute, fields.every_second) <= 0
    ) {
      return RESULT.TIME_INVALID;
    }
    const now = this.ctx.now();
    const item: TimerItem = {
      ...runtime(internalName),
      fields,
      fireTime: now,
      whenFired: now,
      createSequence: this.ctx.nextTimerSequence(),
    };
    resetTimer(item, now);
    return item;
  }

  protected compare(a: TimerItem, b: TimerItem): number {
    return byteCompare(a.internalName, b.internalName);
  }

  protected onUpdate(): ResultCode {
    return RESULT.OK;
  }

  reset(internalName: ByteString): ResultCode {
    const item = this.map.get(internalName);
    if (item === undefined) return RESULT.TIMER_NOT_FOUND;
    resetTimer(item, this.ctx.now());
    return RESULT.OK;
  }

  resetAll(): void {
    const now = this.ctx.now();
    for (const item of this.map.values()) resetTimer(item, now);
  }
}

/**
 * Sets a timer's next fire time from `now` (`ResetOneTimer`, timers.cpp): an
 * at-time timer at today's time, or tomorrow's if that has passed; an
 * interval timer at now plus the interval minus the offset. A disabled timer
 * is left alone.
 */
export function resetTimer(item: TimerItem, now: number): void {
  if (!item.fields.enabled) return;
  item.whenFired = now;
  const f = item.fields;
  if (f.at_time) {
    const day = new Date(now);
    const at =
      new Date(
        day.getFullYear(),
        day.getMonth(),
        day.getDate(),
        f.at_hour,
        f.at_minute,
        0,
        0,
      ).getTime() +
      f.at_second * 1000;
    item.fireTime = at < now ? addOneDay(at) : at;
  } else {
    item.fireTime =
      now +
      spanMs(f.every_hour, f.every_minute, f.every_second) -
      spanMs(f.offset_hour, f.offset_minute, f.offset_second);
  }
}

/** The same local time tomorrow. */
export function addOneDay(time: number): number {
  const d = new Date(time);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}

export class VariableStoreImpl implements VariableStore {
  readonly #map = new Map<ByteString, ByteString>();

  get(name: ByteString): ByteString | undefined {
    return this.#map.get(asciiLower(cTrim(name)));
  }

  set(name: ByteString, value: ByteString): void {
    this.#map.set(asciiLower(cTrim(name)), value);
  }

  delete(name: ByteString): boolean {
    return this.#map.delete(asciiLower(cTrim(name)));
  }

  names(): readonly ByteString[] {
    return [...this.#map.keys()].sort(byteCompare);
  }
}

export class OwnerImpl implements OwnerModel {
  readonly triggers: TriggerStoreImpl;
  readonly aliases: AliasStoreImpl;
  readonly timers: TimerStoreImpl;
  readonly variables = new VariableStoreImpl();
  /** Plugin callbacks this owner's script defines, looked up once when it is installed. */
  readonly callbacks = new Set<string>();
  readonly id: OwnerId;

  constructor(id: OwnerId, ctx: ModelContext) {
    this.id = id;
    this.triggers = new TriggerStoreImpl(ctx);
    this.aliases = new AliasStoreImpl(ctx);
    this.timers = new TimerStoreImpl(ctx);
  }
}

export class PluginImpl extends OwnerImpl implements PluginModel {
  override readonly id: string;
  enabled = true;
  /** In the plugin list (false while it is being loaded). */
  listed = false;
  /** A `SaveState` is in progress (MUSHclient refuses one inside another). */
  savingState = false;

  readonly header: PluginHeader;

  constructor(header: PluginHeader, ctx: ModelContext) {
    super(header.id, ctx);
    this.id = header.id;
    this.header = header;
  }

  /**
   * Whether this copy of the plugin may be called: it is enabled and still
   * in the list. A reload puts a new object in the list, so a walk over a
   * copy of the list leaves out a plugin reloaded meanwhile.
   */
  get active(): boolean {
    return this.listed && this.enabled;
  }
}

/** MUSHclient's ANSI colours for a new world (`SetDefaultAnsiColours`), RGB `0x00BBGGRR`. */
export const DEFAULT_ANSI_NORMAL: readonly number[] = [
  0x000000, 0x000080, 0x008000, 0x008080, 0x800000, 0x800080, 0x808000, 0xc0c0c0,
];
export const DEFAULT_ANSI_BOLD: readonly number[] = [
  0x808080, 0x0000ff, 0x00ff00, 0x00ffff, 0xff0000, 0xff00ff, 0xffff00, 0xffffff,
];

/** The world: options, own items and variables, plugins in list order. */
export class WorldModelImpl extends OwnerImpl implements WorldModel {
  override readonly id = null;
  readonly options: WorldOptionsStore;
  readonly customText: number[] = [
    0x8080ff, 0x80ffff, 0x80ff80, 0xffff80, 0xff8000, 0xc080ff, 0x0000ff, 0xc08000, 0xff00ff,
    0x404080, 0x4080ff, 0x808000, 0x804000, 0x8000ff, 0x008000, 0xff0000,
  ];
  readonly customBack: number[] = new Array<number>(16).fill(0);
  readonly customNames: ByteString[] = Array.from({ length: 16 }, (_, i) => `Custom${i + 1}`);
  readonly ansiNormal: number[] = [...DEFAULT_ANSI_NORMAL];
  readonly ansiBold: number[] = [...DEFAULT_ANSI_BOLD];
  modified = false;
  variablesChanged = false;
  /** Every plugin, listed or being loaded. */
  readonly #all = new Map<string, PluginImpl>();
  #list: PluginImpl[] = [];

  readonly worldId: string;

  constructor(worldId: string, ctx: ModelContext) {
    super(null, ctx);
    this.worldId = worldId;
    this.options = new WorldOptionsStore(worldId);
  }

  get plugins(): readonly PluginImpl[] {
    return this.#list;
  }

  owner(id: OwnerId): OwnerImpl | undefined {
    if (id === null) return this;
    return this.plugin(id);
  }

  plugin(id: string): PluginImpl | undefined {
    const exact = this.#all.get(id);
    if (exact !== undefined) return exact;
    // Plugin ids compare without regard to case in MUSHclient.
    const lower = id.toLowerCase();
    for (const [key, plugin] of this.#all) if (key.toLowerCase() === lower) return plugin;
    return undefined;
  }

  /** A plugin being loaded: it exists but is not in the list. */
  addUnlisted(plugin: PluginImpl): void {
    this.#all.set(plugin.id, plugin);
  }

  /**
   * Puts a plugin in the list after every plugin with an equal or lower
   * sequence, so ties keep load order (xml_load_world.cpp).
   */
  list(plugin: PluginImpl): void {
    const at = this.#list.findIndex((p) => p.header.sequence > plugin.header.sequence);
    if (at === -1) this.#list.push(plugin);
    else this.#list.splice(at, 0, plugin);
    plugin.listed = true;
  }

  removePlugin(id: string): void {
    const plugin = this.plugin(id);
    if (plugin === undefined) return;
    this.#all.delete(plugin.id);
    this.#list = this.#list.filter((p) => p !== plugin);
    plugin.listed = false;
  }

  /** Every owner in MUSHclient's trigger and alias order: negative-sequence plugins, the world, the rest. */
  matchingOrder(): readonly OwnerImpl[] {
    const negative = this.#list.filter((p) => p.header.sequence < 0);
    const rest = this.#list.filter((p) => p.header.sequence >= 0);
    return [...negative, this, ...rest];
  }
}
