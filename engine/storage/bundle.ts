// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The read-only bundle: the lower of the store's two layers.
//
// The bundle is what the MUD's owner ships: MUSHclient's Lua modules, the
// default plugins and their images. It is delivered as one packed file,
// fetched and cached before any script runs, held in memory, and given to the
// store at start as a list of entries (`unpackBundle`). It takes no part in
// the backend's file pool.
//
// Packed format, version 1 (little-endian; all offsets in bytes):
//
//   0   8  magic, the ASCII bytes "MDBUNDL1"
//   8   u32 number of entries
//   12  u32 length of the index
//   16  u32 FNV-1a of the index
//   20  u32 FNV-1a of the data area
//   24  the index, one record per entry:
//         u8 kind (1 file, 2 folder)   u8 flags   u16 path length
//         f64 modified (ms since 1970)
//         u32 offset of the data in the data area   u32 data length
//         the path's bytes (relative to the install folder or a full path,
//         `\` separators)
//   24 + index length: the data area, the files' bytes one after another
//
// The flags byte: bit 0 is `keep` (a file never replaced by a newer
// client's: the store copies it into the player's files at start); the
// other bits are 0. A bundle packed before the byte held flags has 0 there,
// which reads as no flags.
//
// `packBundle` builds one from entries; a command-line packer
// may be a command-line wrapper around it. Files are not compressed: the
// web server compresses the whole file in transit.

import type { BundleEntry, ByteString, StorageError } from "../api/storage.ts";
import { EIO, fail, isError } from "./errors.ts";
import { fold, INSTALL_LAYOUT, INSTALL_SEGMENTS, isByteString, parsePath } from "./winpath.ts";

const MAGIC = "MDBUNDL1";
const FIXED = 24;
const RECORD = 20;
/** Bit 0 of an index record's flags byte: a file never replaced by a newer client's. */
const FLAG_KEEP = 1;

