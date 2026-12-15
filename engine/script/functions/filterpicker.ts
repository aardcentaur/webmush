// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `utils.filterpicker (choices [, title [, filter [, nosort [, filterfn [, prepfn]]]]])`
// (lua_utils.cpp `filterpicker`, and the dialog's `ReloadList` and `OnOK`
// in dialogs/FunctionListDlg.cpp): a list of the table's values, narrowed by
// what the player types in a filter box, the chosen entry's key returned.
//
// - Arguments are checked in MUSHclient's order: the title (default
//   "Filter"), the filter's starting text and the no-sort flag by the
//   binding; then a title over 100 characters, the table, its keys and
//   values (strings or numbers), then the two functions, each nil or a
//   function when given.
// - Without a filter function the list holds the values containing the
//   filter box's text (trimmed of spaces at both ends), ASCII letters
//   compared without regard to case; with one, those for which
//   `filterfn (filter, key, value)` returns a true value. `prepfn (filter)` is
//   called first each time the filter changes, and when the dialog opens.
//   An error in either is reported as a script error and counts as "not
//   wanted", as in MUSHclient; WebMUSH reports the first of each change of the
//   filter where MUSHclient shows a box for every one.
// - The result is the chosen entry's key (a number for a number key), nil if
//   its value is empty, and nil when cancelled.
// - Keys and values end at their first zero byte, as MUSHclient copies them
//   as C strings.
//
// The page cannot run Lua and the engine sleeps while the page asks, so the
// script's functions run between asks: `utils.filterpicker` in every state
// is a small Lua function (`FILTERPICKER_SOURCE`) around this one. This one
// checks the arguments and, when there are functions to run, returns to the
// Lua around it with the filter's text and the entries; that runs the
// functions and calls this one again with what they said (an argument
// list no script makes: the session's token as the second argument), and
// this one asks the page, returning to the Lua again whenever the player
// changes the filter. Without functions this one asks the page directly and
// the page narrows the list itself.

import type { LuaTable, LuaValue, VmHost } from "../../api/vm.ts";
import type { WorldArg, WorldContext, WorldReturn } from "../../api/world.ts";
import type { PageAnswer } from "../../api/script.ts";
import type { Choice, FilterAsk } from "../../../protocol/ask.ts";
import { filterKeeps, trimFilter } from "../../../protocol/filter.ts";
import { bytes, luaNumberText, text } from "../bytes.ts";
import { markStopping } from "../script-host.ts";
import { cannotWait } from "./asks.ts";
import { ctx, done, raise, type Registry, str } from "./common.ts";

/** The chunk name of the Lua around the function. */
export const FILTERPICKER_CHUNK = "=filterpicker";

/**
 * The Lua around the function, run in every new state once the world
 * functions are bound. It keeps the function itself in a local, so a script
 * that replaces `utils.filterpicker` breaks nothing. The function's own
 * errors are raised again at the script's line and named as the script
 * called it, as they would be with no Lua in between.
 */
export const FILTERPICKER_SOURCE = `do
  local filterpicker = utils.filterpicker
  local error, pcall, select, type = error, pcall, select, type
  local function problem (why)
    local t = type (why)
    if t == "string" or t == "number" then return why end
    return false
  end
  local getinfo, gsub = debug and debug.getinfo, string.gsub
  -- An error of the function itself, raised where the script called, naming
  -- the function as the script called it (as Lua names a C function that
  -- raises an argument error).
  local function pick (ok, result, token, text, keys, values)
    if ok then return result, token, text, keys, values end
    if type (result) == "string" then
      local called = getinfo and getinfo (2, "n")
      local name = called and called.name or "?"
      result = gsub (result, "^(bad argument #%d+ to )'%?'", function (start)
        return start .. "'" .. name .. "'"
      end, 1)
    end
    error (result, 3)
  end
  utils.filterpicker = function (...)
    local result, token, text, keys, values = pick (pcall (filterpicker, ...))
    if token == nil then return result end
    local filterfn, prepfn = select (5, ...)
    if type (filterfn) ~= "function" then filterfn = nil end
    if type (prepfn) ~= "function" then prepfn = nil end
    while token ~= nil do
      local wanted, problems = {}, {}
      if prepfn then
        local ok, why = pcall (prepfn, text)
        if not ok then problems [#problems + 1] = problem (why) end
      end
      if filterfn then
        for i = 1, #values do
          local ok, keep = pcall (filterfn, text, keys [i], values [i])
          if ok then
            wanted [i] = keep and true or false
          else
            wanted [i] = false
            problems [#problems + 1] = problem (keep)
          end
        end
      end
      result, token, text = pick (pcall (filterpicker, wanted, token, nil, nil, problems))
    end
    return result
  end
end`;

