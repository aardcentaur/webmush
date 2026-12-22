// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The page's requests that read or change the open world, answered from the
// core's model and the loader through the calls world functions use. Each
// returns the request's result or the error the reply carries; the worker
// (worker-engine.ts) runs them between tasks and posts the reply.

import type { Bytes } from "../protocol/envelope.ts";
import type { Line, Run } from "../protocol/lines.ts";
import type {
  ItemFields,
  ItemType,
  LoadMessage,
  PluginInfo,
  PluginLoadReport,
  RequestError,
  RequestTypes,
} from "../protocol/requests.ts";
import type { BufferLine, BufferRun } from "./api/core.ts";
import type {
  KeyDescription,
  LoadMessage as LoaderMessage,
  PluginLoadResult,
} from "./api/loader.ts";
import type { OwnerModel, PluginModel } from "./api/model.ts";
import { REGEX_COMPILE } from "./api/regex.ts";
import { ALIAS_DEFAULTS, TIMER_DEFAULTS, TRIGGER_DEFAULTS } from "./core/model.ts";
import { asciiLower, convertToRegularExpression, isValidLabel } from "./core/text.ts";
import { regexOf } from "./script/session.ts";
import { bytes, text } from "./script/bytes.ts";
import type { WorldEngine } from "./script/start.ts";
import { PLUGIN_CODES } from "./script/world-loader.ts";
import { WORLD_CONSTANTS } from "./script/world-table.ts";
import { changeKeypad, isKeypadOption, keypadOptions, keypadTable } from "./worker-keypad.ts";
import {
  changeMacro,
  isMacroOption,
  type Macro,
  macroDescriptions,
  macroOptions,
  macroTable,
} from "./worker-macros.ts";

/** A request's outcome: its result, or why it failed. */
export type Answer<T> = { readonly ok: T } | { readonly error: RequestError };

const fail = (code: RequestError["code"], message: string): { error: RequestError } => ({
  error: { code, message },
});

/** MUSHclient's descriptions of its result codes, as `ErrorDesc` gives them. */
const DESCRIPTIONS: ReadonlyMap<number, string> = new Map(
  (WORLD_CONSTANTS.find(([name]) => name === "error_desc")?.[1] ?? []).map(
    ([k, v]) => [Number(k), String(v)] as const,
  ),
);

/** Why a world function's result code refused something, in MUSHclient's words, lower-cased. */
export function because(code: number): string {
  const d = DESCRIPTIONS.get(code);
  if (d === undefined) return `MUSHclient's result code ${code}`;
  return d.charAt(0).toLowerCase() + d.slice(1).replace(/[.!]+$/, "");
}

/** An item's fields as the protocol carries them: strings as bytes. */
export function itemFields(source: object): Record<string, Bytes | number | boolean> {
  const fields: Record<string, Bytes | number | boolean> = {};
  for (const [k, v] of Object.entries(source)) {
    if (typeof v === "string") fields[k] = bytes(v);
    else if (typeof v === "number" || typeof v === "boolean") fields[k] = v;
  }
  return fields;
}

// ---------------------------------------------------------------------------
// Options

/** Options the page may neither read nor set. */
const PASSWORDS = new Set(["password", "proxy_password"]);

/** Every option of the open world, and the keypad strings, as `getOptions` gives them. */
export function worldOptions(engine: WorldEngine): ItemFields {
  const o = engine.core.model.options;
  const out: Record<string, Bytes | number | boolean> = {};
  for (const spec of o.numericSpecs) {
    const v = o.getNumber(spec.name);
    if (v !== null) out[spec.name] = v;
  }
  for (const spec of o.alphaSpecs) {
    if (PASSWORDS.has(spec.name)) continue;
    const v = o.getAlpha(spec.name);
    if (v !== null) out[spec.name] = bytes(v);
  }
  Object.assign(out, keypadOptions(keypadTable(engine.loader.worldDescription.keypad)));
  Object.assign(out, macroOptions(macroTable(engine.loader.worldDescription.macros)));
  return out;
}

/**
 * Sets options of the open world. Every name and value is checked before
 * anything changes: an unknown name, a password, a value of the wrong kind
 * or a number out of its option's range is refused. Macros and keypad
 * strings are kept for the next save and mark the world changed. A change
 * of the `site` option forgets the address the MUD was reached at.
 */
