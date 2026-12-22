// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Triggers, aliases and timers (methods_triggers.cpp, methods_aliases.cpp,
// methods_timers.cpp, EnableGroup and DeleteGroup from methods_utilities.cpp,
// the GetPlugin...Info, List and Option forms from methods_plugins.cpp, and
// their Lua wrappers in lua_methods.cpp). Each acts on the items of the
// plugin whose state called it, or the world's.
//
// A selector MUSHclient answers but whose fact the engine does not hold
// raises a Lua error that names it, rather than returning a value that is
// not true.

import type { ByteString, OwnerId, OwnerModel } from "../../api/model.ts";
import type { Regex } from "../../api/regex.ts";
import type { WorldArg, WorldContext, WorldReturn } from "../../api/world.ts";
import { fixWildcard, type MatchState, wildcardByName, wildcardByNumber } from "../../core/text.ts";
import { luaNumberText, text } from "../bytes.ts";
import type { ScriptSession } from "../session.ts";
import { lower, trimWs } from "../xml/loader.ts";
import {
  asCaller,
  bool,
  ctx,
  done,
  E,
  listOrNil,
  lstr,
  num,
  raise,
  type Registry,
  str,
  toLong,
  toShort,
} from "./common.ts";
import { getPlugin, objectName } from "./plugins.ts";

// ------------------------------------------------------------------ constants

/** `trigger_flag` (flags.h). */
const TF = {
  enabled: 0x01,
  omitFromLog: 0x02,
  omitFromOutput: 0x04,
  keepEvaluating: 0x08,
  ignoreCase: 0x10,
  regexp: 0x20,
  expandVariables: 0x200,
  replace: 0x400,
  lowercaseWildcard: 0x800,
  temporary: 0x4000,
  oneShot: 0x8000,
} as const;

/** `alias_flag` (flags.h). */
const AF = {
  enabled: 0x01,
  keepEvaluating: 0x08,
  ignoreCase: 0x20,
  omitFromLog: 0x40,
  regexp: 0x80,
  omitFromOutput: 0x100,
  expandVariables: 0x200,
  replace: 0x400,
  speedWalk: 0x800,
  queue: 0x1000,
  menu: 0x2000,
  temporary: 0x4000,
  oneShot: 0x8000,
} as const;

/** `timer_flag` (flags.h). */
const MF = {
  enabled: 0x01,
  atTime: 0x02,
  oneShot: 0x04,
  speedWalk: 0x08,
  note: 0x10,
  activeWhenClosed: 0x20,
  replace: 0x400,
  temporary: 0x4000,
} as const;

/** Send-to targets used here (OtherTypes.h). */
const SEND_TO_WORLD = 0;
const SEND_TO_OUTPUT = 2;
const SEND_TO_COMMAND_QUEUE = 8;
const SEND_TO_VARIABLE = 9;
const SEND_TO_SPEEDWALK = 11;
const SEND_TO_LAST = 15;

const MAX_CUSTOM = 16;
const MAX_RECENT_LINES = 200;
const DEFAULT_TRIGGER_SEQUENCE = 100;
const LONG_MIN = -2147483648;
const LONG_MAX = 2147483647;

// ------------------------------------------------------------------ helpers

/** `CheckObjectName (name, false)`: trimmed and lower-cased, not checked. */
function key(name: string): string {
  return lower(trimWs(name));
}

/** The calling owner's items: the world's, or the calling plugin's. */
function mine(c: WorldContext): { s: ScriptSession; o: OwnerModel | undefined } {
  const { s, owner } = ctx(c);
  return { s, o: s.core.model.owner(owner) };
}

/** `GET_PLUGIN_STUFF`: "" is the world, an unknown id is nothing. */
function pluginStuff(s: ScriptSession, id: string, current: OwnerId): OwnerModel | undefined {
  if (id.length === 0) return s.core.model;
  return getPlugin(s, id, current);
}

/** Changes fields of an item in place (no recompiling, no re-sorting). */
function patch<F>(item: { readonly fields: F }, p: Partial<F>): void {
  (item as { fields: F }).fields = { ...item.fields, ...p };
}

/** The store works out its evaluation order again (`SortTriggers`, `SortAliases`). */
function resort(store: unknown): void {
  (store as { changed?: () => void }).changed?.();
}

/** `VT_DATE` of a time in milliseconds, as the Lua wrapper pushes it: Unix seconds; nil when 0. */
function date(ms: number): number | null {
  return ms === 0 ? null : Math.floor(ms / 1000);
}

/** `GetScriptEngine ()->GetDispid (name)` for the owner's state. */
function scriptExists(s: ScriptSession, owner: OwnerId, name: string): boolean {
  return s.scripts.has(owner, name);
}

interface Matchable {
  readonly regex: Regex | null;
  readonly matchAttempts: number;
  readonly executionError: number;
  readonly fields: { readonly script: ByteString };
  readonly scriptFailed: boolean;
}

/** The item's script function was found and has not failed (`dispid != DISPID_UNKNOWN`). */
function dispidKnown(
  s: ScriptSession,
  owner: OwnerId,
  item: { readonly fields: { readonly script: ByteString }; readonly scriptFailed: boolean },
): boolean {
  const script = item.fields.script;
  return script !== "" && !item.scriptFailed && scriptExists(s, owner, script);
}

function lastMatchOf(item: unknown): MatchState | null {
  return (item as { lastMatch?: MatchState | null }).lastMatch ?? null;
}

/**
 * The last match of the item's present pattern (what `t_regexp` remembers):
 * a pattern compiled again since has matched nothing yet.
 */
function patternMatch(item: Matchable): MatchState | null {
  const m = lastMatchOf(item);
  if (m === null) return null;
  if (item.regex !== null && m.regex !== item.regex) return null;
  return m;
}

/**
 * The wildcards an item kept (`wildcards [n]`, made ready for its send-to):
 * a trigger's from its first match of the line, an alias's emptied by a
 * failed match (the core keeps them).
 */
function keptWildcard(item: Matchable, n: number, lowerCase: boolean, sendTo: number): ByteString {
  const m = (item as { kept?: MatchState | null }).kept ?? null;
  if (m === null) return "";
  return fixWildcard(wildcardByNumber(m, n), lowerCase, sendTo);
}

function notImplemented(c: WorldContext, n: number): WorldReturn {
  return raise(`selector ${n} of ${c.name} is not implemented in WebMUSH yet`);
}