const TITLE_LIMIT = 100;

/** One dialog in progress whose script has functions to run. */
interface Session {
  readonly token: string;
  readonly title: Uint8Array;
  readonly choices: readonly Choice[];
  readonly keys: readonly (Uint8Array | number)[];
  readonly noSort: boolean;
  readonly hasFilter: boolean;
  /** What the filter box holds now. */
  box: Uint8Array;
  round: number;
}

/** Dialogs in progress by token, per VM; the oldest is dropped past a few (left by a stop). */
const SESSIONS = new WeakMap<VmHost, Map<string, Session>>();
const MOST_SESSIONS = 16;
let nextToken = 1;

function sessionsOf(host: VmHost): Map<string, Session> {
  let m = SESSIONS.get(host);
  if (m === undefined) {
    m = new Map();
    SESSIONS.set(host, m);
  }
  return m;
}

/** A Lua type name, as `luaL_typerror` gives it. */
function typeName(v: WorldArg): string {
  if (v === undefined) return "no value";
  if (v === null) return "nil";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return "number";
  if (typeof v === "string" || v instanceof Uint8Array) return "string";
  if (v.kind === "table") return "table";
  if (v.what === "cycle" || v.what === "deep") return "table";
  return v.what === "lightuserdata" ? "userdata" : v.what;
}

const isTable = (v: WorldArg): v is LuaTable =>
  v !== null && typeof v === "object" && !(v instanceof Uint8Array) && v.kind === "table";

const isFunction = (v: WorldArg): boolean =>
  v !== null &&
  typeof v === "object" &&
  !(v instanceof Uint8Array) &&
  v.kind === "placeholder" &&
  v.what === "function";

/** A Lua string as C sees it: up to its first zero byte. */
function cString(b: Uint8Array): Uint8Array {
  const z = b.indexOf(0);
  return z < 0 ? b : b.subarray(0, z);
}

/** `lua_tostring` of a string or number, as a C string. */
function stringOf(v: LuaValue): Uint8Array {
  return v instanceof Uint8Array ? cString(v) : bytes(luaNumberText(v as number));
}

/** The entries of the choices table in Lua's `next` order, or the error MUSHclient raises. */
function entriesOf(t: LuaTable): { choices: Choice[]; keys: (Uint8Array | number)[] } | string {
  const pairs: (readonly [LuaValue, LuaValue])[] = [
    ...t.array.map((v, i) => [i + 1, v] as const),
    ...t.keyed,
  ];
  const choices: Choice[] = [];
  const keys: (Uint8Array | number)[] = [];
  for (const [k, v] of pairs) {
    if (!(k instanceof Uint8Array || typeof k === "number")) {
      return "table must have string or number keys";
    }
    if (!(v instanceof Uint8Array || typeof v === "number")) {
      return "table must have string or number values";
    }
    const key = k instanceof Uint8Array ? cString(k) : k;
    choices.push({ key, value: stringOf(v) });
    keys.push(key);
  }
  return { choices, keys };
}

/** Asks the page; a string is a Lua error to raise; a stop ends the run. */
function ask(c: WorldContext, request: FilterAsk): PageAnswer | { readonly end: WorldReturn } {
  // A stop asked while the script's functions ran (which the Lua around this
  // function may have caught) ends the dialog rather than showing it again.
  if (c.host.stopDetail() !== null) {
    markStopping(c.host);
    return { end: raise("stopped") };
  }
  const { s, owner } = ctx(c);
  if (s.asker === null) return { end: raise(cannotWait(c.name)) };
  const plugin = owner === null ? undefined : s.core.model.plugin(owner);
  const answer = s.asker.ask(request, {
    plugin: plugin === undefined ? null : { id: plugin.id, name: bytes(plugin.header.name) },
  });
  if (answer.status === "stopped") {
    if (c.host.stopDetail() === null) c.host.requestStop();
    markStopping(c.host);
    return { end: raise("stopped") };
  }
  return answer;
}

/** What a choice returns: its key, or nil for an empty value. */
function chosen(choices: readonly Choice[], keys: readonly LuaValue[], index: unknown): LuaValue {
  if (typeof index !== "number" || !Number.isInteger(index)) return null;
  const choice = choices[index];
  if (choice === undefined || choice.value.length === 0) return null;
  return keys[index] ?? null;
}

