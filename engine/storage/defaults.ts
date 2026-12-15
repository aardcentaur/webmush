// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The record of what each default file the player changed started from.
//
// The files that come with the client ("default files") are the bundle's.
// Where a file of the player's, or a deletion mark, hides one of them, the
// record keeps what the default was at that moment: its size and a 64-bit
// hash of its bytes. A newer client can then tell whether the default the
// player started from has changed since, and offer the new one. The hash is
// change detection only, not security: FNV-1a, 64 bits.
//
// It is one small JSON file in the player's layer (`DEFAULTS_RECORD`,
// relative to the install folder):
//
//   {"version":1,"files":{"C:\\MUSHCLIENT\\LUA\\X.LUA":
//     {"size":12,"hash":"af63dc4c8601ec8c","pristine":false}}}
//
// Keys are full paths, case-folded as the store folds names. `pristine`
// marks a player copy the store itself made from the default's bytes that
// nobody has written since: such a file still counts as the default.

import type { ByteString } from "../api/storage.ts";

/** Where the record lives, relative to the install folder. */
export const DEFAULTS_RECORD: ByteString = "webmush\\defaults.json";

/** The record's format version. */
export const DEFAULTS_VERSION = 1;

/** What one entry of the record holds. */
export interface DefaultStart {
  /** The default's size in bytes when the player's copy or mark was made. */
  readonly size: number;
  /** FNV-1a 64 of the default's bytes then, 16 hex digits. */
  readonly hash: string;
  /** A copy the store made of the default and nobody has written since. */
  readonly pristine: boolean;
}

/** FNV-1a, 64 bits, as 16 lower-case hex digits. Two 32-bit halves, no BigInt. */
export function hash64(data: Uint8Array): string {
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  for (let i = 0; i < data.length; i++) {
    lo = (lo ^ data[i]!) >>> 0;
    // times the prime 2^40 + 0x1b3, modulo 2^64
    const t = lo * 0x1b3;
    const carry = Math.floor(t / 0x100000000);
    const nlo = t >>> 0;
    hi = (Math.imul(hi, 0x1b3) + carry + (lo << 8)) >>> 0;
    lo = nlo;
  }
  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

/** The record as the file's bytes (one byte per character; keys are byte strings). */
export function encodeRecord(files: ReadonlyMap<ByteString, DefaultStart>): string {
  const out: Record<string, DefaultStart> = {};
  for (const k of [...files.keys()].sort()) {
    const e = files.get(k)!;
    out[k] = { size: e.size, hash: e.hash, pristine: e.pristine };
  }
  return JSON.stringify({ version: DEFAULTS_VERSION, files: out });
}

/**
 * The record read back from its text, or null where it is not one this
 * code wrote (not JSON, another version, a malformed entry): the caller
 * rebuilds it.
 */
export function decodeRecord(text: string): Map<ByteString, DefaultStart> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as { version?: unknown; files?: unknown };
  if (r.version !== DEFAULTS_VERSION) return null;
  if (typeof r.files !== "object" || r.files === null || Array.isArray(r.files)) return null;
  const out = new Map<ByteString, DefaultStart>();
  for (const [k, v] of Object.entries(r.files as Record<string, unknown>)) {
    if (typeof v !== "object" || v === null) return null;
    const e = v as { size?: unknown; hash?: unknown; pristine?: unknown };
    if (
      typeof e.size !== "number" ||
      !Number.isInteger(e.size) ||
      e.size < 0 ||
      typeof e.hash !== "string" ||
      !/^[0-9a-f]{16}$/.test(e.hash) ||
      typeof e.pristine !== "boolean"
    ) {
      return null;
    }
    for (let i = 0; i < k.length; i++) if (k.charCodeAt(i) > 0xff) return null;
    out.set(k, { size: e.size, hash: e.hash, pristine: e.pristine });
  }
  return out;
}
