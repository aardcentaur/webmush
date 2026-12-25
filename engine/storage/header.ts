// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The header at the start of every backend file ("slot").
//
// Each slot is a 4096-byte header followed by the file's data, so data writes
// never touch the header and the file's size is the slot's size minus 4096.
// The header names the entry's own identity (uid), its parent's uid, its type
// and its name; the tree is rebuilt from the headers at start, so every
// change of name or place is one header write. The header is written as two
// alternating 2048-byte copies, each with a sequence number and a checksum;
// start-up uses the newest copy whose checksum is good, so a torn header write
// leaves the previous state.
//
// Layout of one copy (little-endian):
//   0  u32 magic "MDS2"      4 u32 version         8 u32 sequence
//   12 u8 type               13 u8 flags (bit 0: opaque folder)
//   16 f64 uid               24 f64 parent uid
//   32 f64 created (ms)      40 f64 modified (ms)
//   48 u16 name length       50 name bytes
//   2044 u32 FNV-1a of bytes 0..2043
//
// The version is 1 for every type but the pointer, which is written as
// version 2. A WebMUSH that reads only version 1 takes a store that holds a
// pointer for a newer one's and does not open it, so it never shows such a
// store without its packed files.

export const HEADER = 4096;
export const COPY = 2048;
const MAGIC = 0x3253444d; // "MDS2"
const VERSION = 1;
/** The version a pointer's header is written with, and the newest this code reads. */
const POINTER_VERSION = 2;
const NAME_OFF = 50;
export const NAME_MAX = COPY - 4 - NAME_OFF;

/** A slot not in use. */
export const T_FREE = 0;
/** A file; its parent is a folder, or a file when it is a stream of that file. */
export const T_FILE = 1;
export const T_DIR = 2;
/** Hides the bundle's entry of the same name (a deleted bundle file or folder). */
export const T_WHITEOUT = 3;
/**
 * Names the pack in use (pack.ts) in its name field. It is no entry of the
 * player's tree, so its uid and parent are 0. The bytes after its header
 * are left as they are.
 */
export const T_POINTER = 4;

export type SlotType = 0 | 1 | 2 | 3 | 4;

export interface Header {
  readonly seq: number;
  readonly type: SlotType;
  readonly opaque: boolean;
  readonly uid: number;
  readonly parent: number;
  readonly ctime: number;
  readonly mtime: number;
  /** Byte string. */
  readonly name: string;
}

function fnv1a(u8: Uint8Array, end: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < end; i++) {
    h ^= u8[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** One 2048-byte copy. The name must be a byte string of at most NAME_MAX. */
export function encodeHeader(h: Header): Uint8Array {
  const buf = new Uint8Array(COPY);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, h.type === T_POINTER ? POINTER_VERSION : VERSION, true);
  dv.setUint32(8, h.seq >>> 0, true);
  buf[12] = h.type;
  buf[13] = h.opaque ? 1 : 0;
  dv.setFloat64(16, h.uid, true);
  dv.setFloat64(24, h.parent, true);
  dv.setFloat64(32, h.ctime, true);
  dv.setFloat64(40, h.mtime, true);
  const n = Math.min(h.name.length, NAME_MAX);
  dv.setUint16(48, n, true);
  for (let i = 0; i < n; i++) buf[NAME_OFF + i] = h.name.charCodeAt(i) & 0xff;
  dv.setUint32(COPY - 4, fnv1a(buf, COPY - 4), true);
  return buf;
}

/** One copy, or null when it is not a good header. */
export function decodeHeader(buf: Uint8Array): Header | null {
  if (buf.length < COPY) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, COPY);
  if (dv.getUint32(0, true) !== MAGIC) return null;
  const version = dv.getUint32(4, true);
  if (version !== VERSION && version !== POINTER_VERSION) return null;
  if (dv.getUint32(COPY - 4, true) !== fnv1a(buf, COPY - 4)) return null;
  const type = buf[12]!;
  if ((version === POINTER_VERSION) !== (type === T_POINTER) || type > T_POINTER) return null;
  const len = dv.getUint16(48, true);
  if (len > NAME_MAX) return null;
  let name = "";
  for (let i = 0; i < len; i++) name += String.fromCharCode(buf[NAME_OFF + i]!);
  return {
    seq: dv.getUint32(8, true),
    type: type as SlotType,
    opaque: (buf[13]! & 1) !== 0,
    uid: dv.getFloat64(16, true),
    parent: dv.getFloat64(24, true),
    ctime: dv.getFloat64(32, true),
    mtime: dv.getFloat64(40, true),
    name,
  };
}

