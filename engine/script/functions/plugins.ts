// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.
// Portions ported from Fiendish's MUSHclient.

// Variables and plugins (methods_variables.cpp, methods_plugins.cpp, and the
// Lua wrappers in lua_methods.cpp, among them CallPlugin's own Lua-to-Lua
// form): each acts for the plugin whose state called it, or the world.

import type { OwnerId, OwnerModel, PluginModel } from "../../api/model.ts";
import type { LuaValue } from "../../api/vm.ts";
import type { WorldArg, WorldContext, WorldReturn } from "../../api/world.ts";
import { bytes, text } from "../bytes.ts";
import { isStopping } from "../script-host.ts";
import { pluginRecord, type ScriptSession } from "../session.ts";
import { checkLabel, lower, trimWs } from "../xml/loader.ts";
import {
  asCaller,
  bool,
  ctx,
  done,
  E,
  keyedTable,
  listOrNil,
  lstr,
  num,
  raise,
  type Registry,
  str,
  toShort,
} from "./common.ts";

/** `CheckObjectName`: trimmed, checked, lower-cased; null if the name is bad. */
export function objectName(name: string): string | null {
  const t = trimWs(name);
  return checkLabel(t) ? null : lower(t);
}

/** `GetPlugin`: by id only (24 characters, any case); the caller's own plugin even while it loads. */
export function getPlugin(s: ScriptSession, id: string, current: OwnerId): PluginModel | undefined {
  if (id.length !== 24) return undefined;
  if (current !== null && current.toLowerCase() === id.toLowerCase()) {
    return s.core.model.plugin(current);
  }
  return s.core.model.plugins.find((p) => p.id.toLowerCase() === id.toLowerCase());
}

/** Whether a plugin has a script engine (a script, or items that send to script). */
function hasEngine(s: ScriptSession, p: PluginModel): boolean {
  if (s.scripts.state(p.id) === undefined) return false;
  const record = pluginRecord(s, p.id);
  if (record === undefined) return true;
  if (record.script !== "") return true;
  const sends = (x: { fields: { send_to: number } }) =>
    x.fields.send_to === 12 || x.fields.send_to === 14;
  return (
    p.triggers.ordered().some(sends) ||
    p.aliases.ordered().some(sends) ||
    p.timers.ordered().some(sends)
  );
}

/** "YYYY-MM-DD HH:MM:SS" in local time as Unix seconds; 0 when empty or not a date. */
function dateSeconds(d: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?/.exec(d);
  if (m === null) return 0;
  const t = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] ?? 0),
    Number(m[5] ?? 0),
    Number(m[6] ?? 0),
  ).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
}

/** The plugin whose id is being called, for `GetPluginInfo(id, 23)`, by plugin id. */
const CALLING = new WeakMap<ScriptSession, Map<string, string>>();
function calling(s: ScriptSession): Map<string, string> {
  let m = CALLING.get(s);
  if (m === undefined) {
    m = new Map();
    CALLING.set(s, m);
  }
  return m;
}

function variableList(owner: OwnerModel): LuaValue {
  return keyedTable(owner.variables.names().map((n) => [n, lstr(owner.variables.get(n) ?? "")]));
}

function pluginInfo(s: ScriptSession, p: PluginModel, which: number): WorldReturn {
  const h = p.header;
  const record = pluginRecord(s, p.id);
  switch (which) {
    case 1:
      return lstr(h.name);
    case 2:
      return lstr(h.author);
    case 3:
      return lstr(h.description);
    case 4:
      return lstr(record?.script ?? "");
    case 5: // the loader lower-cases the language attribute, so "lua"
      return record === undefined ? null : lstr(record.language);
    case 6:
      return lstr(h.source);
    case 7:
      return lstr(p.id);
    case 8:
      return lstr(h.purpose);
    case 9:
      return p.triggers.names().length;
    case 10:
      return p.aliases.names().length;
    case 11:
      return p.timers.names().length;
    case 12:
      return p.variables.names().length;
    case 13: {
      const t = dateSeconds(h.date_written);
      return t === 0 ? null : t;
    }
    case 14: {
      const t = dateSeconds(h.date_modified);
      return t === 0 ? null : t;
    }
    case 15:
      return h.save_state;
    case 16:
      return hasEngine(s, p);
    case 17:
      return p.enabled;
    case 18:
      return h.requires;
    case 19:
      return h.version;
    case 20:
      return record === undefined ? null : lstr(record.directory);
    case 21:
      return s.core.model.plugins.indexOf(p) + 1;
    case 22:
      return record === undefined ? null : Math.floor(record.installed / 1000);
    case 23:
      return lstr(calling(s).get(p.id) ?? "");
    case 24:
      return s.scripts.scriptTime(p.id);
    case 25:
      return h.sequence;
    default:
      return null;
  }
}