export function setWorldOptions(engine: WorldEngine, options: ItemFields): Answer<ItemFields> {
  const o = engine.core.model.options;
  const numeric = new Map(o.numericSpecs.map((s) => [s.name, s]));
  const alpha = new Set(o.alphaSpecs.map((s) => s.name));
  const changes: (() => number)[] = [];
  // The server's name or address as it stands, to tell whether it changes.
  const siteBefore = o.getAlpha("site");
  // Macros are checked with the rest and kept for the next save (worker-macros.ts).
  let macros: Macro[] | null = null;
  // So are the keypad's strings (worker-keypad.ts).
  let keypad: KeyDescription[] | null = null;
  for (const [name, value] of Object.entries(options)) {
    if (isMacroOption(name)) {
      const next = changeMacro(
        macros ?? macroTable(engine.loader.worldDescription.macros),
        name,
        value,
      );
      if (typeof next === "string") return fail("rejected", next);
      macros = next;
      continue;
    }
    if (isKeypadOption(name)) {
      const next = changeKeypad(
        keypad ?? keypadTable(engine.loader.worldDescription.keypad),
        name,
        value,
      );
      if (typeof next === "string") return fail("rejected", next);
      keypad = next;
      continue;
    }
    if (PASSWORDS.has(name)) {
      return fail("rejected", `WebMUSH keeps no password, so ${name} cannot be set.`);
    }
    const spec = numeric.get(name);
    if (spec !== undefined) {
      const n = typeof value === "boolean" ? (value ? 1 : 0) : value;
      if (typeof n !== "number" || !Number.isFinite(n)) {
        return fail("rejected", `${name} must be a number.`);
      }
      if (n < spec.min || n > spec.max) {
        return fail("rejected", `${name} must be from ${spec.min} to ${spec.max}.`);
      }
      changes.push(() => o.setNumber(name, n));
    } else if (alpha.has(name)) {
      if (!(value instanceof Uint8Array)) return fail("rejected", `${name} must be text.`);
      const t = text(value);
      changes.push(() => {
        const code = o.setAlpha(name, t);
        // Changing the server's name or address in the configuration forgets the
        // address the connection reached, so the next one tells it afresh; the
        // same text again, and a change of port, leave it. A script that sets the
        // option does not come through here and does not forget it.
        if (code === 0 && name === "site" && t !== siteBefore) engine.core.resetAddress();
        return code;
      });
    } else {
      return fail("rejected", `There is no option ${name}.`);
    }
  }
  if (macros !== null) {
    engine.loader.setMacros(macroDescriptions(macros));
    engine.core.setModified(true);
  }
  if (keypad !== null) {
    engine.loader.setKeypad(keypad);
    engine.core.setModified(true);
  }
  for (const change of changes) {
    const code = change();
    if (code !== 0) {
      return fail(
        "rejected",
        `An option was refused: ${because(code)}. The options before it were set.`,
      );
    }
  }
  return { ok: worldOptions(engine) };
}

// ---------------------------------------------------------------------------
// Items

/** What adding or editing an item gave: MUSHclient's code, where it is filed, PCRE's refusal. */
interface Change {
  readonly code: number;
  readonly internalName: string;
  readonly pattern?: { readonly message: string; readonly offset: number };
}

/** A refused add or edit, with PCRE's message and offset when the pattern was refused. */
function refusedChange(what: string, change: Change): { error: RequestError } {
  const p = change.pattern;
  if (p === undefined) return fail("rejected", `${what}: ${because(change.code)}.`);
  return {
    error: {
      code: "rejected",
      message: `${what}: ${because(change.code)}: ${p.message} at offset ${p.offset}.`,
      pattern: { message: p.message, offset: p.offset },
    },
  };
}

interface Store {
  get(n: string): { readonly internalName: string; readonly fields: object } | undefined;
  ordered(): readonly { readonly internalName: string; readonly fields: object }[];
  add(fields: Record<string, unknown>, options?: { readonly replace?: boolean }): Change;
  /** Changes some fields, the label included (MUSHclient's dialog rules). */
  edit(n: string, fields: Record<string, unknown>): Change;
  delete(n: string): number;
}

type ItemKind = Exclude<ItemType, "variable">;