/** Without functions to run: asks until the player chooses or cancels. */
function pickPlain(
  c: WorldContext,
  base: Omit<FilterAsk, "shown" | "round" | "filter">,
  keys: readonly LuaValue[],
  filter: Uint8Array,
): WorldReturn {
  let box = filter;
  for (let round = 0; ; round++) {
    const a = ask(c, { ...base, filter: box, shown: null, round });
    if ("end" in a) return a.end;
    if (a.status !== "answered") return null;
    // A page may tell a new filter even when it narrows the list itself.
    if (a.value instanceof Uint8Array) {
      box = a.value;
      continue;
    }
    return chosen(base.choices, keys, a.value);
  }
}

/** Reports the first error of the script's functions for one change of the filter. */
function report(c: WorldContext, problems: WorldArg): void {
  if (!isTable(problems) || problems.array.length === 0) return;
  const first = problems.array[0];
  const message =
    first instanceof Uint8Array
      ? text(first)
      : typeof first === "number"
        ? luaNumberText(first)
        : "";
  const { s, owner } = ctx(c);
  const plugin = owner === null ? undefined : s.core.model.plugin(owner);
  s.notify({
    notice: "scriptError",
    source: {
      plugin: plugin === undefined ? null : { id: plugin.id, name: bytes(plugin.header.name) },
      item: { type: "callback", name: bytes("filterpicker") },
    },
    message: bytes(message),
    traceback: null,
  });
}

/** One more turn of a dialog whose script runs functions: the functions have said what to show. */
function carryOn(
  c: WorldContext,
  session: Session,
  wanted: LuaTable,
  problems: WorldArg,
): WorldReturn {
  const sessions = sessionsOf(c.host);
  report(c, problems);
  const filter = trimFilter(session.box);
  const shown: number[] = [];
  session.choices.forEach((choice, i) => {
    const keep = session.hasFilter ? wanted.array[i] === true : filterKeeps(choice.value, filter);
    if (keep) shown.push(i);
  });
  const a = ask(c, {
    type: "filter",
    title: session.title,
    filter: session.box,
    choices: session.choices,
    noSort: session.noSort,
    shown,
    round: session.round++,
  });
  if ("end" in a) {
    sessions.delete(session.token);
    return a.end;
  }
  if (a.status === "answered" && a.value instanceof Uint8Array) {
    session.box = a.value;
    return [null, bytes(session.token), trimFilter(a.value)];
  }
  sessions.delete(session.token);
  if (a.status !== "answered") return null;
  return chosen(session.choices, session.keys, a.value);
}

const filterpicker = done((c, a) => {
  // The Lua around this function, carrying on a dialog.
  const token = a[1];
  if (token instanceof Uint8Array && isTable(a[0])) {
    const session = sessionsOf(c.host).get(text(token));
    if (session !== undefined) return carryOn(c, session, a[0], a[4]);
  }
  const title = cString(bytes(str(a[1])));
  const filter = bytes(str(a[2]));
  const noSort = a[3] === true;
  if (title.length > TITLE_LIMIT) return raise("title too long (max 100 characters)");
  if (!isTable(a[0])) return raise("must have table of choices as first argument");
  const got = entriesOf(a[0]);
  if (typeof got === "string") return raise(got);
  let hasFilter = false,
    hasPrep = false;
  if (c.argumentCount > 4 && a[4] !== null && a[4] !== undefined) {
    if (!isFunction(a[4])) {
      return raise(`bad argument #5 to 'filterpicker' (function expected, got ${typeName(a[4])})`);
    }
    hasFilter = true;
  }
  if (c.argumentCount > 5 && a[5] !== null && a[5] !== undefined) {
    if (!isFunction(a[5])) {
      return raise(`bad argument #6 to 'filterpicker' (function expected, got ${typeName(a[5])})`);
    }
    hasPrep = true;
  }
  const base = { type: "filter" as const, title, choices: got.choices, noSort };
  if (!hasFilter && !hasPrep) return pickPlain(c, base, got.keys, cString(filter));
  if (ctx(c).s.asker === null) return raise(cannotWait(c.name));
  const sessions = sessionsOf(c.host);
  while (sessions.size >= MOST_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
  const session: Session = {
    token: `filterpicker dialog ${nextToken++}`,
    title,
    choices: got.choices,
    keys: got.keys,
    noSort,
    hasFilter,
    box: cString(filter),
    round: 0,
  };
  sessions.set(session.token, session);
  const keyTable: LuaTable = { kind: "table", array: got.keys, keyed: [] };
  const valueTable: LuaTable = {
    kind: "table",
    array: got.choices.map((ch) => ch.value),
    keyed: [],
  };
  return [null, bytes(session.token), trimFilter(session.box), keyTable, valueTable];
});

export const FILTERPICKER_FUNCTIONS: Registry = {
  "utils.filterpicker": filterpicker,
};
