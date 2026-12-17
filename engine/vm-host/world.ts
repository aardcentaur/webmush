// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The TypeScript side of the module's world-function routine (the byte
// formats are the C side's, in vm/src/world.c). Only this folder
// touches the module, so the signature table is packed here, and each call's
// argument buffer is read and its results written here. What a function
// does, and whether it exists yet, is engine/script's (the dispatch it hands
// over in a `WorldBindingSpec`).

import type { LuaValue, VmHost, VmState } from "../api/vm.ts";
import type {
  WorldArg,
  WorldArgSpec,
  WorldBindingSpec,
  WorldReturn,
  WorldSignature,
  WorldValue,
} from "../api/world.ts";
import { encodeValueList, EncodingError, PLACEHOLDER_KINDS } from "./encoding.ts";
import type { WebmushVmModule } from "./module.ts";

// kind bytes (vm/src/world.c)
const KIND_CODE: Record<WorldArgSpec["kind"], number> = {
  any: 0,
  string: 1,
  "optional string": 2,
  number: 3,
  "optional number": 4,
  boolean: 5,
  "optional boolean": 6,
};
const F_WHOLE = 0x10,
  F_NAME = 0x20,
  F_STOCK = 0x40,
  F_INTEGER = 0x80;
const VARIADIC_CODE = { concat: 1, groups: 2, repeat: 3, "pass-through": 4 } as const;

// results of the import (world.c R_*)
const R_NONE = 0,
  R_NUMBER = 1,
  R_VALUES = 2,
  R_ERROR = 3;
// slot tags of the argument buffer (world.c W_*)
const W_STRREF = 16,
  W_NAME = 17,
  W_NAME_NEW = 18,
  W_NAME_RAW = 19,
  W_DEFAULT = 20,
  W_ABSENT = 21;

/** The most functions the module can bind (world.c MAX_FUNCS). */
export const MAX_WORLD_FUNCTIONS = 1024;

function kindByte(a: WorldArgSpec): number {
  let k = KIND_CODE[a.kind];
  if (k === undefined) throw new TypeError(`unknown argument kind ${String(a.kind)}`);
  if (a.whole) k |= F_WHOLE;
  if (a.name) k |= F_NAME;
  if (a.stock) k |= F_STOCK;
  if (a.integer) k |= F_INTEGER;
  return k;
}

/** One byte per character (U+0000..U+00FF): a name, a byte string. */
export function bytesOf(s: string): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0xff) throw new TypeError(`not a byte string (character ${c} at ${i})`);
    b[i] = c;
  }
  return b;
}

/** The table vm_world_load takes (its format is vm/src/world.c's). */
export function packWorldTable(
  functions: readonly WorldSignature[],
  globals: readonly (readonly [string, LuaValue])[],
): Uint8Array {
  if (functions.length > MAX_WORLD_FUNCTIONS) {
    throw new RangeError(`${functions.length} functions; the module binds ${MAX_WORLD_FUNCTIONS}`);
  }
  const out: number[] = [0x4d, 0x57, 1, functions.length & 0xff, functions.length >> 8];
  const u8 = (v: number, what: string): void => {
    if (!Number.isInteger(v) || v < 0 || v > 255) throw new RangeError(`${what}: ${v}`);
    out.push(v);
  };
  for (const f of functions) {
    const where = `${f.table}.${f.name}`;
    u8(
      f.table === "world" ? 0 : f.table === "utils" ? 1 : f.table === "host" ? 2 : 256,
      `${where} table`,
    );
    const name = bytesOf(f.name);
    u8(name.length, `${where} name length`);
    out.push(...name);
    u8(f.args.length, `${where} arguments`);
    for (const a of f.args) out.push(kindByte(a));
    u8(f.order.length, `${where} order`);
    for (const o of f.order) u8(o === "variadic" ? 0 : o, `${where} order entry`);
    const v = f.variadic;
    if (v === null) out.push(0);
    else {
      out.push(VARIADIC_CODE[v.kind]);
      u8(v.from, `${where} variadic from`);
      if (v.kind === "concat") {
        const sep = bytesOf(v.separator);
        u8(sep.length, `${where} separator`);
        out.push(...sep);
      } else if (v.kind === "groups") {
        u8(v.group.length, `${where} group size`);
        for (const a of v.group) out.push(kindByte(a));
        for (const o of v.order) u8(o, `${where} group order`);
      } else if (v.kind === "repeat") {
        out.push(kindByte(v.each));
      }
    }
  }
  const g = encodeValueList(globals.flatMap(([k, v]) => [bytesOf(k), v]));
  out.push(g.length & 0xff, (g.length >> 8) & 0xff, (g.length >> 16) & 0xff, g.length >>> 24);
  const head = Uint8Array.from(out);
  const all = new Uint8Array(head.length + g.length);
  all.set(head);
  all.set(g, head.length);
  return all;
}

