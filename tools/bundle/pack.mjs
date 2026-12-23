#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Packs a folder into one bundle file: the read-only layer of the engine's
// store (what the MUD's owner ships: worlds, plugins, Lua modules, images).
// The folder stands for the MUSHclient install folder, so `worlds/x.mcl` in
// it is `worlds\x.mcl` to scripts. The engine fetches the packed file before
// its store starts. The fonts WebMUSH ships (fonts.mjs) are added.
//
//   node tools/bundle/pack.mjs <folder> <output file> [--notices <text file>]
//
// With `--notices`, the text file is copied beside the output as NOTICES.txt:
// the plain-text account of what the bundle holds and under which license,
// which the page shows.
//
// The format is the one engine/storage/bundle.ts reads (version 1,
// little-endian):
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
//   then the data area, the files' bytes one after another
//
// The flags byte: bit 0 marks a file a newer build's file never replaces
// (the client copies it into the player's files at first start); the other
// bits are 0, and a folder's byte is always 0. Packing a folder from the
// command line marks no file (the layered build marks them, layers.mjs), so
// its output is what it was before the byte held flags.
//
// Entries are written folders and files together in byte order of their
// paths, so the same folder always packs to the same bytes when nothing in
// it changed. Names are taken as UTF-8 bytes. Dot files (`.DS_Store` and the
// like) are left out. No compression: the web server compresses in transit.

import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { shippedFonts } from "./fonts.mjs";

const MAGIC = "MDBUNDL1";
const FIXED = 24;
const RECORD = 20;

/** FNV-1a, 32 bits, as the reader checks it. */
export function fnv1a(u8) {
  let h = 0x811c9dc5;
  for (let i = 0; i < u8.length; i++) {
    h ^= u8[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Bit 0 of an index record's flags byte: a file a newer build's file never replaces. */
const FLAG_KEEP = 1;

/**
 * Packs entries into one bundle file.
 * @param {readonly { path: Uint8Array, kind: "file" | "folder", data?: Uint8Array, modifiedMs?: number, keep?: boolean }[]} entries
 *   paths as bytes, relative to the install folder or full, `\` separators;
 *   `keep` marks a file never replaced by a newer build's (ignored on a folder)
 * @returns {Uint8Array}
 */
export function packEntries(entries) {
  let indexLen = 0;
  let dataLen = 0;
  for (const e of entries) {
    if (e.path.length === 0 || e.path.length > 0xffff) {
      throw new Error(`a bundle path must be 1 to 65535 bytes (${e.path.length})`);
    }
    indexLen += RECORD + e.path.length;
    if (e.kind === "file") dataLen += e.data?.length ?? 0;
  }
  const out = new Uint8Array(FIXED + indexLen + dataLen);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < MAGIC.length; i++) out[i] = MAGIC.charCodeAt(i);
  dv.setUint32(8, entries.length, true);
  dv.setUint32(12, indexLen, true);
  const dataStart = FIXED + indexLen;
  let p = FIXED;
  let d = 0;
  for (const e of entries) {
    const data = e.kind === "file" ? (e.data ?? new Uint8Array(0)) : new Uint8Array(0);
    out[p] = e.kind === "file" ? 1 : 2;
    out[p + 1] = e.kind === "file" && e.keep === true ? FLAG_KEEP : 0;
    dv.setUint16(p + 2, e.path.length, true);
    dv.setFloat64(p + 4, e.modifiedMs ?? 0, true);
    dv.setUint32(p + 12, d, true);
    dv.setUint32(p + 16, data.length, true);
    out.set(e.path, p + RECORD);
    p += RECORD + e.path.length;
    out.set(data, dataStart + d);
    d += data.length;
  }
  dv.setUint32(16, fnv1a(out.subarray(FIXED, dataStart)), true);
  dv.setUint32(20, fnv1a(out.subarray(dataStart)), true);
  return out;
}

const utf8 = new TextEncoder();
const BACKSLASH = 0x5c;

function compareBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/**
 * The entries for every file and folder under `dir` (not `dir` itself) and
 * for each of `fonts`, which have a modified time of 0.
 * @param {string} dir
 * @param {ReturnType<typeof shippedFonts>} [fonts]
 */
export function folderEntries(dir, fonts = []) {
  /** @type {{ path: Uint8Array, kind: "file" | "folder", data?: Uint8Array, modifiedMs: number }[]} */
  const entries = [];
  const walk = (abs, rel) => {
    for (const name of readdirSync(abs)) {
      if (name.startsWith(".")) continue;
      const full = path.join(abs, name);
      const st = statSync(full);
      const nameBytes = utf8.encode(name);
      const relBytes = rel === null ? nameBytes : new Uint8Array([...rel, BACKSLASH, ...nameBytes]);
      const modifiedMs = Math.floor(st.mtimeMs);
      if (st.isDirectory()) {
        entries.push({ path: relBytes, kind: "folder", modifiedMs });
        walk(full, relBytes);
      } else if (st.isFile()) {
        entries.push({ path: relBytes, kind: "file", data: readFileSync(full), modifiedMs });
      }
    }
  };
  if (!statSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
  walk(dir, null);
  for (const f of fonts) {
    entries.push({ path: utf8.encode(f.path), kind: "file", data: f.data, modifiedMs: 0 });
  }
  return entries.sort((a, b) => compareBytes(a.path, b.path));
}

/** Packs the folder `dir` and `fonts` (see `folderEntries`). */
export function packFolder(dir, fonts = []) {
  return packEntries(folderEntries(dir, fonts));
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--notices");
  const notices = at >= 0 ? args.splice(at, 2)[1] : undefined;
  const [dir, out] = args;
  if (dir === undefined || out === undefined || (at >= 0 && notices === undefined)) {
    console.error("usage: node tools/bundle/pack.mjs <folder> <output file> [--notices <file>]");
    process.exit(2);
  }
  let fonts;
  try {
    fonts = shippedFonts();
  } catch (e) {
    console.error(`bundle: ${e.message}. Nothing was packed.`);
    process.exit(1);
  }
  const entries = folderEntries(dir, fonts);
  const packed = packEntries(entries);
  mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  writeFileSync(out, packed);
  if (notices !== undefined) copyFileSync(notices, path.join(path.dirname(out), "NOTICES.txt"));
  const files = entries.filter((e) => e.kind === "file").length;
  console.log(
    `bundle: ${files} files, ${entries.length - files} folders, ${packed.length} bytes -> ${out}`,
  );
}

if (import.meta.main) main();