/** A Lua value's type name, as `luaL_typename` gives it. */
function typeName(v: LuaValue | undefined): string {
  if (v === undefined || v === null) return "nil";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return "number";
  if (v instanceof Uint8Array) return "string";
  if (v.kind === "table") return "table";
  return v.what === "lightuserdata"
    ? "userdata"
    : v.what === "cycle" || v.what === "deep"
      ? "table"
      : v.what;
}

const isPlaceholder = (v: LuaValue): boolean =>
  v !== null && typeof v === "object" && !(v instanceof Uint8Array) && v.kind === "placeholder";

const simple = (v: LuaValue): boolean =>
  v === null || typeof v === "boolean" || typeof v === "number" || v instanceof Uint8Array;

/** Shows an error in a plugin called by another, as MUSHclient's `LuaError` does. */
function reportCallError(
  s: ScriptSession,
  p: PluginModel,
  routine: string,
  message: string,
  traceback: string | null,
): void {
  s.notify({
    notice: "scriptError",
    source: {
      plugin: { id: p.id, name: bytes(p.header.name) },
      item: { type: "callback", name: bytes(routine) },
    },
    message: bytes(message),
    traceback: traceback === null ? null : bytes(traceback),
  });
  const o = s.core.model.options;
  if (o.getNumber("script_errors_to_output_window") === 1) {
    const style = { fore: 0x0045ff, back: 0, flags: 0 };
    for (const line of [
      "Run-time error",
      `Plugin: ${p.header.name} (called from world: ${o.getAlpha("name") ?? ""})`,
      `Function/Sub: ${routine} called by Plugin ${p.header.name}\r\nReason: Executing plugin ${p.header.name} sub ${routine}`,
      message,
    ])
      s.core.note(line, style);
  }
}

