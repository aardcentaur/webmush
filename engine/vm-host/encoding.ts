// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The value encoding between TypeScript and the module, byte for byte as the
// C side in vm/src/vm.c reads and writes it. Arguments are written into the
// module's memory in one buffer and the module pushes them and makes the call
// (vm_call); results come back in the module's result buffer. One crossing
// per call: TypeScript never drives Lua's stack value by value, because every
// crossing between JavaScript and the module has a cost of its own.

import type { LuaPlaceholderKind, LuaTable, LuaValue, VmCallResult, VmResult } from "../api/vm.ts";

export const TAG_NIL = 0;
export const TAG_FALSE = 1;
export const TAG_TRUE = 2;
export const TAG_NUMBER = 3;
export const TAG_STRING = 4;
export const TAG_TABLE = 5;
export const TAG_PLACEHOLDER = 6;

/** Placeholder kinds by their byte (index 0 unused). */
export const PLACEHOLDER_KINDS: readonly (LuaPlaceholderKind | null)[] = [
  null,
  "function",
  "userdata",
  "lightuserdata",
  "thread",
  "cycle",
  "deep",
];

/** Tables nested deeper than this do not cross, in either direction. */
export const MAX_DEPTH = 100;

/** vm_run / vm_call outcome codes (vm/src/vm.c). Where a row is also a Lua
 * status, the number is Lua's. */
export const OUTCOME = {
  ok: 0,
  error: 2,
  syntax: 3,
  memory: 4,
  handler: 5,
  stopped: 6,
  missing: 7,
} as const;

/** A growable little-endian byte writer. */
class Writer {
  #buf = new Uint8Array(256);
  #view = new DataView(this.#buf.buffer);
  length = 0;

