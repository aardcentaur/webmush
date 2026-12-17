// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Copying the values of a thread across: the arguments `llthreads2.new` is
// given and the values the thread's code returns.
//
// llthreads2 (src/copy.inc) copies nil, booleans, numbers, strings, tables,
// light userdata and C functions, and refuses a Lua function, a full
// userdata, a coroutine, and a table nested more than 30 levels. It counts a
// level for every value it copies, keys and values alike, so a table at
// level 30 may be empty but may not hold anything.
//
// WebMUSH's copy is by value through the VM boundary, so it differs: a C
// function and a light userdata cannot cross either, a table reached twice
// is copied twice, and a table that holds itself is refused.

import type { AnswerValue } from "../../protocol/ask.ts";
import type { LuaValue } from "../api/vm.ts";

/** llthreads2's MAX_COPY_DEPTH. */
export const MAX_COPY_DEPTH = 30;

/** Where in a list of values a fault was found. */
export interface CopyPlace {
  /** The value's position in the list, from 0. */
  readonly index: number;
  /** 0 for the value itself; otherwise the nesting of the table whose entry it is (1 for an entry of a top-level table). */
  readonly level: number;
  /** Whether the fault is in a key rather than a value. */
  readonly key: boolean;
}

/** Why a value cannot be copied. */
export type CopyFault =
  | ({ readonly reason: "depth" } & CopyPlace)
  | ({ readonly reason: "unsupported"; readonly what: string } & CopyPlace)
  | ({ readonly reason: "cycle" } & CopyPlace);

class Faulted extends Error {
  readonly fault: CopyFault;
  constructor(fault: CopyFault) {
    super(fault.reason);
    this.fault = fault;
  }
}

/**
 * The values as answer values, or what stopped the copy. The first fault in
 * the order a Lua `next` walk meets values (the array part first, then the
 * rest) is the one reported.
 */
export function copyValues(
  values: readonly LuaValue[],
):
  | { readonly ok: true; readonly values: AnswerValue[] }
  | { readonly ok: false; readonly fault: CopyFault } {
  try {
    const out: AnswerValue[] = [];
    for (let i = 0; i < values.length; i++) {
      out.push(copy(values[i] as LuaValue, 0, { index: i, level: 0, key: false }));
    }
    return { ok: true, values: out };
  } catch (e) {
    if (e instanceof Faulted) return { ok: false, fault: e.fault };
    throw e;
  }
}

function copy(value: LuaValue, parent: number, at: CopyPlace): AnswerValue {
  const depth = parent + 1;
  if (depth > MAX_COPY_DEPTH) throw new Faulted({ reason: "depth", ...at });
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (value instanceof Uint8Array) return value;
  if (value.kind === "placeholder") {
    if (value.what === "cycle") throw new Faulted({ reason: "cycle", ...at });
    if (value.what === "deep") throw new Faulted({ reason: "depth", ...at });
    throw new Faulted({ reason: "unsupported", what: value.what, ...at });
  }
  const level = at.level + 1;
  const array: AnswerValue[] = [];
  for (let i = 0; i < value.array.length; i++) {
    // the key (a number) is copied first, at the level of the entries
    if (depth + 1 > MAX_COPY_DEPTH) {
      throw new Faulted({ reason: "depth", index: at.index, level, key: true });
    }
    array.push(copy(value.array[i] as LuaValue, depth, { index: at.index, level, key: false }));
  }
  const keyed: (readonly [AnswerValue, AnswerValue])[] = [];
  for (const [k, v] of value.keyed) {
    const key = copy(k, depth, { index: at.index, level, key: true });
    keyed.push([key, copy(v, depth, { index: at.index, level, key: false })]);
  }
  return { kind: "table", array, keyed };
}
