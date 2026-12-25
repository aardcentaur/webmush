// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The pack is one backend file that holds many of the player's own small
// files together.
//
// Every slot is held open for the whole session, and some browsers let a
// site hold only so many files open at once (handle-limit.ts). Where the
// backend knows such a limit, the store keeps the player's own small files
// in one pack instead of a slot each. The pack is read whole into memory at
// start, without a handle, and its entries join the store's lower layer
// beside the bundle's, marked as the player's own (store.ts).
//
// A pack is written once and never changed. Each pack has a generation and
// is the backend file `p000001`, `p000002`, ... beside the slots. The one
// in use is named by the pointer, a slot of its own type (header.ts) whose
// name field holds the pack's generation, length and SHA-256. Writing the
// pointer's header is the moment a new pack takes effect. A pack file the
// pointer does not name is not in use and is removed at start.
//
// Layout (little-endian; all offsets in bytes):
//
//   0   8   magic, the ASCII bytes "MDPACK01"
//   8   f64 generation
//   16  f64 created (ms since 1970)
//   24  u32 number of entries
//   28  u32 length of the index
//   32  u32 length of the data area
//   36  u32 number of retired slots
//   40  the index, one record per entry:
//         u8 kind (1 file, 2 folder)   u8 flags (0)   u16 path length
//         f64 created   f64 modified
//         u32 offset of the data in the data area   u32 data length
//         the path's bytes (from the drive's root, `\` separators)
//   40 + index length: the data area, the files' bytes one after another
//   then the retire list, one record per slot:
//         f64 slot number   f64 uid   u32 header sequence
//         u8 type (1 file, 2 folder, 3 whiteout)   3 bytes of 0
//
// The retire list names the slots this pack made unnecessary. Those are the
// files and folders it took in, and the deletion marks over entries it left
// out. They are freed straight after the pointer is written. A start that
// finds one still there, with the same uid and header sequence, frees it
// then.

import type { ByteString, StorageError } from "../api/storage.ts";
import { EIO, fail } from "./errors.ts";
import { isByteString } from "./winpath.ts";

const MAGIC = "MDPACK01";
const FIXED = 40;
const RECORD = 28;
const RETIRED = 24;

/** A file goes into the pack only when it is smaller than this. */
export const PACK_FILE_CEILING = 1024 * 1024;
/** The most file data one pack holds. */
export const PACK_CAP = 64 * 1024 * 1024;

/** One file or folder of a pack. */
export interface PackEntry {
  /** From the drive's root, `\` separators, no trailing separator. */
  readonly path: ByteString;
  readonly kind: "file" | "folder";
  readonly createdMs: number;
  readonly modifiedMs: number;
  /** A file's bytes. Decoded entries hold views into the packed file. */
  readonly data?: Uint8Array;
}

/** A file to pack whose bytes are read straight into the packed file. */
export interface PackSource extends Omit<PackEntry, "data"> {
  readonly size: number;
  /** Fills `into` (of `size` bytes) with the file's bytes. */
  readonly fill: (into: Uint8Array) => void;
}

/** A slot a pack made unnecessary. */
export interface Retired {
  readonly slot: number;
  readonly uid: number;
  readonly seq: number;
  readonly type: 1 | 2 | 3;
}

export interface Pack {
  readonly generation: number;
  readonly createdMs: number;
  readonly entries: readonly PackEntry[];
  readonly retired: readonly Retired[];
}

/** The pack a pointer names. */
export interface Pointer {
  readonly generation: number;
  readonly length: number;
  /** SHA-256 of the whole pack file, in lower-case hex. */
  readonly sha256: string;
}

/** The pointer's name field. */
export function encodePointer(p: Pointer): ByteString {
  return `pack ${p.generation} ${p.length} ${p.sha256}`;
}

/** A pointer's name field read back, or null when it is not one. */
export function decodePointer(name: ByteString): Pointer | null {
  const m = /^pack (\d{1,15}) (\d{1,15}) ([0-9a-f]{64})$/.exec(name);
  if (m === null) return null;
  return { generation: Number(m[1]), length: Number(m[2]), sha256: m[3]! };
}

/** The SHA-256 of `bytes` in lower-case hex, or null where the platform has no Web Crypto. */
export async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (subtle === undefined) return null;
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** Whether a file's first bytes are a SQLite database's. */
export function isSqliteDatabase(first: Uint8Array): boolean {
  const want = "SQLite format 3\0";
  if (first.length < want.length) return false;
  for (let i = 0; i < want.length; i++) if (first[i] !== want.charCodeAt(i)) return false;
  return true;
}

function sizeOf(e: PackEntry | PackSource): number {
  if (e.kind !== "file") return 0;
  return "size" in e ? e.size : (e.data?.length ?? 0);
}

