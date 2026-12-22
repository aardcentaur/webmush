// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's arrays (methods_arrays.cpp, and the Lua wrappers of
// lua_methods.cpp): named maps of string keys to string values, one set for
// the world's script and one for each plugin, never saved. A plugin's arrays
// go with it when it is unloaded or reloaded.
//
// Keys, and array names, are ordered as MUSHclient's `array_less` orders
// them: two keys that are both whole numbers (digits after an optional sign)
// compare as 64-bit numbers, two that are not compare byte by byte, and a
// number comes before anything else. Keys that compare equal are the same
// key, so "1" and "01" name one entry, which keeps the spelling it was first
// made with.
//
// Return codes are MUSHclient's. 30055 means the array already exists and
// 30056 that it does not exist. 30057 means there was an odd number of values
// to import, and 30058 that an import replaced existing keys. 30059 is a bad
// delimiter, which must be one byte and not a backslash. 30060 means setting
// replaced an existing value, and 30061 that the key does not exist. 30062
// means no byte was free to stand for an escaped delimiter.

import type { ByteString, OwnerId } from "../../api/model.ts";
import type { LuaTable, LuaValue } from "../../api/vm.ts";
import type { WorldArg, WorldContext, WorldReturn } from "../../api/world.ts";
import { argText, bytes, luaNumberText, text } from "../bytes.ts";
import type { ScriptSession } from "../session.ts";
import { ctx, done, E, listOrNil, lstr, raise, type Registry, str } from "./common.ts";

export const ARRAY_CODES = {
  ArrayAlreadyExists: 30055,
  ArrayDoesNotExist: 30056,
  ArrayNotEvenNumberOfValues: 30057,
  ImportedWithDuplicates: 30058,
  BadDelimiter: 30059,
  SetReplacingExistingValue: 30060,
  KeyDoesNotExist: 30061,
  CannotImport: 30062,
} as const;
const A = ARRAY_CODES;

const INT64_MAX = 9223372036854775807n;
const INT64_MIN = -9223372036854775808n;

/** `IsStringNumber`: digits after an optional sign (and not the sign alone). */
function isStringNumber(s: ByteString): boolean {
  return /^[+-]?[0-9]+$/.test(s);
}

/** `_atoi64` of a string `isStringNumber` accepts: out of range is the nearest limit. */
function atoi64(s: ByteString): bigint {
  const n = BigInt(s[0] === "+" ? s.slice(1) : s);
  return n > INT64_MAX ? INT64_MAX : n < INT64_MIN ? INT64_MIN : n;
}

/** `array_less` as a three-way comparison. */
export function compareKeys(a: ByteString, b: ByteString): number {
  const an = isStringNumber(a);
  const bn = isStringNumber(b);
  if (an && bn) {
    const x = atoi64(a);
    const y = atoi64(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (!an && !bn) return a < b ? -1 : a > b ? 1 : 0;
  return an ? -1 : 1;
}

/** A `std::map` ordered by `array_less`. */
export class KeyedMap<V> {
  readonly #keys: ByteString[] = [];
  readonly #values: V[] = [];

  #find(key: ByteString): { at: number; found: boolean } {
    let lo = 0;
    let hi = this.#keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const c = compareKeys(this.#keys[mid]!, key);
      if (c === 0) return { at: mid, found: true };
      if (c < 0) lo = mid + 1;
      else hi = mid;
    }
    return { at: lo, found: false };
  }

  get size(): number {
    return this.#keys.length;
  }

  get(key: ByteString): V | undefined {
    const f = this.#find(key);
    return f.found ? this.#values[f.at] : undefined;
  }

  has(key: ByteString): boolean {
    return this.#find(key).found;
  }

  /** `insert`, then the value replaced if the key was there: true when it was new. */
  set(key: ByteString, value: V): boolean {
    const f = this.#find(key);
    if (f.found) {
      this.#values[f.at] = value;
      return false;
    }
    this.#keys.splice(f.at, 0, key);
    this.#values.splice(f.at, 0, value);
    return true;
  }

  delete(key: ByteString): boolean {
    const f = this.#find(key);
    if (!f.found) return false;
    this.#keys.splice(f.at, 1);
    this.#values.splice(f.at, 1);
    return true;
  }

  clear(): void {
    this.#keys.length = 0;
    this.#values.length = 0;
  }

  keys(): readonly ByteString[] {
    return this.#keys;
  }

  values(): readonly V[] {
    return this.#values;
  }
}

type Arrays = KeyedMap<KeyedMap<ByteString>>;

// The arrays of each owner, by the owner's model (a reloaded plugin has a
// new one), or by owner within a session that has no model for it.
const BY_MODEL = new WeakMap<object, Arrays>();
const BY_SESSION = new WeakMap<ScriptSession, Map<OwnerId, Arrays>>();