/** A default as an implementation receives it: names as strings, other
 * strings as bytes. */
function defaultOf(a: WorldArgSpec): WorldArg {
  const d = a.default;
  if (d === undefined) return null;
  if (typeof d === "string" && !a.name) return bytesOf(d);
  return d;
}

/** Per function: the default of each position (declared, then the group or
 * repeat element). */
interface Defaults {
  readonly declared: readonly WorldArg[];
  readonly from: number;
  readonly cycle: readonly WorldArg[]; // group elements, or the repeated one
}

function latin1(H: Uint8Array, p: number, n: number): string {
  if (n <= 64) {
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(H[p + i] as number);
    return s;
  }
  let s = "";
  for (let i = 0; i < n; i += 8192) {
    s += String.fromCharCode(...H.subarray(p + i, p + Math.min(n, i + 8192)));
  }
  return s;
}

/** Thrown inside a call when the dispatch asks for nothing valid. */
class ResultError extends TypeError {
  override name = "ResultError";
}

function toLuaValue(v: WorldValue): LuaValue {
  return typeof v === "string" ? bytesOf(v) : v;
}

/**
 * The module side of the binding for one host instance: reads each call's
 * arguments, calls the dispatch, writes the results.
 */
export class WorldBridge {
  readonly #M: WebmushVmModule;
  readonly #spec: WorldBindingSpec;
  readonly #defaults: readonly Defaults[];
  readonly #displayNames: readonly string[];
  /** Names per state (the main thread's address), by id: each distinct name
   * is converted to a string once and remembered, because converting strings
   * is most of a call's cost. */
  readonly #names = new Map<number, string[]>();
  #view: DataView | null = null;
  #calls = 0;
  /** Names converted from bytes since load (tests: "a name seen twice is
   * converted once"). */
  nameConversions = 0;