/** Packs entries and the retire list into one pack file. Paths are byte strings. */
export function encodePack(
  generation: number,
  createdMs: number,
  entries: ReadonlyArray<PackEntry | PackSource>,
  retired: readonly Retired[],
): Uint8Array {
  let indexLen = 0;
  let dataLen = 0;
  for (const e of entries) {
    if (!isByteString(e.path) || e.path.length > 0xffff) {
      throw new Error(`encodePack: bad path ${JSON.stringify(e.path)}`);
    }
    indexLen += RECORD + e.path.length;
    dataLen += sizeOf(e);
  }
  if (indexLen > 0xffffffff || dataLen > 0xffffffff) throw new Error("encodePack: too large");
  const out = new Uint8Array(FIXED + indexLen + dataLen + retired.length * RETIRED);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) out[i] = MAGIC.charCodeAt(i);
  dv.setFloat64(8, generation, true);
  dv.setFloat64(16, createdMs, true);
  dv.setUint32(24, entries.length, true);
  dv.setUint32(28, indexLen, true);
  dv.setUint32(32, dataLen, true);
  dv.setUint32(36, retired.length, true);
  const dataStart = FIXED + indexLen;
  let p = FIXED;
  let d = 0;
  for (const e of entries) {
    const size = sizeOf(e);
    out[p] = e.kind === "file" ? 1 : 2;
    dv.setUint16(p + 2, e.path.length, true);
    dv.setFloat64(p + 4, e.createdMs, true);
    dv.setFloat64(p + 12, e.modifiedMs, true);
    dv.setUint32(p + 20, d, true);
    dv.setUint32(p + 24, size, true);
    for (let i = 0; i < e.path.length; i++) out[p + RECORD + i] = e.path.charCodeAt(i);
    p += RECORD + e.path.length;
    if (size > 0) {
      const into = out.subarray(dataStart + d, dataStart + d + size);
      if ("fill" in e) e.fill(into);
      else into.set(e.data!);
    }
    d += size;
  }
  let r = dataStart + dataLen;
  for (const x of retired) {
    dv.setFloat64(r, x.slot, true);
    dv.setFloat64(r + 8, x.uid, true);
    dv.setUint32(r + 16, x.seq >>> 0, true);
    out[r + 20] = x.type;
    r += RETIRED;
  }
  return out;
}

/**
 * A pack file's entries and retire list. File data are views into `packed`
 * (not copies). A file that is short, torn or not a pack gives
 * "Input/output error".
 */
export function decodePack(packed: Uint8Array): Pack | StorageError {
  const bad = (why: string) => fail(EIO, `pack: ${why}`);
  if (packed.length < FIXED) return bad("too short");
  for (let i = 0; i < 8; i++) if (packed[i] !== MAGIC.charCodeAt(i)) return bad("not a pack");
  const dv = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const generation = dv.getFloat64(8, true);
  const createdMs = dv.getFloat64(16, true);
  const count = dv.getUint32(24, true);
  const indexLen = dv.getUint32(28, true);
  const dataLen = dv.getUint32(32, true);
  const retiredCount = dv.getUint32(36, true);
  const dataStart = FIXED + indexLen;
  if (dataStart + dataLen + retiredCount * RETIRED !== packed.length) {
    return bad("its length is not what its head says");
  }
  const entries: PackEntry[] = [];
  let p = FIXED;
  for (let n = 0; n < count; n++) {
    if (p + RECORD > dataStart) return bad("index too short");
    const kind = packed[p];
    const len = dv.getUint16(p + 2, true);
    const created = dv.getFloat64(p + 4, true);
    const modified = dv.getFloat64(p + 12, true);
    const off = dv.getUint32(p + 20, true);
    const size = dv.getUint32(p + 24, true);
    if (p + RECORD + len > dataStart) return bad("index too short");
    if (off + size > dataLen) return bad("data runs past the end");
    let path = "";
    for (let i = 0; i < len; i++) path += String.fromCharCode(packed[p + RECORD + i]!);
    p += RECORD + len;
    if (kind === 1) {
      entries.push({
        path,
        kind: "file",
        createdMs: created,
        modifiedMs: modified,
        data: packed.subarray(dataStart + off, dataStart + off + size),
      });
    } else if (kind === 2) {
      entries.push({ path, kind: "folder", createdMs: created, modifiedMs: modified });
    } else {
      return bad(`entry ${n} has kind ${kind}`);
    }
  }
  if (p !== dataStart) return bad("index longer than its entries");
  const retired: Retired[] = [];
  let r = dataStart + dataLen;
  for (let n = 0; n < retiredCount; n++, r += RETIRED) {
    const type = packed[r + 20];
    if (type !== 1 && type !== 2 && type !== 3) return bad(`retired slot ${n} has type ${type}`);
    retired.push({
      slot: dv.getFloat64(r, true),
      uid: dv.getFloat64(r + 8, true),
      seq: dv.getUint32(r + 16, true),
      type,
    });
  }
  return { generation, createdMs, entries, retired };
}