/** A Lua value's type name, as `luaL_typename` gives it; "no value" for an absent argument. */
function typeName(v: WorldArg): string {
  if (v === undefined) return "no value";
  if (v === null) return "nil";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return "number";
  if (typeof v === "string" || v instanceof Uint8Array) return "string";
  if (v.kind === "table") return "table";
  return v.what === "lightuserdata"
    ? "userdata"
    : v.what === "cycle" || v.what === "deep"
      ? "table"
      : v.what;
}

/** `get_option_value`: booleans as "1" or "0", nil as "0", numbers and strings as text. */
function optionValue(c: WorldContext, a: WorldArg): string | WorldReturn {
  if (typeof a === "boolean") return a ? "1" : "0";
  if (a === null) return "0";
  if (typeof a === "number") return luaNumberText(a);
  if (typeof a === "string") return a;
  if (a instanceof Uint8Array) return text(a);
  return raise(`bad argument #3 to '${c.name}' (string expected, got ${typeName(a)})`);
}

/** `IsNumber (str, true)`: digits after an optional sign, within a C `long`. */
function isNumber(v: string): boolean {
  if (v === "") return false;
  let i = v[0] === "-" || v[0] === "+" ? 1 : 0;
  for (; i < v.length; i++) {
    const ch = v.charCodeAt(i);
    if (ch < 48 || ch > 57) return false;
  }
  const n = atol(v, false);
  return n >= LONG_MIN && n <= LONG_MAX;
}

/** `atol`: the leading integer, 0 if none; clamped to a C `long` when `clamp`. */
function atol(v: string, clamp = true): number {
  const m = /^[ \t\n\v\f\r]*([-+]?\d+)/.exec(v);
  if (m === null) return 0;
  const n = Number(m[1]);
  if (!clamp) return n;
  return n > LONG_MAX ? LONG_MAX : n < LONG_MIN ? LONG_MIN : n;
}