function storeOf(owner: OwnerModel, type: ItemKind): Store {
  const s = type === "trigger" ? owner.triggers : type === "alias" ? owner.aliases : owner.timers;
  return s as unknown as Store;
}

const DEFAULTS: Record<ItemKind, object> = {
  trigger: TRIGGER_DEFAULTS,
  alias: ALIAS_DEFAULTS,
  timer: TIMER_DEFAULTS,
};

/** The owner a request names, or the error. */
export function ownerOf(engine: WorldEngine, id: string | null): Answer<OwnerModel> {
  const owner = engine.core.model.owner(id);
  return owner === undefined ? fail("not-found", `There is no plugin ${id}.`) : { ok: owner };
}

/** An item by its label, found as the engine names it: by internal name, or by label as given. */
export function findItem(
  owner: OwnerModel,
  type: ItemKind,
  name: string,
): { readonly internalName: string; readonly fields: object } | undefined {
  const store = storeOf(owner, type);
  return (
    store.get(asciiLower(name)) ??
    store.ordered().find((i) => (i.fields as { name?: unknown }).name === name)
  );
}

/** The edited fields as the model takes them, checked against the item's own fields. */
function modelFields(type: ItemKind, fields: ItemFields): Answer<Record<string, unknown>> {
  const defaults = DEFAULTS[type] as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!Object.hasOwn(defaults, k)) return fail("rejected", `A ${type} has no field ${k}.`);
    const d = defaults[k];
    if (typeof d === "string") {
      if (!(v instanceof Uint8Array)) return fail("rejected", `${k} must be text.`);
      out[k] = text(v);
    } else if (typeof d === "boolean") {
      if (typeof v === "boolean") out[k] = v;
      else if (v === 0 || v === 1) out[k] = v === 1;
      else return fail("rejected", `${k} must be true or false.`);
    } else {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        return fail("rejected", `${k} must be a number.`);
      }
      out[k] = v;
    }
  }
  return { ok: out };
}

/** `addItem`: the item as the model now holds it. */
export function addItem(owner: OwnerModel, type: ItemType, fields: ItemFields): Answer<ItemFields> {
  if (type === "variable") {
    const name = fields["name"];
    const contents = fields["contents"] ?? new Uint8Array(0);
    if (!(name instanceof Uint8Array) || !(contents instanceof Uint8Array)) {
      return fail("rejected", "A variable is a name and its contents, both text.");
    }
    if (Object.keys(fields).some((k) => k !== "name" && k !== "contents")) {
      return fail("rejected", "A variable has only a name and contents.");
    }
    const n = text(name);
    if (!isValidLabel(n)) return fail("rejected", `${n} cannot be a variable's name.`);
    if (owner.variables.get(n) !== undefined) {
      return fail("rejected", `There is a variable ${n} already.`);
    }
    owner.variables.set(n, text(contents));
    return { ok: { name: bytes(n), contents: contents.slice() } };
  }
  const checked = modelFields(type, fields);
  if ("error" in checked) return checked;
  const store = storeOf(owner, type);
  const made = store.add(checked.ok);
  if (made.code !== 0) return refusedChange(`The ${type} was not added`, made);
  const item = store.get(made.internalName);
  return item === undefined
    ? fail("failed", `The ${type} was added and then was gone.`)
    : { ok: itemFields(item.fields) };
}

/**
 * `updateItem`: only the fields edited change. The label may be given,
 * changed or cleared as MUSHclient's dialog allows (an invalid name, or one
 * another item has, is refused and nothing changes); the item may then be
 * filed under a new internal name.
 */
export function updateItem(
  owner: OwnerModel,
  type: ItemType,
  name: string,
  fields: ItemFields,
): Answer<ItemFields> {
  if (type === "variable") {
    if (owner.variables.get(name) === undefined) {
      return fail("not-found", `There is no variable ${name}.`);
    }
    const contents = fields["contents"];
    if (!(contents instanceof Uint8Array) || Object.keys(fields).some((k) => k !== "contents")) {
      return fail("rejected", "Only a variable's contents can be changed.");
    }
    owner.variables.set(name, text(contents));
    return { ok: { name: bytes(name), contents: contents.slice() } };
  }
  const found = findItem(owner, type, name);
  if (found === undefined) return fail("not-found", `There is no ${type} ${name}.`);
  const checked = modelFields(type, fields);
  if ("error" in checked) return checked;
  const store = storeOf(owner, type);
  const changed = store.edit(found.internalName, checked.ok);
  if (changed.code !== 0) return refusedChange(`The ${type} ${name} was not changed`, changed);
  const now = store.get(changed.internalName);
  return now === undefined
    ? fail("failed", `The ${type} was changed and then was gone.`)
    : { ok: itemFields(now.fields) };
}