/** `GetArrayMap`: the calling owner's arrays. */
export function arraysOf(s: ScriptSession, owner: OwnerId): Arrays {
  const model = s.core.model.owner(owner);
  if (model !== undefined) {
    let a = BY_MODEL.get(model);
    if (a === undefined) BY_MODEL.set(model, (a = new KeyedMap()));
    return a;
  }
  let m = BY_SESSION.get(s);
  if (m === undefined) BY_SESSION.set(s, (m = new Map()));
  let a = m.get(owner);
  if (a === undefined) m.set(owner, (a = new KeyedMap()));
  return a;
}

function mine(c: WorldContext): Arrays {
  const { s, owner } = ctx(c);
  return arraysOf(s, owner);
}

/** `FindAndReplace`: every occurrence, left to right, not overlapping. */
function replaceAll(s: ByteString, target: ByteString, replacement: ByteString): ByteString {
  return s.split(target).join(replacement);
}

/** A string up to its first zero byte, as a C string is read. */
function cString(s: ByteString): ByteString {
  const z = s.indexOf("\0");
  return z === -1 ? s : s.slice(0, z);
}

/** One delimiter byte, not a backslash. */
function goodDelimiter(d: ByteString): boolean {
  return d.length === 1 && d !== "\\";
}

/** `ArrayImport` from a delimited string. */
export function importDelimited(
  array: KeyedMap<ByteString>,
  values: ByteString,
  delimiter: ByteString,
): number {
  const escaped = "\\" + delimiter;
  let s = values;
  let temp = "";
  if (s.includes(escaped)) {
    // A byte the string does not use stands for each escaped delimiter.
    let i = 1;
    for (; i <= 255; i++) {
      temp = String.fromCharCode(i);
      if (!s.includes(temp)) break;
    }
    if (i > 255) return A.CannotImport;
    s = replaceAll(s, escaped, temp);
  }
  const v = s === "" ? [] : s.split(delimiter);
  if (v.length & 1) return A.ArrayNotEvenNumberOfValues;
  let duplicates = 0;
  for (let i = 0; i < v.length; i += 2) {
    let key = replaceAll(v[i]!, "\\\\", "\\");
    if (temp !== "") key = replaceAll(key, temp, delimiter);
    let value = replaceAll(v[i + 1]!, "\\\\", "\\");
    if (temp !== "") value = replaceAll(value, temp, delimiter);
    if (!array.set(key, value)) duplicates++;
  }
  return duplicates ? A.ImportedWithDuplicates : E.OK;
}

/** A backslash doubled, then the delimiter escaped. */
function escape(s: ByteString, delimiter: ByteString): ByteString {
  return replaceAll(replaceAll(s, "\\", "\\\\"), delimiter, "\\" + delimiter);
}

/** `ArrayExport` and `ArrayExportKeys`. */
export function exportArray(
  arrays: Arrays,
  name: ByteString,
  delimiter: ByteString,
  withValues: boolean,
): number | ByteString {
  const array = arrays.get(name);
  if (array === undefined) return A.ArrayDoesNotExist;
  if (array.size === 0) return "";
  if (!goodDelimiter(delimiter)) return A.BadDelimiter;
  const keys = array.keys();
  const values = array.values();
  const parts: ByteString[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = escape(keys[i]!, delimiter);
    parts.push(withValues ? key + delimiter + escape(values[i]!, delimiter) : key);
  }
  return parts.join(delimiter);
}

/** Lua's type name of a value, as an argument error names it. */
function typeName(v: WorldArg): string {
  if (v === undefined) return "no value";
  if (v === null) return "nil";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return "number";
  if (typeof v === "string" || v instanceof Uint8Array) return "string";
  if (v.kind === "table") return "table";
  return v.what === "cycle" || v.what === "deep" ? "table" : v.what;
}

/** `my_checkstring` of an "any" argument: its text (cut at a zero byte), or the error. */
function checkString(c: WorldContext, v: WorldArg, position: number): ByteString | WorldReturn {
  if (typeof v === "string" || v instanceof Uint8Array || typeof v === "number") {
    return cString(argText(v));
  }
  return raise(`bad argument #${position} to '${c.name}' (string expected, got ${typeName(v)})`);
}

/** `lua_tostring` of a table's value: a string or a number, else nothing. */
function valueText(v: LuaValue): ByteString | null {
  if (v instanceof Uint8Array) return cString(text(v));
  if (typeof v === "number") return luaNumberText(v);
  return null;
}

/**
 * `ArrayImport` with a table. Every string key and its value go in, in Lua's
 * `next` order. A key that is not a string raises "table must have string
 * keys". A value that is neither a string nor a number raises "table values
 * must be strings or numbers", as in Fiendish's MUSHclient. The pairs before
 * the bad one stay in the array.
 */