function fnv1a(u8: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < u8.length; i++) {
    h ^= u8[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Packs entries into one bundle file. Paths are byte strings. */
export function packBundle(entries: readonly BundleEntry[]): Uint8Array {
  let indexLen = 0;
  let dataLen = 0;
  for (const e of entries) {
    if (!isByteString(e.path) || e.path.length > 0xffff) {
      throw new Error(`packBundle: bad path ${JSON.stringify(e.path)}`);
    }
    indexLen += RECORD + e.path.length;
    if (e.kind === "file") dataLen += e.data?.length ?? 0;
  }
  const out = new Uint8Array(FIXED + indexLen + dataLen);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) out[i] = MAGIC.charCodeAt(i);
  dv.setUint32(8, entries.length, true);
  dv.setUint32(12, indexLen, true);
  let p = FIXED;
  let d = 0;
  const dataStart = FIXED + indexLen;
  for (const e of entries) {
    const data = e.kind === "file" ? (e.data ?? new Uint8Array(0)) : new Uint8Array(0);
    out[p] = e.kind === "file" ? 1 : 2;
    out[p + 1] = e.kind === "file" && e.keep === true ? FLAG_KEEP : 0;
    dv.setUint16(p + 2, e.path.length, true);
    dv.setFloat64(p + 4, e.modifiedMs ?? 0, true);
    dv.setUint32(p + 12, d, true);
    dv.setUint32(p + 16, data.length, true);
    for (let i = 0; i < e.path.length; i++) out[p + RECORD + i] = e.path.charCodeAt(i);
    p += RECORD + e.path.length;
    out.set(data, dataStart + d);
    d += data.length;
  }
  dv.setUint32(16, fnv1a(out.subarray(FIXED, dataStart)), true);
  dv.setUint32(20, fnv1a(out.subarray(dataStart)), true);
  return out;
}

/**
 * The entries of a packed bundle. File data are views into `packed` (not
 * copies). A damaged file gives "Input/output error".
 */
export function unpackBundle(packed: Uint8Array): BundleEntry[] | StorageError {
  const bad = (why: string) => fail(EIO, `bundle: ${why}`);
  if (packed.length < FIXED) return bad("too short");
  for (let i = 0; i < 8; i++) if (packed[i] !== MAGIC.charCodeAt(i)) return bad("not a bundle");
  const dv = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const count = dv.getUint32(8, true);
  const indexLen = dv.getUint32(12, true);
  const dataStart = FIXED + indexLen;
  if (dataStart > packed.length) return bad("index runs past the end");
  if (fnv1a(packed.subarray(FIXED, dataStart)) !== dv.getUint32(16, true)) {
    return bad("index checksum");
  }
  if (fnv1a(packed.subarray(dataStart)) !== dv.getUint32(20, true)) return bad("data checksum");
  const dataLen = packed.length - dataStart;
  const out: BundleEntry[] = [];
  let p = FIXED;
  for (let n = 0; n < count; n++) {
    if (p + RECORD > dataStart) return bad("index too short");
    const kind = packed[p];
    const flags = packed[p + 1]!;
    const len = dv.getUint16(p + 2, true);
    const modifiedMs = dv.getFloat64(p + 4, true);
    const off = dv.getUint32(p + 12, true);
    const size = dv.getUint32(p + 16, true);
    if (p + RECORD + len > dataStart) return bad("index too short");
    if (off + size > dataLen) return bad("data runs past the end");
    let path = "";
    for (let i = 0; i < len; i++) path += String.fromCharCode(packed[p + RECORD + i]!);
    p += RECORD + len;
    if (kind === 1) {
      const data = packed.subarray(dataStart + off, dataStart + off + size);
      out.push(
        (flags & FLAG_KEEP) !== 0
          ? { path, kind: "file", data, modifiedMs, keep: true }
          : { path, kind: "file", data, modifiedMs },
      );
    } else if (kind === 2) {
      out.push({ path, kind: "folder", modifiedMs });
    } else {
      return bad(`entry ${n} has kind ${kind}`);
    }
  }
  if (p !== dataStart) return bad("index longer than its entries");
  return out;
}

// ---- the bundle as a tree ----

/** A lock on one file, shared by every SQLite connection in the worker. */
export interface LockState {
  readonly shared: Set<number>;
  reserved: number;
  pending: number;
  exclusive: number;
}

/**
 * A file or folder of the store's lower layer, which is held in memory. It
 * is the bundle's, or with `own` one of the player's own from the pack
 * (pack.ts). Runtime fields are the store's.
 */
export interface BNode {
  readonly name: ByteString;
  readonly folder: boolean;
  readonly children: Map<ByteString, BNode> | null;
  data: Uint8Array | null;
  /** When it was created. A bundle entry has only a modified time, which stands here too. */
  ctime: number;
  mtime: number;
  /** A file never replaced by a newer client's (`BundleEntry.keep`). */
  readonly keep: boolean;
  /** One of the player's own entries, from the pack, and so not a file that came with the client. */
  readonly own: boolean;
  /** Open handles (the store's). */
  opens: number;
  lock: LockState | null;
  /** A number for SQLite's `identity`. */
  readonly id: number;
}

let nextBundleId = -1;

function folderNode(name: ByteString, mtime: number): BNode {
  return {
    name,
    folder: true,
    children: new Map(),
    data: null,
    ctime: mtime,
    mtime,
    keep: false,
    own: false,
    opens: 0,
    lock: null,
    id: nextBundleId--,
  };
}

/** A node for one of the player's own entries from the pack. */
export function ownNode(
  name: ByteString,
  data: Uint8Array | null,
  ctime: number,
  mtime: number,
): BNode {
  return {
    name,
    folder: data === null,
    children: data === null ? new Map() : null,
    data,
    ctime,
    mtime,
    keep: false,
    own: true,
    opens: 0,
    lock: null,
    id: nextBundleId--,
  };
}

/**
 * Builds the bundle's tree, rooted at the drive's root, with MUSHclient's
 * folder layout always present. Entries whose path is invalid or clashes
 * with an earlier one are left out and named in `problems`.
 */
export function bundleTree(
  entries: readonly BundleEntry[],
  now: number,
): { root: BNode; problems: string[]; files: number; bytes: number } {
  const root = folderNode("", now);
  const problems: string[] = [];
  let files = 0;
  let bytes = 0;
  const place = (
    path: ByteString,
    kind: "file" | "folder",
    data: Uint8Array | null,
    mtime: number,
    keep: boolean,
  ) => {
    const parsed = parsePath(path, INSTALL_SEGMENTS);
    if (isError(parsed) || parsed.device !== null || parsed.stream !== null) {
      problems.push(`bundle entry ${JSON.stringify(path)}: not a valid path`);
      return;
    }
    if (parsed.segs.length === 0) {
      problems.push(`bundle entry ${JSON.stringify(path)}: names the root`);
      return;
    }
    let dir = root;
    for (let i = 0; i < parsed.segs.length - 1; i++) {
      const seg = parsed.segs[i]!;
      let next = dir.children!.get(fold(seg));
      if (next === undefined) {
        next = folderNode(seg, mtime);
        dir.children!.set(fold(seg), next);
      } else if (!next.folder) {
        problems.push(`bundle entry ${JSON.stringify(path)}: ${seg} is a file`);
        return;
      }
      dir = next;
    }
    const name = parsed.segs[parsed.segs.length - 1]!;
    const existing = dir.children!.get(fold(name));
    if (existing !== undefined) {
      if (existing.folder && kind === "folder") return;
      problems.push(`bundle entry ${JSON.stringify(path)}: named twice`);
      return;
    }
    if (kind === "folder") {
      dir.children!.set(fold(name), folderNode(name, mtime));
    } else {
      const d = data ?? new Uint8Array(0);
      dir.children!.set(fold(name), {
        name,
        folder: false,
        children: null,
        data: d,
        ctime: mtime,
        mtime,
        keep,
        own: false,
        opens: 0,
        lock: null,
        id: nextBundleId--,
      });
      files++;
      bytes += d.length;
    }
  };
  place("C:\\" + INSTALL_SEGMENTS.join("\\"), "folder", null, now, false);
  for (const f of INSTALL_LAYOUT) place(f, "folder", null, now, false);
  for (const e of entries) {
    if (!isByteString(e.path)) {
      problems.push(`bundle entry: path is not a byte string`);
      continue;
    }
    place(
      e.path,
      e.kind,
      e.kind === "file" ? (e.data ?? null) : null,
      e.modifiedMs || now,
      e.kind === "file" && e.keep === true,
    );
  }
  return { root, problems, files, bytes };
}
