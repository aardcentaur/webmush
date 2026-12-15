// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Zip files for export and import: a folder of the store goes out as one
// zip file, and a zip file comes in as entries.
//
// `zipEntries` turns `Storage.exportFolder`'s entries into one zip file;
// `unzipEntries` turns a zip file into entries for `Storage.importEntries`.
// Compression uses the platform's own deflate (`CompressionStream` and
// `DecompressionStream` with "deflate-raw", in every browser WebMUSH supports
// and in Node), so no compression code is carried here. A file that deflate
// does not shrink is stored.
//
// Names are bytes, as everywhere in the store: written as they are, `\`
// turned into `/`, without the "UTF-8 names" flag (MUSHclient's names are
// the Windows code page). Names read from a zip are taken as bytes too, also
// when a zip says they are UTF-8. Not supported: ZIP64 (65,535 entries or
// more, or a size or an offset of 4 GiB or more: the all-ones values of
// those fields mean "look in the ZIP64 record", so a plain zip stops one
// short of them), encryption, methods other than stored and deflate,
// archives split over several files. A zip that would pass those limits is
// refused before it is built (`ZipTooLarge`), never written with a field
// that wrapped.
//
// The zip is built whole in memory: the entries, their deflated bodies and
// the zip itself are all held at once, about three to four times the
// files' size at the peak.