/** The newer good copy of a slot's first 4096 bytes, or null. */
export function newestHeader(raw: Uint8Array): Header | null {
  const a = decodeHeader(raw.subarray(0, COPY));
  const b = decodeHeader(raw.subarray(COPY, HEADER));
  if (a && b) return seqNewer(a.seq, b.seq) ? a : b;
  return a ?? b;
}

/**
 * The version of a header copy that bears the store's magic but a version
 * newer than this code reads (a store written by a newer WebMUSH), or null.
 * Such a file is the store's own, not damage, and is never discarded. A
 * whole copy of the pointer's version that is not a pointer counts too,
 * since this code does not know what it is.
 */
export function newerVersion(raw: Uint8Array): number | null {
  let found: number | null = null;
  for (const off of [0, COPY]) {
    if (raw.length < off + 8) continue;
    const dv = new DataView(raw.buffer, raw.byteOffset + off, 8);
    if (dv.getUint32(0, true) !== MAGIC) continue;
    const v = dv.getUint32(4, true);
    if (v > POINTER_VERSION) found = Math.max(found ?? 0, v);
    else if (v === POINTER_VERSION && raw.length >= off + COPY) {
      const copy = raw.subarray(off, off + COPY);
      const sum = new DataView(copy.buffer, copy.byteOffset, COPY).getUint32(COPY - 4, true);
      if (copy[12] !== T_POINTER && sum === fnv1a(copy, COPY - 4)) found = Math.max(found ?? 0, v);
    }
  }
  return found;
}

/**
 * Whether a backend file's first bytes hold nothing the store finished: an
 * empty file, a free header, or no good header at all (data is written
 * before a file's first header). Never true for a newer version's header.
 */
export function holdsNothing(raw: Uint8Array, size: number): boolean {
  if (size === 0) return true;
  if (newerVersion(raw) !== null) return false;
  const h = newestHeader(raw);
  return h === null || h.type === T_FREE;
}

/**
 * The header of bytes read without a handle (`getFile()`), where the two
 * copies agree: the newer good copy, and the other copy, if good, of the
 * same entry (the same uid) or a free header older than it (a slot
 * freed and used again). Anything else (no good copy, a free newest copy,
 * two different entries) is null: the bytes are not trusted. A free slot
 * read this way is not trusted either: an older copy of a file could read
 * as one.
 */
export function steadyHeader(raw: Uint8Array): Header | null {
  if (raw.length < HEADER) return null;
  const a = decodeHeader(raw.subarray(0, COPY));
  const b = decodeHeader(raw.subarray(COPY, HEADER));
  const newest = a !== null && b !== null ? (seqNewer(a.seq, b.seq) ? a : b) : (a ?? b);
  if (newest === null || newest.type === T_FREE) return null;
  const other = newest === a ? b : a;
  if (other === null) return newest;
  if (other.seq === newest.seq) return null;
  if (other.type === T_FREE) return newest;
  return other.uid === newest.uid ? newest : null;
}

/** True when sequence number x is at or after y (wrapping at 2^32). */
function seqNewer(x: number, y: number): boolean {
  return (x - y) >>> 0 < 0x80000000;
}