  #reserve(n: number): void {
    if (this.length + n <= this.#buf.length) return;
    let cap = this.#buf.length * 2;
    while (cap < this.length + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.#buf.subarray(0, this.length));
    this.#buf = next;
    this.#view = new DataView(next.buffer);
  }
  u8(v: number): void {
    this.#reserve(1);
    this.#buf[this.length++] = v;
  }
  u32(v: number): void {
    this.#reserve(4);
    this.#view.setUint32(this.length, v, true);
    this.length += 4;
  }
  f64(v: number): void {
    this.#reserve(8);
    this.#view.setFloat64(this.length, v, true);
    this.length += 8;
  }
  bytes(b: Uint8Array): void {
    this.#reserve(b.length);
    this.#buf.set(b, this.length);
    this.length += b.length;
  }
  result(): Uint8Array {
    return this.#buf.slice(0, this.length);
  }
}

function isTable(v: object): v is LuaTable {
  return (v as { kind?: unknown }).kind === "table";
}

function writeValue(w: Writer, v: LuaValue, level: number, open: Set<object>): void {
  if (v === null) return w.u8(TAG_NIL);
  if (v === true) return w.u8(TAG_TRUE);
  if (v === false) return w.u8(TAG_FALSE);
  if (typeof v === "number") {
    w.u8(TAG_NUMBER);
    return w.f64(v);
  }
  if (v instanceof Uint8Array) {
    w.u8(TAG_STRING);
    w.u32(v.length);
    return w.bytes(v);
  }
  if (typeof v === "object" && isTable(v)) {
    if (level >= MAX_DEPTH) {
      throw new TypeError(`a table argument is nested deeper than ${MAX_DEPTH} levels`);
    }
    if (open.has(v)) throw new TypeError("a table argument contains itself");
    open.add(v);
    w.u8(TAG_TABLE);
    w.u32(v.array.length);
    for (const x of v.array) writeValue(w, x, level + 1, open);
    w.u32(v.keyed.length);
    for (const [k, x] of v.keyed) {
      if (k === null) throw new TypeError("a table argument has a nil key");
      if (typeof k === "number" && Number.isNaN(k)) {
        throw new TypeError("a table argument has a NaN key");
      }
      writeValue(w, k, level + 1, open);
      writeValue(w, x, level + 1, open);
    }
    open.delete(v);
    return;
  }
  if (typeof v === "object" && (v as { kind?: unknown }).kind === "placeholder") {
    throw new TypeError("a placeholder cannot be passed into Lua");
  }
  throw new TypeError(`not a Lua value: ${typeof v}`);
}

/**
 * The argument buffer of vm_call: u32 name length, the name's bytes, u32
 * argument count, the arguments. Throws a TypeError for an argument that
 * cannot cross (nothing has run yet).
 */
export function encodeCall(name: Uint8Array, args: readonly LuaValue[]): Uint8Array {
  const w = new Writer();
  w.u32(name.length);
  w.bytes(name);
  w.u32(args.length);
  const open = new Set<object>();
  for (const a of args) writeValue(w, a, 0, open);
  return w.result();
}

/** A value list (u32 count, the values), for buffers other than vm_call's
 * (the world-function binding's constant tables). Throws a TypeError for a value that
 * cannot cross. */
export function encodeValueList(values: readonly LuaValue[]): Uint8Array {
  const w = new Writer();
  w.u32(values.length);
  const open = new Set<object>();
  for (const v of values) writeValue(w, v, 0, open);
  return w.result();
}

/** Thrown when a buffer from the module does not follow the encoding. */
export class EncodingError extends Error {
  override name = "EncodingError";
}

class Reader {
  readonly #b: Uint8Array;
  readonly #view: DataView;
  pos = 0;
  constructor(b: Uint8Array) {
    this.#b = b;
    this.#view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  get remaining(): number {
    return this.#b.length - this.pos;
  }
  #need(n: number): void {
    if (this.remaining < n) throw new EncodingError("result buffer truncated");
  }
  u8(): number {
    this.#need(1);
    return this.#b[this.pos++] as number;
  }
  u32(): number {
    this.#need(4);
    const v = this.#view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }
  f64(): number {
    this.#need(8);
    const v = this.#view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }
  bytes(n: number): Uint8Array {
    this.#need(n);
    const v = this.#b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }
}

function readValue(r: Reader, level: number): LuaValue {
  const tag = r.u8();
  switch (tag) {
    case TAG_NIL:
      return null;
    case TAG_FALSE:
      return false;
    case TAG_TRUE:
      return true;
    case TAG_NUMBER:
      return r.f64();
    case TAG_STRING:
      return r.bytes(r.u32());
    case TAG_TABLE: {
      if (level > MAX_DEPTH) throw new EncodingError("table nested too deeply");
      const n = r.u32();
      if (n > r.remaining) throw new EncodingError("result buffer truncated");
      const array: LuaValue[] = [];
      for (let i = 0; i < n; i++) array.push(readValue(r, level + 1));
      const k = r.u32();
      if (k > r.remaining) throw new EncodingError("result buffer truncated");
      const keyed: (readonly [LuaValue, LuaValue])[] = [];
      for (let i = 0; i < k; i++) {
        const key = readValue(r, level + 1);
        keyed.push([key, readValue(r, level + 1)]);
      }
      return { kind: "table", array, keyed };
    }
    case TAG_PLACEHOLDER: {
      const what = PLACEHOLDER_KINDS[r.u8()];
      if (what === null || what === undefined) throw new EncodingError("unknown placeholder");
      return { kind: "placeholder", what };
    }
    default:
      throw new EncodingError(`unknown value tag ${tag}`);
  }
}

/** Decodes a value list (u32 count, values). */
export function decodeValues(b: Uint8Array): LuaValue[] {
  const r = new Reader(b);
  const out = readValueList(r);
  if (r.remaining !== 0) throw new EncodingError("trailing bytes after the values");
  return out;
}

function readValueList(r: Reader): LuaValue[] {
  const n = r.u32();
  if (n > r.remaining) throw new EncodingError("result buffer truncated");
  const out: LuaValue[] = [];
  for (let i = 0; i < n; i++) out.push(readValue(r, 0));
  return out;
}

function readString(r: Reader): Uint8Array {
  if (r.u8() !== TAG_STRING) throw new EncodingError("expected a string");
  return r.bytes(r.u32());
}

/**
 * Decodes the result buffer of vm_run or vm_call: the outcome byte, then
 * ok: a value list; error: message string, traceback string or nil;
 * syntax: message string; the others: nothing.
 */
export function decodeResult(b: Uint8Array): VmCallResult {
  const r = new Reader(b);
  const out = r.u8();
  let result: VmCallResult;
  switch (out) {
    case OUTCOME.ok:
      result = { kind: "ok", values: readValueList(r) };
      break;
    case OUTCOME.error: {
      const message = readString(r);
      const tag = r.u8();
      let traceback: Uint8Array | null = null;
      if (tag === TAG_STRING) traceback = r.bytes(r.u32());
      else if (tag !== TAG_NIL) throw new EncodingError("expected a traceback or nil");
      result = { kind: "error", message, traceback };
      break;
    }
    case OUTCOME.syntax:
      result = { kind: "syntax", message: readString(r) };
      break;
    case OUTCOME.memory:
      result = { kind: "memory" };
      break;
    case OUTCOME.handler:
      result = { kind: "handler" };
      break;
    case OUTCOME.stopped:
      result = { kind: "stopped" };
      break;
    case OUTCOME.missing:
      result = { kind: "missing" };
      break;
    default:
      throw new EncodingError(`unknown outcome ${out}`);
  }
  if (r.remaining !== 0) throw new EncodingError("trailing bytes after the result");
  return result;
}

/** decodeResult for vm_run, which never reports `missing`. */
export function decodeRunResult(b: Uint8Array): VmResult {
  const res = decodeResult(b);
  if (res.kind === "missing") throw new EncodingError("vm_run reported missing");
  return res;
}