import type { BundleEntry, StorageError } from "../api/storage.ts";
import { EINVAL, EIO, refuse } from "./errors.ts";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function transform(
  data: Uint8Array,
  ts: {
    readonly writable: WritableStream<BufferSource>;
    readonly readable: ReadableStream<Uint8Array>;
  },
): Promise<Uint8Array> {
  const writer = ts.writable.getWriter();
  const done = writer.write(new Uint8Array(data)).then(() => writer.close());
  const parts: Uint8Array[] = [];
  const reader = ts.readable.getReader();
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    parts.push(r.value);
  }
  await done;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function dosTime(ms: number): { time: number; date: number } {
  const d = new Date(ms > 315532800000 ? ms : 315532800000); // not before 1980
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

function fromDosTime(time: number, date: number): number {
  return new Date(
    (date >> 9) + 1980,
    ((date >> 5) & 15) - 1,
    date & 31,
    time >> 11,
    (time >> 5) & 63,
    (time & 31) * 2,
  ).getTime();
}

/** The most entries a zip without ZIP64 holds: 0xffff in the count means "see ZIP64". */
export const ZIP_MAX_ENTRIES = 0xfffe;
/** The largest size or offset a zip without ZIP64 holds: 0xffffffff means "see ZIP64". */
export const ZIP_MAX_BYTES = 0xfffffffe;

/** A zip that a plain zip (no ZIP64) cannot hold, or that the platform could not build in memory. */
export class ZipTooLarge extends Error {
  readonly what: "entries" | "bytes" | "memory";
  constructor(what: "entries" | "bytes" | "memory", message: string) {
    super(message);
    this.name = "ZipTooLarge";
    this.what = what;
  }
}

/**
 * A zip that could not be built in one piece, as a plain error for the
 * player (a `ZipTooLarge`, or the platform out of memory); null for any
 * other thrown value.
 */
export function zipRefusal(err: unknown): StorageError | null {
  let why: string;
  if (err instanceof ZipTooLarge) why = err.message;
  else if (err instanceof RangeError) why = "the browser could not hold the whole zip in memory";
  else return null;
  return refuse(
    EIO,
    `WebMUSH could not put your files into one zip in this browser: ${why}. Nothing has been ` +
      "changed. Close other tabs and windows to free memory and try again; if it still fails, " +
      "this version of WebMUSH cannot copy them out of this browser in one piece.",
  );
}

/** One entry's lengths, as the layout needs them. */
export interface ZipPiece {
  readonly nameLength: number;
  /** The body as stored (deflated or not). */
  readonly stored: number;
  /** The file's own length. */
  readonly raw: number;
}

/**
 * Where each entry's local header starts, where the central directory
 * starts and how long it is, and the zip's whole length. Throws
 * `ZipTooLarge` where any of them passes what a plain zip holds.
 */
export function zipLayout(pieces: readonly ZipPiece[]): {
  readonly offsets: readonly number[];
  readonly cdOffset: number;
  readonly cdSize: number;
  readonly total: number;
} {
  if (pieces.length > ZIP_MAX_ENTRIES) {
    throw new ZipTooLarge(
      "entries",
      `${pieces.length} files and folders, and a zip holds at most ${ZIP_MAX_ENTRIES}`,
    );
  }
  const offsets: number[] = [];
  let offset = 0;
  let cdSize = 0;
  for (const p of pieces) {
    if (p.stored > ZIP_MAX_BYTES || p.raw > ZIP_MAX_BYTES || offset > ZIP_MAX_BYTES) {
      throw new ZipTooLarge("bytes", "the zip would pass 4 GB, the most a zip can hold");
    }
    offsets.push(offset);
    offset += 30 + p.nameLength + p.stored;
    cdSize += 46 + p.nameLength;
  }
  if (offset > ZIP_MAX_BYTES || cdSize > ZIP_MAX_BYTES) {
    throw new ZipTooLarge("bytes", "the zip would pass 4 GB, the most a zip can hold");
  }
  return { offsets, cdOffset: offset, cdSize, total: offset + cdSize + 22 };
}

/** One zip file holding `entries` (paths relative, `\` or `/`). Throws `ZipTooLarge`. */
export async function zipEntries(entries: readonly BundleEntry[]): Promise<Uint8Array> {
  if (entries.length > ZIP_MAX_ENTRIES) {
    zipLayout(entries.map(() => ({ nameLength: 0, stored: 0, raw: 0 })));
  }
  const canDeflate = typeof CompressionStream === "function";
  const items: Array<{
    name: string;
    folder: boolean;
    raw: number;
    crc: number;
    method: number;
    body: Uint8Array;
    time: number;
    date: number;
  }> = [];
  for (const e of entries) {
    let name = e.path.replace(/\\/g, "/");
    if (e.kind === "folder" && !name.endsWith("/")) name += "/";
    const raw = e.kind === "file" ? (e.data ?? new Uint8Array(0)) : new Uint8Array(0);
    if (raw.length > ZIP_MAX_BYTES) {
      throw new ZipTooLarge("bytes", "one file is 4 GB or more, the most a zip can hold");
    }
    const crc = crc32(raw);
    let method = 0;
    let body = raw;
    if (canDeflate && raw.length > 0) {
      const packed = await transform(raw, new CompressionStream("deflate-raw"));
      if (packed.length < raw.length) {
        method = 8;
        body = packed;
      }
    }
    const { time, date } = dosTime(e.modifiedMs ?? Date.now());
    items.push({
      name,
      folder: e.kind === "folder",
      raw: raw.length,
      crc,
      method,
      body,
      time,
      date,
    });
  }
  const layout = zipLayout(
    items.map((x) => ({ nameLength: x.name.length, stored: x.body.length, raw: x.raw })),
  );
  let out: Uint8Array;
  try {
    out = new Uint8Array(layout.total);
  } catch {
    throw new ZipTooLarge("memory", "the browser could not hold the whole zip in memory");
  }
  const dv = new DataView(out.buffer);
  let cd = layout.cdOffset;
  items.forEach((x, i) => {
    const at = layout.offsets[i]!;
    dv.setUint32(at, 0x04034b50, true);
    dv.setUint16(at + 4, 20, true);
    dv.setUint16(at + 8, x.method, true);
    dv.setUint16(at + 10, x.time, true);
    dv.setUint16(at + 12, x.date, true);
    dv.setUint32(at + 14, x.crc, true);
    dv.setUint32(at + 18, x.body.length, true);
    dv.setUint32(at + 22, x.raw, true);
    dv.setUint16(at + 26, x.name.length, true);
    for (let k = 0; k < x.name.length; k++) out[at + 30 + k] = x.name.charCodeAt(k);
    out.set(x.body, at + 30 + x.name.length);
    dv.setUint32(cd, 0x02014b50, true);
    dv.setUint16(cd + 4, 20, true);
    dv.setUint16(cd + 6, 20, true);
    dv.setUint16(cd + 10, x.method, true);
    dv.setUint16(cd + 12, x.time, true);
    dv.setUint16(cd + 14, x.date, true);
    dv.setUint32(cd + 16, x.crc, true);
    dv.setUint32(cd + 20, x.body.length, true);
    dv.setUint32(cd + 24, x.raw, true);
    dv.setUint16(cd + 28, x.name.length, true);
    dv.setUint32(cd + 38, x.folder ? 0x10 : 0x20, true);
    dv.setUint32(cd + 42, at, true);
    for (let k = 0; k < x.name.length; k++) out[cd + 46 + k] = x.name.charCodeAt(k);
    cd += 46 + x.name.length;
  });
  const end = layout.cdOffset + layout.cdSize;
  dv.setUint32(end, 0x06054b50, true);
  dv.setUint16(end + 8, items.length, true);
  dv.setUint16(end + 10, items.length, true);
  dv.setUint32(end + 12, layout.cdSize, true);
  dv.setUint32(end + 16, layout.cdOffset, true);
  return out;
}

/** The entries of a zip file, paths with `\`; a damaged or unsupported zip gives an error. */
export async function unzipEntries(zip: Uint8Array): Promise<BundleEntry[] | StorageError> {
  const bad = (why: string) => refuse(EIO, `The zip file is damaged: ${why}.`);
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 0xffff; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return bad("it is not a zip file");
  const count = dv.getUint16(eocd + 10, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || cdOffset === 0xffffffff) {
    return refuse(EINVAL, "The zip file is in the ZIP64 format, which WebMUSH cannot read.");
  }
  const out: BundleEntry[] = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > zip.length || dv.getUint32(p, true) !== 0x02014b50) {
      return bad("its list of contents is broken");
    }
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const time = dv.getUint16(p + 12, true);
    const date = dv.getUint16(p + 14, true);
    const crc = dv.getUint32(p + 16, true);
    const csize = dv.getUint32(p + 20, true);
    const usize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    let name = "";
    for (let i = 0; i < nameLen; i++) name += String.fromCharCode(zip[p + 46 + i]!);
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 1) {
      return refuse(EINVAL, `${name} in the zip file is encrypted, which WebMUSH cannot read.`);
    }
    if (local + 30 > zip.length || dv.getUint32(local, true) !== 0x04034b50) {
      return bad(`the header of ${name} is broken`);
    }
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    if (start + csize > zip.length) return bad(`${name} runs past its end`);
    const path = name.replace(/\//g, "\\").replace(/\\$/, "");
    const modifiedMs = fromDosTime(time, date);
    if (name.endsWith("/")) {
      out.push({ path, kind: "folder", modifiedMs });
      continue;
    }
    const body = zip.subarray(start, start + csize);
    let data: Uint8Array;
    if (method === 0) {
      data = body.slice();
    } else if (method === 8) {
      try {
        data = await transform(body, new DecompressionStream("deflate-raw"));
      } catch {
        return bad(`${name} does not uncompress`);
      }
    } else {
      return refuse(
        EINVAL,
        `${name} in the zip file is compressed in a way WebMUSH cannot read (method ${method}).`,
      );
    }
    if (data.length !== usize || crc32(data) !== crc) return bad(`${name} fails its checksum`);
    out.push({ path, kind: "file", data, modifiedMs });
  }
  return out;
}
