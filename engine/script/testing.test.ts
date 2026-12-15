// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Shared by this folder's tests (a .test.ts file so that it is never built
// for the browser; it holds no tests of its own): the test registry, which
// implements real world functions (their real signatures) in ways that show
// what arrived, covering every shape binding.test.ts checks: each argument
// kind, defaults, byte strings, names, variadics, "any" tables, several
// returns, raised errors, thrown exceptions, the calling plugin, re-entry.

import type { LuaValue, VmState } from "../api/vm.ts";
import type { WorldArg, WorldContext, WorldRegistry, WorldValue } from "../api/world.ts";
import { loadVmHost } from "../vm-host/host.ts";
import { bindWorldFunctions, type WorldBinding, type WorldLogEntry } from "./binding.ts";

export const b = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};
/** bytes as a string of one character per byte */
export const t = (u: Uint8Array): string => String.fromCharCode(...u);

/** An argument shown as a value Lua can inspect: names as "name:<s>",
 * strings as their bytes, absent as "<absent>". */
function show(a: WorldArg): WorldValue {
  if (a === undefined) return "<absent>";
  if (typeof a === "string") return `name:${a}`;
  return deep(a);
}
/** Placeholders cannot go back into Lua: shown as text. */
function deep(v: LuaValue): LuaValue {
  if (v instanceof Uint8Array) return v.slice();
  if (v !== null && typeof v === "object") {
    if (v.kind === "placeholder") return b(`<placeholder ${v.what}>`);
    return {
      kind: "table",
      array: v.array.map(deep),
      keyed: v.keyed.map(([k, x]) => [deep(k), deep(x)] as const),
    };
  }
  return v;
}
const echo = (_c: WorldContext, args: readonly WorldArg[]): WorldValue[] => args.map(show);

/** Per-state variables, keyed by the calling state (shows which plugin called). */
export const variables = new Map<VmState, Map<string, Uint8Array>>();
/** What Note-like functions printed, per state owner. */
export const notes: { owner: string; text: string }[] = [];
/** Calls seen by the stand-in for a re-entering function. */
export const reentries: { nesting: number }[] = [];

export const TEST_REGISTRY: WorldRegistry = {
  owner: "test",
  functions: {
    // string (a name) and seven numbers, checked last to first
    "world.WindowCreate": { status: "done", implementation: echo },
    // strings, numbers, an optional string ("" by default), a name
    "world.AddTrigger": { status: "done", implementation: echo },
    // optional boolean (false by default)
    "world.WindowText": { status: "done", implementation: echo },
    // whole strings (length-aware)
    "world.WindowLoadImageMemory": { status: "done", implementation: echo },
    "world.SendPkt": { status: "done", implementation: echo },
    // stock luaL_ helpers with defaults
    "utils.msgbox": { status: "done", implementation: echo },
    "utils.glyph_available": { status: "done", implementation: echo },
    // any arguments
    "world.SetOption": { status: "done", implementation: echo },
    "world.BufferedRepaint": { status: "done", implementation: echo },
    // variadic: joined, from 1 and from 2
    "world.Note": {
      status: "done",
      implementation: (c, a) => {
        notes.push({ owner: c.owner, text: t(a[0] as Uint8Array) });
        return undefined;
      },
    },
    "world.AppendToNotepad": { status: "done", implementation: echo },
    // variadic: groups of three
    "world.ColourNote": { status: "done", implementation: echo },
    // variadic: repeat
    "world.ANSI": {
      status: "done",
      implementation: (_c, a) => `\x1b[${a.map((x) => Math.trunc(x as number)).join(";")}m`,
    },
    // names: per calling state
    "world.SetVariable": {
      status: "done",
      implementation: (c, a) => {
        let m = variables.get(c.state);
        if (!m) variables.set(c.state, (m = new Map()));
        m.set(a[0] as string, (a[1] as Uint8Array).slice());
        return 0;
      },
    },
    "world.GetVariable": {
      status: "done",
      implementation: (c, a) => variables.get(c.state)?.get(a[0] as string) ?? null,
    },
    // several values, and the argument count
    "world.GetInfo": {
      status: "done",
      implementation: (c, a) => {
        const tbl: LuaValue = { kind: "table", array: [1, b("two")], keyed: [[b("k"), true]] };
        return [a[0] as number, "two", true, null, tbl, c.argumentCount];
      },
    },
    // a raised error
    "world.Hash": { status: "done", implementation: () => ({ kind: "raise", message: "boom" }) },
    // a thrown exception (a bug)
    "world.Trim": {
      status: "done",
      implementation: () => {
        throw new Error("a deliberate bug");
      },
    },
    // a re-entry: calls a Lua function by name in the state the plugin id
    // names (as CallPlugin does), with the pass-through arguments
    "world.CallPlugin": {
      status: "done",
      implementation: (c, a) => {
        const target = states.get(t(b(a[0] as string))) ?? c.state;
        const r = c.host.call(
          target,
          a[1] as Uint8Array,
          a.slice(2).map((x) => x ?? null) as LuaValue[],
        );
        if (r.kind !== "ok") return [-1, r.kind];
        return [0, ...r.values];
      },
    },
    // a stub
    "world.Activate": {
      status: "stubbed",
      returns: 0,
      reason: "a browser cannot bring the application to the front",
    },
  },
};

/** States by owner, for CallPlugin in the test registry. */
export const states = new Map<string, VmState>();

/** A fresh host with the world functions bound (the test registry, or none). */
export async function boundHost(registries: readonly WorldRegistry[] = [TEST_REGISTRY]) {
  const log: WorldLogEntry[] = [];
  const host = await loadVmHost();
  const binding: WorldBinding = bindWorldFunctions(host, { registries, log: (e) => log.push(e) });
  return { host, binding, log };
}

/** The values of an ok result; fails otherwise. */
export function ok(
  r: { kind: string; values?: readonly LuaValue[] } & object,
): readonly LuaValue[] {
  if (r.kind !== "ok") {
    throw new Error(
      `expected ok, got ${JSON.stringify(r, (_k, v) => (v instanceof Uint8Array ? t(v) : v))}`,
    );
  }
  return (r as { values: readonly LuaValue[] }).values;
}

/** Lua values with byte strings shown as strings, for assertions. */
export function plain(v: unknown): unknown[] {
  return JSON.parse(JSON.stringify(v, (_k, x) => (x instanceof Uint8Array ? t(x) : x)));
}