/** `deleteItem`. Refused while the item is running (MUSHclient's 30063). */
export function deleteItem(owner: OwnerModel, type: ItemType, name: string): Answer<object> {
  if (type === "variable") {
    return owner.variables.delete(name)
      ? { ok: {} }
      : fail("not-found", `There is no variable ${name}.`);
  }
  const found = findItem(owner, type, name);
  if (found === undefined) return fail("not-found", `There is no ${type} ${name}.`);
  const code = storeOf(owner, type).delete(found.internalName);
  return code === 0
    ? { ok: {} }
    : fail("rejected", `The ${type} ${name} was not deleted: ${because(code)}.`);
}

// ---------------------------------------------------------------------------
// Plugins

/** A plugin as `getPlugin` describes it. */
export function pluginInfo(engine: WorldEngine, p: PluginModel): PluginInfo {
  const header: Record<string, Bytes | number | boolean> = {};
  for (const [k, v] of Object.entries(p.header)) {
    if (typeof v === "string") header[k] = bytes(v);
    else if (typeof v === "number" || typeof v === "boolean") header[k] = v;
  }
  // The loader records the plugin's folder and language; its file is the header's source.
  const record = engine.session.plugins?.record(p.id);
  const source = p.header.source || record?.directory || "";
  return {
    id: p.id,
    name: bytes(p.header.name),
    enabled: p.enabled,
    language: bytes(record?.language ?? ""),
    file: bytes(source),
    header,
  };
}

/** One of the loader's report lines as the protocol carries it. */
function loadMessage(m: LoaderMessage): LoadMessage {
  return { file: bytes(m.file), line: m.line, type: bytes(m.type), message: bytes(m.message) };
}

function sameMessage(a: LoaderMessage, b: LoaderMessage | null): boolean {
  return (
    b !== null &&
    a.file === b.file &&
    a.line === b.line &&
    a.type === b.type &&
    a.message === b.message
  );
}

/** The loader's result on `path` as the protocol carries it. */
export function loadReport(
  path: string,
  r: Pick<PluginLoadResult, "code" | "failure" | "warnings">,
): PluginLoadReport {
  return {
    file: bytes(path),
    failure: r.code === 0 || r.failure === null ? null : loadMessage(r.failure),
    // The loader lists the failure among the warnings too, as MUSHclient
    // reports it; here it is the failure only.
    warnings: r.warnings.filter((w) => !sameMessage(w, r.failure)).map(loadMessage),
  };
}

/** A load that did not succeed, as the request's error: its reason and the loader's report. */
function loadFailed(
  code: number,
  path: string,
  report: PluginLoadReport | null,
  what: string,
): { error: RequestError } {
  const f = report?.failure ?? null;
  const where = f === null ? "" : ` (${text(f.file)}, line ${f.line}: ${text(f.message)})`;
  const message =
    code === 30030 ? `There is no plugin file ${path}.` : `${what}: ${because(code)}${where}.`;
  return {
    error: {
      code: code === 30030 ? "not-found" : "rejected",
      message,
      ...(report === null ? {} : { load: report }),
    },
  };
}

/** The plugin loaded from `path` (its full path), if one is. */
function pluginFrom(engine: WorldEngine, before: ReadonlySet<string>): PluginModel | undefined {
  return engine.core.model.plugins.find((p) => !before.has(p.id));
}

type Loaded = RequestTypes["installPlugin"]["result"];

/**
 * `installPlugin`: `LoadPlugin` as the world calls it. `report` gives the
 * loader's report on the load just made (the worker hears it as it happens).
 * `skipped` says whether this client leaves the file out (a client for one
 * MUD): such a file is refused before the loader is asked, which would load
 * nothing and say nothing.
 */