/** `L_CallPlugin`: Lua to Lua, with several arguments and results. */
function callPlugin(c: WorldContext, args: readonly WorldArg[]): WorldReturn {
  const { s, owner } = ctx(c);
  const id = str(args[0]);
  const routine = str(args[1]);
  const rest = args
    .slice(2, Math.max(2, c.argumentCount))
    .map((a) => (a === undefined ? null : typeof a === "string" ? bytes(a) : a));
  if (routine === "") return [E.NoSuchRoutine, lstr("No function name supplied")];
  const p = getPlugin(s, id, owner);
  if (p === undefined) return [E.NoSuchPlugin, lstr(`Plugin ID (${id}) is not installed`)];
  if (!p.enabled) return [E.PluginDisabled, lstr(`Plugin '${p.header.name}' (${id}) disabled`)];
  if (!hasEngine(s, p)) {
    return [E.NoSuchRoutine, lstr(`Scripting not enabled in plugin '${p.header.name}' (${id})`)];
  }
  const self = owner !== null && owner.toLowerCase() === p.id.toLowerCase();
  // looked up on the VM directly: a lookup refused for nesting too deep is
  // Lua's own error here, not "no function"
  const target = s.scripts.state(p.id);
  const found = target === undefined ? null : c.host.lookup(target, bytes(routine));
  // An error raised by the lookup itself (an `__index` metamethod may fail)
  // is returned as Fiendish's MUSHclient returns it.
  if (found?.kind === "error") {
    return [
      E.ErrorCallingPluginRoutine,
      lstr("Error looking up plugin routine"),
      found.message ?? lstr("Non-string Lua error during routine lookup"),
    ];
  }
  if (found?.kind !== "found") {
    return [E.NoSuchRoutine, lstr(`No function '${routine}' in plugin '${p.header.name}' (${id})`)];
  }
  for (let i = 0; i < rest.length; i++) {
    const v = rest[i] as LuaValue;
    if (self ? isPlaceholder(v) : !simple(v)) {
      return [
        E.BadParameter,
        lstr(`Cannot pass argument #${i + 3} (${typeName(v)} type) to CallPlugin`),
      ];
    }
  }
  const map = calling(s);
  const oldCalling = map.get(p.id);
  map.set(p.id, owner ?? "");
  const host = c.host;
  const state = s.scripts.state(p.id);
  if (state === undefined) {
    return [E.NoSuchRoutine, lstr(`No function '${routine}' in plugin '${p.header.name}' (${id})`)];
  }
  let result;
  try {
    // the target plugin is current while its function runs (MUSHclient
    // switches `m_CurrentPlugin` around the call)
    result = s.core.runAs(p.id, () => host.call(state, bytes(routine), rest));
  } finally {
    if (oldCalling === undefined) map.delete(p.id);
    else map.set(p.id, oldCalling);
  }
  // The player stopped the called script while it waited (and it caught
  // the error and finished): its caller is told it was stopped, as when the
  // stop check ends it, rather than handed what it returned.
  if (result.kind === "ok" && isStopping(host)) return raise("stopped");
  switch (result.kind) {
    case "ok": {
      const out: LuaValue[] = [E.OK];
      for (let i = 0; i < result.values.length; i++) {
        const v = result.values[i] as LuaValue;
        if (self) {
          out.push(isPlaceholder(v) ? null : v);
        } else if (!simple(v)) {
          return [
            E.ErrorCallingPluginRoutine,
            lstr(
              `Cannot handle return value #${i + 1} (${typeName(
                v,
              )} type) from function '${routine}' in plugin '${p.header.name}' (${id})`,
            ),
          ];
        } else out.push(v);
      }
      return out;
    }
    case "missing":
      return [
        E.NoSuchRoutine,
        lstr(`No function '${routine}' in plugin '${p.header.name}' (${id})`),
      ];
    case "stopped":
      return raise("stopped");
    default: {
      const message =
        result.kind === "error" || result.kind === "syntax"
          ? text(result.message)
          : result.kind === "memory"
            ? "not enough memory"
            : "error in error handling";
      const traceback =
        result.kind === "error" && result.traceback !== null ? text(result.traceback) : null;
      reportCallError(s, p, routine, message, traceback);
      return [
        E.ErrorCallingPluginRoutine,
        lstr(`Runtime error in function '${routine}', plugin '${p.header.name}' (${id})`),
        lstr(message),
      ];
    }
  }
}

/** The owner a plugin-stuff function acts on: the world for "", nothing for an unknown id. */
function pluginOwner(s: ScriptSession, id: string, current: OwnerId): OwnerModel | undefined {
  if (id.length === 0) return s.core.model;
  return getPlugin(s, id, current);
}