  constructor(M: WebmushVmModule, spec: WorldBindingSpec) {
    this.#M = M;
    this.#spec = spec;
    this.#defaults = spec.functions.map((f) => {
      const v = f.variadic;
      const cycle =
        v?.kind === "groups"
          ? v.group.map(defaultOf)
          : v?.kind === "repeat"
            ? [defaultOf(v.each)]
            : [];
      return { declared: f.args.map(defaultOf), from: f.args.length + 1, cycle };
    });
    this.#displayNames = spec.functions.map((f) =>
      f.table === "world" ? f.name : `${f.table}.${f.name}`,
    );
  }

  /** The name a script sees for function `index`. */
  displayName(index: number): string {
    return this.#displayNames[index] ?? `#${index}`;
  }

  /** Forget a closed state's names. */
  forget(main: number): void {
    this.#names.delete(main);
  }

  #dv(): DataView {
    const buf = this.#M.HEAPU8.buffer;
    if (this.#view === null || this.#view.buffer !== buf) this.#view = new DataView(buf);
    return this.#view;
  }

  #default(index: number, position: number): WorldArg {
    const d = this.#defaults[index];
    if (!d) return null;
    if (position < d.from) return d.declared[position - 1] ?? null;
    if (d.cycle.length === 0) return null;
    return d.cycle[(position - d.from) % d.cycle.length] ?? null;
  }

  /** A value in the VM's value encoding at p (strings copied); returns [value, next position]. */
  #readValue(H: Uint8Array, dv: DataView, p: number, level: number): [LuaValue, number] {
    const tag = H[p++];
    switch (tag) {
      case 0:
        return [null, p];
      case 1:
        return [false, p];
      case 2:
        return [true, p];
      case 3:
        return [dv.getFloat64(p, true), p + 8];
      case 4: {
        const n = dv.getUint32(p, true);
        return [H.slice(p + 4, p + 4 + n), p + 4 + n];
      }
      case 5: {
        if (level > 100) throw new EncodingError("table nested too deeply");
        const n = dv.getUint32(p, true);
        p += 4;
        const array: LuaValue[] = [];
        for (let i = 0; i < n; i++) {
          const [v, q] = this.#readValue(H, dv, p, level + 1);
          array.push(v);
          p = q;
        }
        const k = dv.getUint32(p, true);
        p += 4;
        const keyed: (readonly [LuaValue, LuaValue])[] = [];
        for (let i = 0; i < k; i++) {
          const [key, q] = this.#readValue(H, dv, p, level + 1);
          const [val, r] = this.#readValue(H, dv, q, level + 1);
          keyed.push([key, val]);
          p = r;
        }
        return [{ kind: "table", array, keyed }, p];
      }
      case 6: {
        const what = PLACEHOLDER_KINDS[H[p] as number];
        if (!what) throw new EncodingError("unknown placeholder");
        return [{ kind: "placeholder", what }, p + 1];
      }
      default:
        throw new EncodingError(`unknown value tag ${tag}`);
    }
  }

  /** Reads one call's arguments from the buffer at `ptr`; the argument
   * count is left in `lastArgumentCount`. */
  readArgs(main: number, index: number, ptr: number): WorldArg[] {
    const H = this.#M.HEAPU8;
    const dv = this.#dv();
    let p = ptr;
    const n = dv.getUint32(p, true);
    this.lastArgumentCount = dv.getUint32(p + 4, true);
    p += 8;
    const args: WorldArg[] = new Array<WorldArg>(n);
    for (let i = 0; i < n; i++) {
      const tag = H[p] as number;
      switch (tag) {
        case 0:
          args[i] = null;
          p++;
          break;
        case 1:
          args[i] = false;
          p++;
          break;
        case 2:
          args[i] = true;
          p++;
          break;
        case 3:
          args[i] = dv.getFloat64(p + 1, true);
          p += 9;
          break;
        case W_STRREF: {
          const a = dv.getUint32(p + 1, true);
          args[i] = H.subarray(a, a + dv.getUint32(p + 5, true));
          p += 9;
          break;
        }
        case W_NAME: {
          const names = this.#names.get(main);
          const s = names?.[dv.getUint32(p + 1, true)];
          if (s === undefined) throw new EncodingError("unknown name id");
          args[i] = s;
          p += 5;
          break;
        }
        case W_NAME_NEW: {
          const id = dv.getUint32(p + 1, true);
          const s = latin1(H, dv.getUint32(p + 5, true), dv.getUint32(p + 9, true));
          this.nameConversions++;
          let names = this.#names.get(main);
          if (!names) this.#names.set(main, (names = []));
          names[id] = s;
          args[i] = s;
          p += 13;
          break;
        }
        case W_NAME_RAW:
          args[i] = latin1(H, dv.getUint32(p + 1, true), dv.getUint32(p + 5, true));
          this.nameConversions++;
          p += 9;
          break;
        case W_DEFAULT:
          args[i] = this.#default(index, i + 1);
          p++;
          break;
        case W_ABSENT:
          args[i] = undefined;
          p++;
          break;
        default: {
          const [v, q] = this.#readValue(H, dv, p, 0);
          args[i] = v;
          p = q;
        }
      }
    }
    return args;
  }

  /** Writes what the dispatch returned; returns the import's result code. */
  #write(r: WorldReturn, buf: number, moved: boolean): number {
    const M = this.#M;
    if (r === undefined) return R_NONE;
    if (typeof r === "number" && !moved) {
      this.#dv().setFloat64(buf, r, true);
      return R_NUMBER;
    }
    if (r !== null && typeof r === "object" && !Array.isArray(r) && !(r instanceof Uint8Array)) {
      const k = (r as { kind?: unknown }).kind;
      if (k === "raise") {
        const m = (r as { message: unknown }).message;
        const msg = typeof m === "string" ? bytesOf(m) : m instanceof Uint8Array ? m : null;
        if (msg === null) throw new ResultError("a raise without a message");
        const p = M._vm_world_reserve(4 + msg.length);
        if (p === 0) throw new ResultError("no memory for the error message");
        this.#dv().setUint32(p, msg.length, true);
        M.HEAPU8.set(msg, p + 4);
        return R_ERROR;
      }
    }
    // one string, boolean or nil: written in place (the common results)
    if (r instanceof Uint8Array || typeof r === "string") {
      const n = r.length;
      const p = M._vm_world_reserve(9 + n);
      if (p === 0) throw new ResultError("no memory for the results");
      const dv = this.#dv();
      const H = M.HEAPU8;
      dv.setUint32(p, 1, true);
      H[p + 4] = 4;
      dv.setUint32(p + 5, n, true);
      if (typeof r === "string") {
        for (let i = 0; i < n; i++) {
          const c = r.charCodeAt(i);
          if (c > 0xff) throw new ResultError(`not a byte string (character ${c} at ${i})`);
          H[p + 9 + i] = c;
        }
      } else H.set(r, p + 9);
      return R_VALUES;
    }
    if (r === null || typeof r === "boolean" || typeof r === "number") {
      const p = M._vm_world_reserve(r === null || typeof r === "boolean" ? 5 : 13);
      if (p === 0) throw new ResultError("no memory for the results");
      const dv = this.#dv();
      dv.setUint32(p, 1, true);
      if (typeof r === "number") {
        M.HEAPU8[p + 4] = 3;
        dv.setFloat64(p + 5, r, true);
      } else M.HEAPU8[p + 4] = r === null ? 0 : r ? 2 : 1;
      return R_VALUES;
    }
    const list = Array.isArray(r) ? (r as readonly WorldValue[]) : [r as WorldValue];
    const bytes = encodeValueList(list.map(toLuaValue));
    const p = M._vm_world_reserve(bytes.length);
    if (p === 0) throw new ResultError("no memory for the results");
    M.HEAPU8.set(bytes, p);
    return R_VALUES;
  }

  /**
   * One call from the module (Module.vmWorldCall). Exceptions from reading,
   * dispatching or writing propagate to the caller (host.ts), which turns
   * all but a death into `internal error in <Name>`.
   */
  call(state: VmState, main: number, index: number, ptr: number): number {
    const seq = ++this.#calls;
    const args = this.readArgs(main, index, ptr);
    const argc = this.lastArgumentCount;
    const r = this.#spec.dispatch(index, state, args, argc);
    // a call made meanwhile (a re-entry) may have moved the buffer
    return this.#write(r, ptr, this.#calls !== seq);
  }

  /** The argument count (lua_gettop) of the latest call read. */
  lastArgumentCount = 0;

  /** Writes a Lua error raising `message` (for host.ts's internal errors). */
  raise(message: string): number {
    return this.#write({ kind: "raise", message }, 0, true);
  }
}

/** The binding attached to a host: what attachWorldFunctions returns. */
export interface WorldAttachment {
  /** Names converted from bytes so far (each distinct name once per state). */
  readonly nameConversions: number;
}

/** Implemented by host.ts's HostImpl. */
export interface WorldAttachable {
  attachWorld(spec: WorldBindingSpec): WorldAttachment;
}

/**
 * Binds world functions to `host` (a host from `loadVmHost`): every state it
 * creates from now on has them. Must be called before the first state is
 * created, once. Throws otherwise.
 */
export function attachWorldFunctions(host: VmHost, spec: WorldBindingSpec): WorldAttachment {
  const h = host as unknown as Partial<WorldAttachable>;
  if (typeof h.attachWorld !== "function") {
    throw new TypeError("not a host from engine/vm-host's loadVmHost");
  }
  return h.attachWorld(spec);
}