export function installPlugin(
  engine: WorldEngine,
  path: string,
  report: () => PluginLoadReport | null,
  skipped: (path: string) => boolean = () => false,
): Answer<Loaded> {
  if (skipped(path)) {
    const name = path.split("\\").pop() ?? path;
    return fail(
      "rejected",
      `This client is set to leave out the plugin ${name}, so it was not installed.`,
    );
  }
  const core = engine.core;
  const before = new Set(core.model.plugins.map((p) => p.id));
  const code = core.runAs(null, () => engine.loader.loadPlugin(path));
  const r = report();
  if (code !== 0) return loadFailed(code, path, r, "The plugin was not loaded");
  const p = pluginFrom(engine, before);
  return p === undefined
    ? fail("failed", "The plugin loaded and then was gone.")
    : {
        ok: { plugin: pluginInfo(engine, p), warnings: r?.warnings ?? [] },
      };
}

/** Why a plugin whose script is running was left alone. */
const RUNNING = (what: string): string =>
  `The plugin is running a script, so it was not ${what}. Try again when the script has finished.`;

/** `removePlugin`: `UnloadPlugin` as the world calls it. */
export function removePlugin(engine: WorldEngine, id: string): Answer<object> {
  if (engine.core.model.plugin(id) === undefined) {
    return fail("not-found", `There is no plugin ${id}.`);
  }
  const code = engine.loader.unloadPlugin(id, null);
  if (code === PLUGIN_CODES.BAD_PARAMETER) return fail("rejected", RUNNING("removed"));
  return code === 0
    ? { ok: {} }
    : fail("rejected", `The plugin was not removed: ${because(code)}.`);
}

/** `enablePlugin`: `EnablePlugin`, with the plugin's callback. */
export function enablePlugin(engine: WorldEngine, id: string, on: boolean): Answer<PluginInfo> {
  const core = engine.core;
  const p = core.model.plugin(id);
  if (p === undefined) return fail("not-found", `There is no plugin ${id}.`);
  const code = core.runAs(p.id, () => core.enablePlugin(p.id, on));
  if (code !== 0) return fail("rejected", `The plugin was not changed: ${because(code)}.`);
  return { ok: pluginInfo(engine, core.model.plugin(id) ?? p) };
}

/** `reloadPlugin`: `ReloadPlugin` as the world calls it; `report` as for `installPlugin`. */
export function reloadPlugin(
  engine: WorldEngine,
  id: string,
  report: () => PluginLoadReport | null,
): Answer<Loaded> {
  const core = engine.core;
  const was = core.model.plugin(id);
  if (was === undefined) return fail("not-found", `There is no plugin ${id}.`);
  const source = was.header.source;
  const code = core.runAs(null, () => engine.loader.reloadPlugin(id, null));
  if (code === PLUGIN_CODES.BAD_PARAMETER) return fail("rejected", RUNNING("loaded again"));
  const r = report();
  if (code !== 0) return loadFailed(code, source, r, "The plugin was not loaded again");
  const p = core.model.plugin(id);
  return p === undefined
    ? fail("failed", "The plugin did not come back after loading again.")
    : {
        ok: { plugin: pluginInfo(engine, p), warnings: r?.warnings ?? [] },
      };
}

// ---------------------------------------------------------------------------
// Patterns

/** The parts of a trigger's or alias's fields its pattern is compiled from. */
interface PatternFields {
  readonly match: string;
  readonly regexp: boolean;
  readonly ignore_case: boolean;
  readonly multi_line: boolean;
}

function patternFields(type: "trigger" | "alias", fields: ItemFields): PatternFields {
  const flag = (k: string) => fields[k] === true || fields[k] === 1;
  const m = fields["match"];
  return {
    match: m instanceof Uint8Array ? text(m) : "",
    regexp: flag("regexp"),
    ignore_case: flag("ignore_case"),
    multi_line: type === "trigger" && flag("multi_line"),
  };
}

/**
 * Compiles a pattern as the item's store compiles it: a trigger's with the
 * open world's UTF-8 setting; an alias's without it, since MUSHclient's
 * aliases match the command's bytes, unless the page's setting matches
 * aliases as UTF-8 text in a UTF-8 world.
 */