export const PLUGIN_FUNCTIONS: Registry = {
  // ------------------------------------------------------------ variables
  "world.GetVariable": done((c, a) => {
    const { s, owner } = ctx(c);
    const name = objectName(str(a[0]));
    if (name === null) return null;
    const v = s.core.model.owner(owner)?.variables.get(name);
    return v === undefined ? null : lstr(v);
  }),
  "world.SetVariable": done((c, a) => {
    const { s, owner } = ctx(c);
    const name = objectName(str(a[0]));
    if (name === null) return E.InvalidObjectLabel;
    s.core.model.owner(owner)?.variables.set(name, str(a[1]));
    s.core.variableSet();
    return E.OK;
  }),
  "world.DeleteVariable": done((c, a) => {
    const { s, owner } = ctx(c);
    const name = objectName(str(a[0]));
    if (name === null) return E.InvalidObjectLabel;
    const vars = s.core.model.owner(owner)?.variables;
    if (vars === undefined || vars.get(name) === undefined) return E.VariableNotFound;
    vars.delete(name);
    return E.OK;
  }),
  "world.GetVariableList": done((c) => {
    const { s, owner } = ctx(c);
    const o = s.core.model.owner(owner);
    return o === undefined ? keyedTable([]) : variableList(o);
  }),
  "world.GetPluginVariable": done((c, a) => {
    const { s, owner } = ctx(c);
    const o = pluginOwner(s, str(a[0]), owner);
    if (o === undefined) return null;
    const name = objectName(str(a[1]));
    if (name === null) return null;
    const v = o.variables.get(name);
    return v === undefined ? null : lstr(v);
  }),
  "world.GetPluginVariableList": done((c, a) => {
    const { s, owner } = ctx(c);
    const o = pluginOwner(s, str(a[0]), owner);
    return o === undefined ? undefined : variableList(o);
  }),

  // ------------------------------------------------------------ plugins
  "world.GetPluginID": done((c) => {
    const { owner } = ctx(c);
    return lstr(owner ?? "");
  }),
  "world.GetPluginName": done((c) => {
    const { s, owner } = ctx(c);
    return lstr(owner === null ? "" : (s.core.model.plugin(owner)?.header.name ?? ""));
  }),
  "world.GetPluginList": done((c) => {
    const { s } = ctx(c);
    return listOrNil(s.core.model.plugins.map((p) => p.id));
  }),
  "world.GetPluginInfo": done((c, a) => {
    const { s, owner } = ctx(c);
    const p = getPlugin(s, str(a[0]), owner);
    if (p === undefined) return null;
    return pluginInfo(s, p, toShort(num(a[1])));
  }),
  "world.IsPluginInstalled": done((c, a) => {
    const { s, owner } = ctx(c);
    return getPlugin(s, str(a[0]), owner) !== undefined;
  }),
  "world.PluginSupports": done((c, a) => {
    const { s, owner } = ctx(c);
    const p = getPlugin(s, str(a[0]), owner);
    if (p === undefined) return E.NoSuchPlugin;
    const routine = str(a[1]);
    if (routine === "" || !hasEngine(s, p)) return E.NoSuchRoutine;
    return s.scripts.has(p.id, routine) ? E.OK : E.NoSuchRoutine;
  }),
  "world.CallPlugin": done(callPlugin),
  "world.BroadcastPlugin": done((c, a) =>
    asCaller(c, (s) => s.core.broadcastPlugin(num(a[0]), str(a[1]))),
  ),
  "world.SaveState": done((c) => {
    const { s, owner } = ctx(c);
    if (owner === null) return E.NotAPlugin;
    return s.core.saveState(owner);
  }),
  "world.EnablePlugin": done((c, a) => {
    const { s, owner } = ctx(c);
    const p = getPlugin(s, str(a[0]), owner);
    if (p === undefined) return E.NoSuchPlugin;
    return s.core.runAs(p.id, () => s.core.enablePlugin(p.id, bool(a[1])));
  }),
  "world.LoadPlugin": done((c, a) => {
    const { s, owner } = ctx(c);
    if (s.plugins === null) return E.PluginFileNotFound;
    return s.core.runAs(null, () => s.plugins!.loadPlugin(str(a[0]), owner));
  }),
  "world.ReloadPlugin": done((c, a) => {
    const { s, owner } = ctx(c);
    if (s.plugins === null) return E.NoSuchPlugin;
    return s.plugins.reloadPlugin(str(a[0]), owner);
  }),
  "world.UnloadPlugin": done((c, a) => {
    const { s, owner } = ctx(c);
    if (s.plugins === null) return E.NoSuchPlugin;
    return s.plugins.unloadPlugin(str(a[0]), owner);
  }),
};