/** `atof`: the leading decimal number, 0 if none. */
function atof(v: string): number {
  const m = /^[ \t\n\v\f\r]*([-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?)/.exec(v);
  return m === null ? 0 : Number(m[1]);
}

/** One numeric option of an item's table: name, range, and whether scripts may write it. */
interface NumericSpec {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly cannotWrite?: boolean;
}

const isBoolean = (spec: NumericSpec): boolean => spec.min === 0 && spec.max === 0;

function booleans(names: readonly string[], cannotWrite: readonly string[] = []): NumericSpec[] {
  return names.map((name) => ({ name, min: 0, max: 0, cannotWrite: cannotWrite.includes(name) }));
}

const TRIGGER_NUMERIC: readonly NumericSpec[] = [
  { name: "clipboard_arg", min: 0, max: 10 },
  { name: "colour_change_type", min: 0, max: 2 },
  { name: "custom_colour", min: 0, max: MAX_CUSTOM + 1 },
  { name: "lines_to_match", min: 0, max: MAX_RECENT_LINES },
  { name: "match_style", min: 0, max: 0xffff },
  { name: "new_style", min: 0, max: 7 },
  { name: "other_text_colour", min: 0, max: 0xffffff },
  { name: "other_back_colour", min: 0, max: 0xffffff },
  { name: "send_to", min: 0, max: SEND_TO_LAST - 1 },
  { name: "sequence", min: 0, max: 10000 },
  { name: "user", min: LONG_MIN, max: LONG_MAX },
  ...booleans(
    [
      "enabled",
      "expand_variables",
      "ignore_case",
      "keep_evaluating",
      "multi_line",
      "omit_from_log",
      "omit_from_output",
      "regexp",
      "repeat",
      "sound_if_inactive",
      "lowercase_wildcard",
      "temporary",
      "one_shot",
    ],
    ["ignore_case", "regexp"],
  ),
];
const TRIGGER_ALPHA = ["group", "match", "script", "sound", "send", "variable"];

const ALIAS_NUMERIC: readonly NumericSpec[] = [
  { name: "send_to", min: 0, max: SEND_TO_LAST - 1 },
  { name: "sequence", min: 0, max: 10000 },
  { name: "user", min: LONG_MIN, max: LONG_MAX },
  ...booleans(
    [
      "enabled",
      "expand_variables",
      "ignore_case",
      "omit_from_log",
      "omit_from_command_history",
      "omit_from_output",
      "regexp",
      "menu",
      "keep_evaluating",
      "echo_alias",
      "temporary",
      "one_shot",
    ],
    ["ignore_case", "regexp"],
  ),
];
const ALIAS_ALPHA = ["group", "match", "script", "send", "variable"];

// The range of a C `int` copy of 59.9999 is 59: seconds are checked as whole numbers.
const TIMER_NUMERIC: readonly NumericSpec[] = [
  { name: "hour", min: 0, max: 23 },
  { name: "minute", min: 0, max: 59 },
  { name: "second", min: 0, max: 59 },
  { name: "offset_hour", min: 0, max: 23 },
  { name: "offset_minute", min: 0, max: 59 },
  { name: "offset_second", min: 0, max: 59 },
  { name: "send_to", min: 0, max: SEND_TO_LAST - 1 },
  { name: "user", min: LONG_MIN, max: LONG_MAX },
  ...booleans([
    "enabled",
    "at_time",
    "one_shot",
    "omit_from_output",
    "omit_from_log",
    "active_closed",
    "temporary",
  ]),
];
const TIMER_ALPHA = ["group", "script", "send", "variable"];

/** `FindBaseOption`: by name, lower-cased and trimmed. */
function findNumeric(table: readonly NumericSpec[], name: string): NumericSpec | undefined {
  const n = key(name);
  return table.find((s) => s.name === n);
}

function findAlpha(table: readonly string[], name: string): string | undefined {
  const n = key(name);
  return table.find((s) => s === n);
}

/** A numeric option's value as `GetBaseOptionItem` reads it (booleans as 0 or 1). */
function numericValue(fields: Record<string, unknown>, name: string): number {
  const v = fields[name];
  if (typeof v === "boolean") return v ? 1 : 0;
  return typeof v === "number" ? v : 0;
}

/**
 * The checks every numeric option set makes before the value is stored:
 * "y" and "n" for booleans, a whole number, the write restrictions, the
 * range. Returns the value, or a result code.
 */
function checkNumeric(spec: NumericSpec, raw: string): { value: number } | { code: number } {
  let v = raw;
  if (isBoolean(spec)) {
    if (raw === "Y" || raw === "y") v = "1";
    else if (raw === "N" || raw === "n") v = "0";
  }
  if (!isNumber(v)) return { code: E.OptionOutOfRange };
  const value = atol(v);
  if (spec.cannotWrite === true) return { code: E.PluginCannotSetOption };
  const max = isBoolean(spec) ? 1 : spec.max;
  if (value < spec.min || value > max) return { code: E.OptionOutOfRange };
  return { value };
}

/** Alpha options other than `send` lose their line breaks (`SetBaseAlphaOptionItem`). */
function alphaValue(name: string, value: string): string {
  return name === "send" ? value : value.replace(/[\r\n]/g, "");
}

function list(names: readonly string[]): WorldReturn {
  return listOrNil(names);
}

// ------------------------------------------------------------------ triggers

function addTriggerEx(
  s: ScriptSession,
  o: OwnerModel,
  args: {
    name: string;
    match: string;
    send: string;
    flags: number;
    colour: number;
    wildcard: number;
    sound: string;
    script: string;
    sendTo: number;
    sequence: number;
  },
): number {
  const { name, match, flags, sendTo, sequence } = args;
  let internal: string;
  if (name === "") {
    internal = "";
  } else {
    const checked = objectName(name);
    if (checked === null) return E.InvalidObjectLabel;
    internal = checked;
  }
  let replace = false;
  if (internal !== "" && o.triggers.get(internal) !== undefined) {
    if ((flags & TF.replace) !== 0) replace = true;
    else return E.TriggerAlreadyExists;
  }
  if (match === "") return E.TriggerCannotBeEmpty;
  if (sequence < 0 || sequence > 10000) return E.TriggerSequenceOutOfRange;
  if (sendTo < 0 || sendTo >= SEND_TO_LAST) return E.TriggerSendToInvalid;
  // Send to variable needs a label to name the variable.
  if (sendTo === SEND_TO_VARIABLE && internal === "") return E.TriggerLabelNotSpecified;
  if (args.script !== "" && !scriptExists(s, o.id, args.script)) return E.ScriptNameNotLocated;
  const r = o.triggers.add(
    {
      name,
      match,
      send: args.send,
      custom_colour: args.colour < 0 || args.colour >= MAX_CUSTOM ? 0 : args.colour + 1,
      ignore_case: (flags & TF.ignoreCase) !== 0,
      omit_from_output: (flags & TF.omitFromOutput) !== 0,
      keep_evaluating: (flags & TF.keepEvaluating) !== 0,
      omit_from_log: (flags & TF.omitFromLog) !== 0,
      enabled: (flags & TF.enabled) !== 0,
      regexp: (flags & TF.regexp) !== 0,
      expand_variables: (flags & TF.expandVariables) !== 0,
      temporary: (flags & TF.temporary) !== 0,
      lowercase_wildcard: (flags & TF.lowercaseWildcard) !== 0,
      one_shot: (flags & TF.oneShot) !== 0,
      script: args.script,
      clipboard_arg: args.wildcard < 0 || args.wildcard > 10 ? 0 : args.wildcard,
      sound: args.sound,
      send_to: sendTo,
      sequence,
      // MUSHclient names the variable after the label it was given.
      variable: name,
    },
    { replace },
  );
  return r.code;
}

function getTrigger(o: OwnerModel | undefined, name: string): WorldReturn {
  const t = o?.triggers.get(key(name));
  if (t === undefined) return [E.TriggerNotFound, null, null, null, null, null, null, null];
  const f = t.fields;
  let flags = 0;
  if (f.ignore_case) flags |= TF.ignoreCase;
  if (f.omit_from_output) flags |= TF.omitFromOutput;
  if (f.keep_evaluating) flags |= TF.keepEvaluating;
  // MUSHclient reports omit-from-log with the omit-from-output bit.
  if (f.omit_from_log) flags |= TF.omitFromOutput;
  if (f.enabled) flags |= TF.enabled;
  if (f.regexp) flags |= TF.regexp;
  if (f.lowercase_wildcard) flags |= TF.lowercaseWildcard;
  if (f.one_shot) flags |= TF.oneShot;
  return [
    E.OK,
    lstr(f.match),
    lstr(f.send),
    toShort(flags),
    f.custom_colour === 0 ? -1 : toShort(f.custom_colour - 1),
    f.clipboard_arg,
    lstr(f.sound),
    lstr(f.script),
  ];
}

function triggerInfo(
  c: WorldContext,
  s: ScriptSession,
  o: OwnerModel,
  name: string,
  which: number,
): WorldReturn {
  const t = o.triggers.get(key(name));
  if (t === undefined) return null;
  const f = t.fields;
  if (which >= 101 && which <= 110) {
    return lstr(keptWildcard(t, which % 10, f.lowercase_wildcard, f.send_to));
  }
  switch (which) {
    case 1:
      return lstr(f.match);
    case 2:
      return lstr(f.send);
    case 3:
      return lstr(f.sound);
    case 4:
      return lstr(f.script);
    case 5:
      return f.omit_from_log;
    case 6:
      return f.omit_from_output;
    case 7:
      return f.keep_evaluating;
    case 8:
      return f.enabled;
    case 9:
      return f.regexp;
    case 10:
      return f.ignore_case;
    case 11:
      return f.repeat;
    case 12:
      return f.sound_if_inactive;
    case 13:
      return f.expand_variables;
    case 14:
      return toShort(f.clipboard_arg);
    case 15:
      return toShort(f.send_to);
    case 16:
      return toShort(f.sequence);
    case 17:
      return toShort(f.match_style);
    case 18:
      return toShort(f.new_style);
    case 19:
      return f.custom_colour === 0 ? -1 : toShort(f.custom_colour - 1);
    case 20:
      return t.invocations;
    case 21:
      return t.matched;
    case 22:
      return date(t.whenMatched);
    case 23:
      return f.temporary;
    case 24:
      return notImplemented(c, which);
    case 25:
      return f.lowercase_wildcard;
    case 26:
      return lstr(f.group);
    case 27:
      return lstr(f.variable);
    case 28:
      return f.user;
    case 29:
      return f.other_text_colour;
    case 30:
      return f.other_back_colour;
    case 31:
      return patternMatch(t)?.count ?? 0;
    case 32:
      return lstr(patternMatch(t)?.subject ?? "");
    case 33:
      return t.executing;
    case 34:
      return dispidKnown(s, o.id, t);
    case 35:
      // the pattern's run-time failure (0 for none)
      return t.executionError;
    case 36:
      return f.one_shot;
    case 37:
      // Seconds spent matching, by the high-resolution clock (`iTimeTaken`
      // over the counter's frequency); nothing while there is no pattern.
      return t.regex === null ? null : t.matchTime / 1000;
    case 38:
      return t.matchAttempts;
    default:
      return null;
  }
}

function triggerOption(o: OwnerModel, name: string, option: string): WorldReturn {
  const t = o.triggers.get(key(name));
  if (t === undefined) return null;
  const fields = t.fields as unknown as Record<string, unknown>;
  const spec = findNumeric(TRIGGER_NUMERIC, option);
  if (spec !== undefined) return numericValue(fields, spec.name);
  const alpha = findAlpha(TRIGGER_ALPHA, option);
  if (alpha !== undefined) return lstr(String(fields[alpha] ?? ""));
  return null;
}

function setTriggerOption(
  s: ScriptSession,
  o: OwnerModel,
  name: string,
  option: string,
  value: string,
): number {
  const internal = key(name);
  const t = o.triggers.get(internal);
  if (t === undefined) return E.TriggerNotFound;
  const spec = findNumeric(TRIGGER_NUMERIC, option);
  if (spec !== undefined) {
    const checked = checkNumeric(spec, value);
    if ("code" in checked) return checked.code;
    const v = checked.value;
    if (spec.name === "multi_line") {
      // The pattern is compiled again with the new setting.
      return o.triggers.update(internal, { multi_line: v !== 0 });
    }
    patch(t, { [spec.name]: isBoolean(spec) ? v !== 0 : v });
    if (spec.name === "sequence") resort(o.triggers);
    return E.OK;
  }
  const alpha = findAlpha(TRIGGER_ALPHA, option);
  if (alpha === undefined) return E.UnknownOption;
  const stored = alphaValue(alpha, value);
  if (alpha === "match") {
    if (value === "") return E.TriggerCannotBeEmpty;
    // The pattern is compiled from the value as given; the text kept has no line breaks.
    const code = o.triggers.update(internal, { match: value });
    if (code !== E.OK) return code;
    if (stored !== value) {
      patch(t, { match: stored });
      resort(o.triggers);
    }
    return E.OK;
  }
  if (alpha === "script" && value !== "") {
    if (!scriptExists(s, o.id, value)) return E.ScriptNameNotLocated;
    (t as { scriptFailed: boolean }).scriptFailed = false;
  }
  patch(t, { [alpha]: stored });
  return E.OK;
}

function triggerWildcard(o: OwnerModel, name: string, wildcard: string): WorldReturn {
  const t = o.triggers.get(key(name));
  if (t === undefined || wildcard === "") return null;
  const m = patternMatch(t);
  return lstr(m === null ? "" : wildcardByName(m, wildcard));
}

// ------------------------------------------------------------------ aliases

function addAlias(
  s: ScriptSession,
  o: OwnerModel,
  name: string,
  match: string,
  send: string,
  flags: number,
  script: string,
): number {
  let internal = "";
  if (name !== "") {
    const checked = objectName(name);
    if (checked === null) return E.InvalidObjectLabel;
    internal = checked;
  }
  let replace = false;
  if (internal !== "" && o.aliases.get(internal) !== undefined) {
    if ((flags & AF.replace) !== 0) replace = true;
    else return E.AliasAlreadyExists;
  }
  if (match === "") return E.AliasCannotBeEmpty;
  if (script !== "" && !scriptExists(s, o.id, script)) return E.ScriptNameNotLocated;
  const sendTo =
    (flags & AF.speedWalk) !== 0
      ? SEND_TO_SPEEDWALK
      : (flags & AF.queue) !== 0
        ? SEND_TO_COMMAND_QUEUE
        : SEND_TO_WORLD;
  const r = o.aliases.add(
    {
      name,
      match,
      send,
      ignore_case: (flags & AF.ignoreCase) !== 0,
      enabled: (flags & AF.enabled) !== 0,
      omit_from_log: (flags & AF.omitFromLog) !== 0,
      regexp: (flags & AF.regexp) !== 0,
      omit_from_output: (flags & AF.omitFromOutput) !== 0,
      expand_variables: (flags & AF.expandVariables) !== 0,
      menu: (flags & AF.menu) !== 0,
      temporary: (flags & AF.temporary) !== 0,
      one_shot: (flags & AF.oneShot) !== 0,
      keep_evaluating: (flags & AF.keepEvaluating) !== 0,
      script,
      send_to: sendTo,
    },
    { replace },
  );
  return r.code;
}

function getAlias(o: OwnerModel | undefined, name: string): WorldReturn {
  const a = o?.aliases.get(key(name));
  if (a === undefined) return [E.AliasNotFound, null, null, null, null];
  const f = a.fields;
  let flags = 0;
  if (f.enabled) flags |= AF.enabled;
  if (f.ignore_case) flags |= AF.ignoreCase;
  if (f.omit_from_log) flags |= AF.omitFromLog;
  if (f.regexp) flags |= AF.regexp;
  if (f.omit_from_output) flags |= AF.omitFromOutput;
  if (f.expand_variables) flags |= AF.expandVariables;
  if (f.send_to === SEND_TO_SPEEDWALK) flags |= AF.speedWalk;
  if (f.send_to === SEND_TO_COMMAND_QUEUE) flags |= AF.queue;
  if (f.menu) flags |= AF.menu;
  if (f.temporary) flags |= AF.temporary;
  if (f.one_shot) flags |= AF.oneShot;
  return [E.OK, lstr(f.match), lstr(f.send), toShort(flags), lstr(f.script)];
}

function aliasInfo(
  c: WorldContext,
  s: ScriptSession,
  o: OwnerModel,
  name: string,
  which: number,
): WorldReturn {
  const a = o.aliases.get(key(name));
  if (a === undefined) return null;
  const f = a.fields;
  if (which >= 101 && which <= 110) return lstr(keptWildcard(a, which % 10, false, f.send_to));
  switch (which) {
    case 1:
      return lstr(f.match);
    case 2:
      return lstr(f.send);
    case 3:
      return lstr(f.script);
    case 4:
      return f.omit_from_log;
    case 5:
      return f.omit_from_output;
    case 6:
      return f.enabled;
    case 7:
      return f.regexp;
    case 8:
      return f.ignore_case;
    case 9:
      return f.expand_variables;
    case 10:
      return a.invocations;
    case 11:
      return a.matched;
    case 12:
      return f.menu ? 1 : 0;
    case 13:
      return date(a.whenMatched);
    case 14:
      return f.temporary;
    case 15:
      return notImplemented(c, which);
    case 16:
      return lstr(f.group);
    case 17:
      return lstr(f.variable);
    case 18:
      return f.send_to;
    case 19:
      return f.keep_evaluating;
    case 20:
      return f.sequence;
    case 21:
      return f.echo_alias;
    case 22:
      return f.omit_from_command_history;
    case 23:
      return f.user;
    case 24:
      return patternMatch(a)?.count ?? 0;
    case 25:
      return lstr(patternMatch(a)?.subject ?? "");
    case 26:
      return a.executing;
    case 27:
      return dispidKnown(s, o.id, a);
    case 28:
      return a.executionError;
    case 29:
      return f.one_shot;
    case 30:
      // Seconds spent matching, as a trigger's selector 37.
      return a.regex === null ? null : a.matchTime / 1000;
    case 31:
      return a.matchAttempts;
    default:
      return null;
  }
}

function aliasOption(o: OwnerModel, name: string, option: string): WorldReturn {
  const a = o.aliases.get(key(name));
  if (a === undefined) return null;
  const fields = a.fields as unknown as Record<string, unknown>;
  const spec = findNumeric(ALIAS_NUMERIC, option);
  if (spec !== undefined) return numericValue(fields, spec.name);
  const alpha = findAlpha(ALIAS_ALPHA, option);
  if (alpha !== undefined) return lstr(String(fields[alpha] ?? ""));
  return null;
}

function setAliasOption(
  s: ScriptSession,
  o: OwnerModel,
  name: string,
  option: string,
  value: string,
): number {
  const internal = key(name);
  const a = o.aliases.get(internal);
  if (a === undefined) return E.AliasNotFound;
  const spec = findNumeric(ALIAS_NUMERIC, option);
  if (spec !== undefined) {
    const checked = checkNumeric(spec, value);
    if ("code" in checked) return checked.code;
    const v = checked.value;
    patch(a, { [spec.name]: isBoolean(spec) ? v !== 0 : v });
    if (spec.name === "sequence") resort(o.aliases);
    return E.OK;
  }
  const alpha = findAlpha(ALIAS_ALPHA, option);
  if (alpha === undefined) return E.UnknownOption;
  const stored = alphaValue(alpha, value);
  if (alpha === "match") {
    if (value === "") return E.AliasCannotBeEmpty;
    const code = o.aliases.update(internal, { match: value });
    if (code !== E.OK) return code;
    if (stored !== value) {
      patch(a, { match: stored });
      resort(o.aliases);
    }
    return E.OK;
  }
  if (alpha === "script" && value !== "") {
    if (!scriptExists(s, o.id, value)) return E.ScriptNameNotLocated;
    (a as { scriptFailed: boolean }).scriptFailed = false;
  }
  patch(a, { [alpha]: stored });
  return E.OK;
}

function aliasWildcard(o: OwnerModel, name: string, wildcard: string): WorldReturn {
  const a = o.aliases.get(key(name));
  if (a === undefined || wildcard === "") return null;
  const m = patternMatch(a);
  return lstr(m === null ? "" : wildcardByName(m, wildcard));
}

// ------------------------------------------------------------------ timers

function addTimer(
  s: ScriptSession,
  o: OwnerModel,
  name: string,
  hour: number,
  minute: number,
  second: number,
  send: string,
  flags: number,
  script: string,
): number {
  let internal = "";
  if (name !== "") {
    const checked = objectName(name);
    if (checked === null) return E.InvalidObjectLabel;
    internal = checked;
  }
  let replace = false;
  if (internal !== "" && o.timers.get(internal) !== undefined) {
    if ((flags & MF.replace) !== 0) replace = true;
    else return E.TimerAlreadyExists;
  }
  if (hour < 0 || hour > 23) return E.TimeInvalid;
  if (minute < 0 || minute > 59) return E.TimeInvalid;
  if (!(second >= 0 && second <= 59.9999)) return E.TimeInvalid;
  const atTime = (flags & MF.atTime) !== 0;
  // An interval timer cannot have a zero interval.
  if (hour === 0 && minute === 0 && second === 0 && !atTime) return E.TimeInvalid;
  if (script !== "" && !scriptExists(s, o.id, script)) return E.ScriptNameNotLocated;
  const sendTo =
    (flags & MF.speedWalk) !== 0
      ? SEND_TO_SPEEDWALK
      : (flags & MF.note) !== 0
        ? SEND_TO_OUTPUT
        : SEND_TO_WORLD;
  const when = atTime
    ? { at_hour: hour, at_minute: minute, at_second: second }
    : { every_hour: hour, every_minute: minute, every_second: second };
  const r = o.timers.add(
    {
      name,
      ...when,
      at_time: atTime,
      send,
      enabled: (flags & MF.enabled) !== 0,
      one_shot: (flags & MF.oneShot) !== 0,
      temporary: (flags & MF.temporary) !== 0,
      active_closed: (flags & MF.activeWhenClosed) !== 0,
      script,
      send_to: sendTo,
    },
    { replace },
  );
  return r.code;
}

function getTimer(o: OwnerModel | undefined, name: string): WorldReturn {
  const t = o?.timers.get(key(name));
  if (t === undefined) return [E.TimerNotFound, null, null, null, null, null, null];
  const f = t.fields;
  let flags = 0;
  if (f.enabled) flags |= MF.enabled;
  if (f.one_shot) flags |= MF.oneShot;
  if (f.send_to === SEND_TO_SPEEDWALK) flags |= MF.speedWalk;
  if (f.send_to === SEND_TO_OUTPUT) flags |= MF.note;
  if (f.active_closed) flags |= MF.activeWhenClosed;
  return [
    E.OK,
    toShort(f.at_time ? f.at_hour : f.every_hour),
    toShort(f.at_time ? f.at_minute : f.every_minute),
    f.at_time ? f.at_second : f.every_second,
    lstr(f.send),
    toShort(flags),
    lstr(f.script),
  ];
}

function timerInfo(
  c: WorldContext,
  s: ScriptSession,
  o: OwnerModel,
  name: string,
  which: number,
): WorldReturn {
  const t = o.timers.get(key(name));
  if (t === undefined) return null;
  const f = t.fields;
  switch (which) {
    case 1:
      return toShort(f.at_time ? f.at_hour : f.every_hour);
    case 2:
      return toShort(f.at_time ? f.at_minute : f.every_minute);
    case 3:
      return f.at_time ? f.at_second : f.every_second;
    case 4:
      return lstr(f.send);
    case 5:
      return lstr(f.script);
    case 6:
      return f.enabled;
    case 7:
      return f.one_shot;
    case 8:
      return f.at_time;
    case 9:
      return t.invocations;
    case 10:
      return t.matched;
    case 11:
      return date(t.whenFired);
    case 12:
      return date(t.fireTime);
    case 13: {
      const now = s.clock.now();
      return t.fireTime < now ? 0 : (t.fireTime - now) / 1000;
    }
    case 14:
      return f.temporary;
    case 15:
      return f.send_to === SEND_TO_SPEEDWALK;
    case 16:
      return f.send_to === SEND_TO_OUTPUT;
    case 17:
      return f.active_closed;
    case 18:
      return notImplemented(c, which);
    case 19:
      return lstr(f.group);
    case 20:
      return f.send_to;
    case 21:
      return f.user;
    case 22:
      return lstr(f.name);
    case 23:
      return f.omit_from_output;
    case 24:
      return f.omit_from_log;
    case 25:
      return t.executing;
    case 26:
      return dispidKnown(s, o.id, t);
    default:
      return null;
  }
}

function timerOption(o: OwnerModel, name: string, option: string): WorldReturn {
  const t = o.timers.get(key(name));
  if (t === undefined) return null;
  const f = t.fields;
  const fields = f as unknown as Record<string, unknown>;
  const spec = findNumeric(TIMER_NUMERIC, option);
  if (spec !== undefined) {
    switch (spec.name) {
      case "hour":
        return f.at_time ? f.at_hour : f.every_hour;
      case "minute":
        return f.at_time ? f.at_minute : f.every_minute;
      case "second":
        return f.at_time ? f.at_second : f.every_second;
      default:
        return numericValue(fields, spec.name);
    }
  }
  const alpha = findAlpha(TIMER_ALPHA, option);
  if (alpha !== undefined) return lstr(String(fields[alpha] ?? ""));
  return null;
}

/** Where a timer option is stored: the table's `hour`, `minute`, `second` are the "at" fields. */
const TIMER_FIELD: Readonly<Record<string, string>> = {
  hour: "at_hour",
  minute: "at_minute",
  second: "at_second",
};

function setTimerOption(
  s: ScriptSession,
  o: OwnerModel,
  name: string,
  option: string,
  value: string,
): number {
  const internal = key(name);
  const t = o.timers.get(internal);
  if (t === undefined) return E.TimerNotFound;
  const spec = findNumeric(TIMER_NUMERIC, option);
  if (spec !== undefined) {
    let v = value;
    if (isBoolean(spec)) {
      if (value === "Y" || value === "y") v = "1";
      else if (value === "N" || value === "n") v = "0";
    }
    let iValue: number;
    let fValue = 0;
    if (spec.name === "second") {
      // Seconds may have a fraction and are not checked as a whole number.
      fValue = atof(v);
      iValue = atol(v);
    } else {
      if (!isNumber(v)) return E.OptionOutOfRange;
      iValue = atol(v);
    }
    const max = isBoolean(spec) ? 1 : spec.max;
    if (iValue < spec.min || iValue > max) return E.OptionOutOfRange;
    const before = t.fields;
    const field = TIMER_FIELD[spec.name] ?? spec.name;
    patch(t, { [field]: isBoolean(spec) ? iValue !== 0 : iValue });
    const f = t.fields;
    if (!f.at_time) {
      // An interval timer's hour, minute and second are its interval.
      if (spec.name === "hour") {
        patch(t, { every_hour: iValue });
        o.timers.reset(internal);
      } else if (spec.name === "minute") {
        patch(t, { every_minute: iValue });
        o.timers.reset(internal);
      } else if (spec.name === "second") {
        patch(t, { every_second: fValue });
        o.timers.reset(internal);
      }
    } else if (spec.name === "second") {
      patch(t, { at_second: fValue });
    }
    if (spec.name === "at_time" && before.at_time !== f.at_time) {
      // The hour, minute and second are copied from the old form into the new one.
      const g = t.fields;
      if (!g.at_time) {
        patch(t, { every_hour: g.at_hour, every_minute: g.at_minute, every_second: g.at_second });
      } else {
        patch(t, { at_hour: g.every_hour, at_minute: g.every_minute, at_second: g.every_second });
      }
      o.timers.reset(internal);
    }
    return E.OK;
  }
  const alpha = findAlpha(TIMER_ALPHA, option);
  if (alpha === undefined) return E.UnknownOption;
  if (alpha === "script" && value !== "") {
    if (!scriptExists(s, o.id, value)) return E.ScriptNameNotLocated;
    (t as { scriptFailed: boolean }).scriptFailed = false;
  }
  patch(t, { [alpha]: alphaValue(alpha, value) });
  return E.OK;
}

/** The DoAfter family: the core's `DoAfterSpecial`, for the calling owner. */
function doAfterSpecial(c: WorldContext, seconds: number, send: string, sendTo: number) {
  return asCaller(c, (s) => s.core.doAfterSpecial(seconds, send, sendTo));
}

// ------------------------------------------------------------------ groups

interface Grouped {
  readonly internalName: ByteString;
  readonly executing: boolean;
  readonly fields: { readonly group: ByteString; readonly enabled: boolean };
}

interface GroupStore<T extends Grouped> {
  ordered(): readonly T[];
  delete(internalName: ByteString): number;
}

function enableGroup<T extends Grouped>(store: GroupStore<T>, group: string, on: boolean): number {
  if (group === "") return 0;
  let n = 0;
  for (const item of store.ordered()) {
    if (item.fields.group !== group) continue;
    patch(item, { enabled: on });
    n++;
  }
  return n;
}

function deleteGroup<T extends Grouped>(store: GroupStore<T>, group: string): number {
  if (group === "") return 0;
  const names = store
    .ordered()
    .filter((i) => i.fields.group === group && !i.executing)
    .map((i) => i.internalName);
  for (const n of names) store.delete(n);
  return names.length;
}

function deleteTemporary<
  T extends { internalName: ByteString; executing: boolean; fields: { temporary: boolean } },
>(store: { ordered(): readonly T[]; delete(n: ByteString): number }): number {
  const names = store
    .ordered()
    .filter((i) => i.fields.temporary && !i.executing)
    .map((i) => i.internalName);
  for (const n of names) store.delete(n);
  return names.length;
}

/** `EnableTrigger`, `EnableAlias`, `EnableTimer`. */
function enableOne(
  item: { readonly fields: { readonly enabled: boolean } } | undefined,
  on: boolean,
  notFound: number,
): number {
  if (item === undefined) return notFound;
  if (item.fields.enabled !== on) patch(item, { enabled: on });
  return E.OK;
}

// ------------------------------------------------------------------ registry

type Mine = { s: ScriptSession; o: OwnerModel | undefined };

/** A function of the calling owner's items. */
function forMine(
  body: (m: Mine & { o: OwnerModel }, c: WorldContext, a: readonly WorldArg[]) => WorldReturn,
  absent: WorldReturn,
) {
  return done((c, a) => {
    const m = mine(c);
    if (m.o === undefined) return absent;
    return body({ s: m.s, o: m.o }, c, a);
  });
}

/** A GetPlugin... form: the first argument picks the owner, nil for an unknown plugin. */
function forPlugin(
  body: (
    m: { s: ScriptSession; o: OwnerModel },
    c: WorldContext,
    a: readonly WorldArg[],
  ) => WorldReturn,
) {
  return done((c, a) => {
    const { s, owner } = ctx(c);
    const o = pluginStuff(s, str(a[0]), owner);
    if (o === undefined) return null;
    return body({ s, o }, c, a.slice(1));
  });
}

/** Runs a Set...Option with the third argument read as `get_option_value` reads it. */
function withOptionValue(
  c: WorldContext,
  a: readonly WorldArg[],
  body: (value: string) => number,
): WorldReturn {
  const v = optionValue(c, a[2]);
  if (typeof v !== "string") return v;
  return body(v);
}

export const ITEM_FUNCTIONS: Registry = {
  // ------------------------------------------------------------ triggers
  "world.AddTrigger": forMine(
    ({ s, o }, _c, a) =>
      addTriggerEx(s, o, {
        name: str(a[0]),
        match: str(a[1]),
        send: str(a[2]),
        flags: toLong(num(a[3])),
        colour: toShort(num(a[4])),
        wildcard: toShort(num(a[5])),
        sound: str(a[6]),
        script: str(a[7]),
        sendTo: SEND_TO_WORLD,
        sequence: DEFAULT_TRIGGER_SEQUENCE,
      }),
    E.NoSuchPlugin,
  ),
  "world.AddTriggerEx": forMine(
    ({ s, o }, _c, a) =>
      addTriggerEx(s, o, {
        name: str(a[0]),
        match: str(a[1]),
        send: str(a[2]),
        flags: toLong(num(a[3])),
        colour: toShort(num(a[4])),
        wildcard: toShort(num(a[5])),
        sound: str(a[6]),
        script: str(a[7]),
        sendTo: toShort(num(a[8])),
        sequence: toShort(num(a[9])),
      }),
    E.NoSuchPlugin,
  ),
  "world.DeleteTrigger": forMine(
    ({ o }, _c, a) => o.triggers.delete(key(str(a[0]))),
    E.TriggerNotFound,
  ),
  "world.EnableTrigger": forMine(
    ({ o }, _c, a) => enableOne(o.triggers.get(key(str(a[0]))), bool(a[1]), E.TriggerNotFound),
    E.TriggerNotFound,
  ),
  "world.GetTrigger": done((c, a) => getTrigger(mine(c).o, str(a[0]))),
  "world.GetTriggerInfo": forMine(
    ({ s, o }, c, a) => triggerInfo(c, s, o, str(a[0]), toShort(num(a[1]))),
    null,
  ),
  "world.GetTriggerList": forMine(({ o }) => list(o.triggers.names()), null),
  "world.GetTriggerOption": forMine(({ o }, _c, a) => triggerOption(o, str(a[0]), str(a[1])), null),
  "world.SetTriggerOption": forMine(
    ({ s, o }, c, a) =>
      withOptionValue(c, a, (v) => setTriggerOption(s, o, str(a[0]), str(a[1]), v)),
    E.TriggerNotFound,
  ),
  "world.IsTrigger": forMine(
    ({ o }, _c, a) => (o.triggers.get(key(str(a[0]))) === undefined ? E.TriggerNotFound : E.OK),
    E.TriggerNotFound,
  ),
  "world.EnableTriggerGroup": forMine(
    ({ o }, _c, a) => enableGroup(o.triggers, str(a[0]), bool(a[1])),
    0,
  ),
  "world.DeleteTriggerGroup": forMine(({ o }, _c, a) => deleteGroup(o.triggers, str(a[0])), 0),
  "world.DeleteTemporaryTriggers": forMine(({ o }) => deleteTemporary(o.triggers), 0),
  "world.GetTriggerWildcard": forMine(
    ({ o }, _c, a) => triggerWildcard(o, str(a[0]), str(a[1])),
    null,
  ),
  "world.StopEvaluatingTriggers": done((c, a) => {
    const { s } = ctx(c);
    s.core.stopEvaluatingTriggers(bool(a[0]));
    return undefined;
  }),

  // ------------------------------------------------------------ aliases
  "world.AddAlias": forMine(
    ({ s, o }, _c, a) =>
      addAlias(s, o, str(a[0]), str(a[1]), str(a[2]), toLong(num(a[3])), str(a[4])),
    E.NoSuchPlugin,
  ),
  "world.DeleteAlias": forMine(({ o }, _c, a) => o.aliases.delete(key(str(a[0]))), E.AliasNotFound),
  "world.EnableAlias": forMine(
    ({ o }, _c, a) => enableOne(o.aliases.get(key(str(a[0]))), bool(a[1]), E.AliasNotFound),
    E.AliasNotFound,
  ),
  "world.GetAlias": done((c, a) => getAlias(mine(c).o, str(a[0]))),
  "world.GetAliasInfo": forMine(
    ({ s, o }, c, a) => aliasInfo(c, s, o, str(a[0]), toShort(num(a[1]))),
    null,
  ),
  "world.GetAliasList": forMine(({ o }) => list(o.aliases.names()), null),
  "world.GetAliasOption": forMine(({ o }, _c, a) => aliasOption(o, str(a[0]), str(a[1])), null),
  "world.SetAliasOption": forMine(
    ({ s, o }, c, a) => withOptionValue(c, a, (v) => setAliasOption(s, o, str(a[0]), str(a[1]), v)),
    E.AliasNotFound,
  ),
  "world.IsAlias": forMine(
    ({ o }, _c, a) => (o.aliases.get(key(str(a[0]))) === undefined ? E.AliasNotFound : E.OK),
    E.AliasNotFound,
  ),
  "world.EnableAliasGroup": forMine(
    ({ o }, _c, a) => enableGroup(o.aliases, str(a[0]), bool(a[1])),
    0,
  ),
  "world.DeleteAliasGroup": forMine(({ o }, _c, a) => deleteGroup(o.aliases, str(a[0])), 0),
  "world.DeleteTemporaryAliases": forMine(({ o }) => deleteTemporary(o.aliases), 0),
  "world.GetAliasWildcard": forMine(({ o }, _c, a) => aliasWildcard(o, str(a[0]), str(a[1])), null),

  // ------------------------------------------------------------ timers
  "world.AddTimer": forMine(
    ({ s, o }, _c, a) =>
      addTimer(
        s,
        o,
        str(a[0]),
        toShort(num(a[1])),
        toShort(num(a[2])),
        num(a[3]),
        str(a[4]),
        toLong(num(a[5])),
        str(a[6]),
      ),
    E.NoSuchPlugin,
  ),
  "world.DeleteTimer": forMine(({ o }, _c, a) => o.timers.delete(key(str(a[0]))), E.TimerNotFound),
  "world.EnableTimer": forMine(
    ({ o }, _c, a) => enableOne(o.timers.get(key(str(a[0]))), bool(a[1]), E.TimerNotFound),
    E.TimerNotFound,
  ),
  "world.GetTimer": done((c, a) => getTimer(mine(c).o, str(a[0]))),
  "world.GetTimerInfo": forMine(
    ({ s, o }, c, a) => timerInfo(c, s, o, str(a[0]), toShort(num(a[1]))),
    null,
  ),
  "world.GetTimerList": forMine(({ o }) => list(o.timers.names()), null),
  "world.GetTimerOption": forMine(({ o }, _c, a) => timerOption(o, str(a[0]), str(a[1])), null),
  "world.SetTimerOption": forMine(
    ({ s, o }, c, a) => withOptionValue(c, a, (v) => setTimerOption(s, o, str(a[0]), str(a[1]), v)),
    E.TimerNotFound,
  ),
  "world.IsTimer": forMine(
    ({ o }, _c, a) => (o.timers.get(key(str(a[0]))) === undefined ? E.TimerNotFound : E.OK),
    E.TimerNotFound,
  ),
  "world.ResetTimer": forMine(({ o }, _c, a) => o.timers.reset(key(str(a[0]))), E.TimerNotFound),
  "world.ResetTimers": forMine(({ o }) => {
    o.timers.resetAll();
    return undefined;
  }, undefined),
  "world.EnableTimerGroup": forMine(
    ({ o }, _c, a) => enableGroup(o.timers, str(a[0]), bool(a[1])),
    0,
  ),
  "world.DeleteTimerGroup": forMine(({ o }, _c, a) => deleteGroup(o.timers, str(a[0])), 0),
  "world.DeleteTemporaryTimers": forMine(({ o }) => deleteTemporary(o.timers), 0),
  "world.DoAfter": done((c, a) => doAfterSpecial(c, num(a[0]), str(a[1]), SEND_TO_WORLD)),
  "world.DoAfterNote": done((c, a) => doAfterSpecial(c, num(a[0]), str(a[1]), SEND_TO_OUTPUT)),
  "world.DoAfterSpeedWalk": done((c, a) =>
    doAfterSpecial(c, num(a[0]), str(a[1]), SEND_TO_SPEEDWALK),
  ),
  "world.DoAfterSpecial": done((c, a) =>
    doAfterSpecial(c, num(a[0]), str(a[1]), toShort(num(a[2]))),
  ),

  // ------------------------------------------------------------ all three
  "world.EnableGroup": forMine(({ o }, _c, a) => {
    const group = str(a[0]);
    const on = bool(a[1]);
    return (
      enableGroup(o.triggers, group, on) +
      enableGroup(o.aliases, group, on) +
      enableGroup(o.timers, group, on)
    );
  }, 0),
  "world.DeleteGroup": forMine(({ o }, _c, a) => {
    const group = str(a[0]);
    return (
      deleteGroup(o.triggers, group) + deleteGroup(o.aliases, group) + deleteGroup(o.timers, group)
    );
  }, 0),

  // ------------------------------------------------------------ other plugins' items
  "world.GetPluginTriggerInfo": forPlugin(({ s, o }, c, a) =>
    triggerInfo(c, s, o, str(a[0]), toShort(num(a[1]))),
  ),
  "world.GetPluginTriggerList": forPlugin(({ o }) => list(o.triggers.names())),
  "world.GetPluginTriggerOption": forPlugin(({ o }, _c, a) =>
    triggerOption(o, str(a[0]), str(a[1])),
  ),
  "world.GetPluginAliasInfo": forPlugin(({ s, o }, c, a) =>
    aliasInfo(c, s, o, str(a[0]), toShort(num(a[1]))),
  ),
  "world.GetPluginAliasList": forPlugin(({ o }) => list(o.aliases.names())),
  "world.GetPluginAliasOption": forPlugin(({ o }, _c, a) => aliasOption(o, str(a[0]), str(a[1]))),
  "world.GetPluginTimerInfo": forPlugin(({ s, o }, c, a) =>
    timerInfo(c, s, o, str(a[0]), toShort(num(a[1]))),
  ),
  "world.GetPluginTimerList": forPlugin(({ o }) => list(o.timers.names())),
  "world.GetPluginTimerOption": forPlugin(({ o }, _c, a) => timerOption(o, str(a[0]), str(a[1]))),
};