function compile(engine: WorldEngine, type: "trigger" | "alias", f: PatternFields) {
  const host = engine.host();
  if (host === null) return null;
  const regex = regexOf(host);
  const pattern = f.regexp ? f.match : convertToRegularExpression(f.match);
  const options =
    (f.ignore_case ? REGEX_COMPILE.caseless : 0) |
    (f.multi_line ? REGEX_COMPILE.multiline : 0) |
    (engine.core.patternsUtf8(type) ? REGEX_COMPILE.utf8 : 0);
  return { regex, result: regex.compile(bytes(pattern), options) };
}

/** `testPattern`: a line tried against a pattern, as the item would try it. */
export function testPattern(
  engine: WorldEngine,
  type: "trigger" | "alias",
  fields: ItemFields,
  line: Uint8Array,
): Answer<RequestTypes["testPattern"]["result"]> {
  const f = patternFields(type, fields);
  if (f.match === "") return fail("rejected", `A ${type} needs something to match.`);
  const c = compile(engine, type, f);
  if (c === null) return fail("failed", "The engine is being reloaded; try again in a moment.");
  if (c.result.kind === "error") {
    const p = { message: text(c.result.message), offset: c.result.offset };
    return {
      error: {
        code: "rejected",
        message: `The regular expression does not compile: ${p.message} at offset ${p.offset}.`,
        pattern: p,
      },
    };
  }
  const rx = c.result.regex;
  try {
    // The subject ends at its first zero byte, as MUSHclient's C strings do.
    const zero = line.indexOf(0);
    const subject = zero < 0 ? line : line.subarray(0, zero);
    const r = c.regex.exec(rx, subject, 0, 0);
    if (r.kind === "no-match") {
      return { ok: { matched: false, wildcards: [], named: [], problem: null } };
    }
    if (r.kind === "error") {
      return { ok: { matched: false, wildcards: [], named: [], problem: r.description } };
    }
    const group = (n: number): Uint8Array => {
      const start = r.offsets[2 * n] ?? -1;
      const end = r.offsets[2 * n + 1] ?? -1;
      return start < 0 || end < start ? new Uint8Array(0) : subject.slice(start, end);
    };
    const wildcards = Array.from({ length: rx.captureCount + 1 }, (_, n) => group(n));
    const named = rx.names.map((n) => {
      // Of several groups with one name, the first that took part.
      const g = n.groups.find((i) => (r.offsets[2 * i] ?? -1) >= 0) ?? n.groups[0] ?? 0;
      return { name: bytes(n.name), value: group(g) };
    });
    return { ok: { matched: true, wildcards, named, problem: null } };
  } finally {
    c.regex.free(rx);
  }
}

// ---------------------------------------------------------------------------
// Lines and saving

/** A run's colours as displayed: an inverse note's are kept as given, and shown swapped. */
function shown(line: BufferLine, run: BufferRun): Run {
  const swap = line.kind !== "mud" && (run.flags & 0x0008) !== 0;
  return {
    length: run.length,
    fore: swap ? run.back : run.fore,
    back: swap ? run.fore : run.back,
    flags: run.flags,
    link: run.link,
  };
}

/** `getLine`: the logical line `id` from its pieces in the buffer, or null once it has left. */
export function lineRecord(engine: WorldEngine, id: number): Line | null {
  const buffer = engine.core.buffer;
  const pieces: BufferLine[] = [];
  for (let n = 1; n <= buffer.count(); n++) {
    const l = buffer.line(n);
    if (l !== undefined && l.id === id) pieces.push(l);
  }
  const last = pieces.at(-1);
  if (last === undefined) return null;
  return {
    id,
    kind: last.kind,
    text: bytes(pieces.map((p) => p.text).join("")),
    // The core keeps a line's empty style runs (MUSHclient's lines always
    // have at least one); the page draws only runs with text.
    runs: pieces.flatMap((p) => p.runs.filter((r) => r.length > 0).map((r) => shown(p, r))),
    ended: last.hardReturn,
    time: last.time,
  };
}

/** `saveWorld`: MUSHclient's `Save`, with its callbacks. */
export function saveWorld(engine: WorldEngine, now: number): Answer<{ readonly savedAt: number }> {
  const code = engine.core.saveWorld();
  return code === 0
    ? { ok: { savedAt: now } }
    : fail("failed", `The world was not saved: ${because(code)}.`);
}