function importTable(array: KeyedMap<ByteString>, t: LuaTable): WorldReturn {
  let duplicates = 0;
  const pairs: (readonly [LuaValue, LuaValue])[] = [
    ...t.array.map((v, i) => [i + 1, v] as const),
    ...t.keyed,
  ];
  for (const [k, v] of pairs) {
    if (!(k instanceof Uint8Array)) return raise("table must have string keys");
    const value = valueText(v);
    if (value === null) return raise("table values must be strings or numbers");
    if (!array.set(cString(text(k)), value)) duplicates++;
  }
  return duplicates ? A.ImportedWithDuplicates : E.OK;
}

/** The functions of this file, as a registry. */
export const ARRAY_FUNCTIONS: Registry = {
  "world.ArrayCreate": done((c, a) => {
    const arrays = mine(c);
    const name = str(a[0]);
    if (arrays.has(name)) return A.ArrayAlreadyExists;
    arrays.set(name, new KeyedMap());
    return E.OK;
  }),
  "world.ArrayDelete": done((c, a) => (mine(c).delete(str(a[0])) ? E.OK : A.ArrayDoesNotExist)),
  "world.ArrayClear": done((c, a) => {
    const array = mine(c).get(str(a[0]));
    if (array === undefined) return A.ArrayDoesNotExist;
    array.clear();
    return E.OK;
  }),
  "world.ArrayCount": done((c) => mine(c).size),
  "world.ArraySize": done((c, a) => mine(c).get(str(a[0]))?.size ?? 0),
  "world.ArrayExists": done((c, a) => mine(c).has(str(a[0]))),
  "world.ArrayKeyExists": done((c, a) => mine(c).get(str(a[0]))?.has(str(a[1])) ?? false),
  "world.ArrayGet": done((c, a) => {
    const v = mine(c).get(str(a[0]))?.get(str(a[1]));
    return v === undefined ? null : lstr(v);
  }),
  "world.ArraySet": done((c, a) => {
    const array = mine(c).get(str(a[0]));
    if (array === undefined) return A.ArrayDoesNotExist;
    return array.set(str(a[1]), str(a[2])) ? E.OK : A.SetReplacingExistingValue;
  }),
  "world.ArrayDeleteKey": done((c, a) => {
    const array = mine(c).get(str(a[0]));
    if (array === undefined) return A.ArrayDoesNotExist;
    return array.delete(str(a[1])) ? E.OK : A.KeyDoesNotExist;
  }),
  "world.ArrayGetFirstKey": done((c, a) => {
    const keys = mine(c).get(str(a[0]))?.keys();
    return keys === undefined || keys.length === 0 ? null : lstr(keys[0]!);
  }),
  "world.ArrayGetLastKey": done((c, a) => {
    const keys = mine(c).get(str(a[0]))?.keys();
    return keys === undefined || keys.length === 0 ? null : lstr(keys[keys.length - 1]!);
  }),
  "world.ArrayListAll": done((c) => listOrNil(mine(c).keys())),
  "world.ArrayListKeys": done((c, a) => listOrNil(mine(c).get(str(a[0]))?.keys() ?? [])),
  "world.ArrayListValues": done((c, a) => listOrNil(mine(c).get(str(a[0]))?.values() ?? [])),
  // Lua only: the array as a table of keys to values; nothing at all when
  // there is no such array.
  "world.ArrayList": done((c, a) => {
    const array = mine(c).get(str(a[0]));
    if (array === undefined) return undefined;
    const keys = array.keys();
    const values = array.values();
    return {
      kind: "table",
      array: [],
      keyed: keys.map((k, i) => [bytes(k), bytes(values[i]!)] as const),
    };
  }),
  "world.ArrayExport": done((c, a) => {
    const r = exportArray(mine(c), str(a[0]), str(a[1]), true);
    return typeof r === "number" ? r : lstr(r);
  }),
  "world.ArrayExportKeys": done((c, a) => {
    const r = exportArray(mine(c), str(a[0]), str(a[1]), false);
    return typeof r === "number" ? r : lstr(r);
  }),
  // A table as the second argument is Lua's own extension; otherwise the
  // delimiter (checked first) and the values are strings.
  "world.ArrayImport": done((c, a) => {
    const arrays = mine(c);
    const name = str(a[0]);
    const second = a[1];
    if (
      second !== undefined &&
      second !== null &&
      typeof second === "object" &&
      !(second instanceof Uint8Array) &&
      second.kind === "table"
    ) {
      const array = arrays.get(name);
      if (array === undefined) return A.ArrayDoesNotExist;
      return importTable(array, second);
    }
    let delimiter: ByteString = ",";
    if (a[2] !== undefined && a[2] !== null) {
      const d = checkString(c, a[2], 3);
      if (typeof d !== "string") return d;
      delimiter = d;
    }
    const values = checkString(c, second, 2);
    if (typeof values !== "string") return values;
    if (!goodDelimiter(delimiter)) return A.BadDelimiter;
    const array = arrays.get(name);
    if (array === undefined) return A.ArrayDoesNotExist;
    return importDelimited(array, values, delimiter);
  }),
};
