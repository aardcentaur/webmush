// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A thread's file-call window: shared memory in which a thread's worker asks
// the engine, which holds the store, for one file call at a time.

export const FILE_WINDOW = {
  HEADER_BYTES: 64,
  DATA_BYTES: 64 * 1024,
  BYTES: 64 + 64 * 1024,
  STATE: 0,
  OP: 1,
  LEN: 2,
  RESULT: 3,
  /** 1 while a message asking the engine to look is on its way. */
  SIGNALLED: 4,
  CELLS: 8,
  NUMBERS_AT: 32,
  NUMBERS: 3,
} as const;

export const FILE_STATE = {
  IDLE: 0,
  REQUEST: 1,
  SERVING: 2,
  REPLY: 3,
  /** The engine has ended the thread's file access. */
  CLOSED: 4,
} as const;

export const FILE_OP = {
  open: 1,
  read: 2,
  write: 3,
  seek: 4,
  tell: 5,
  unread: 6,
  flush: 7,
  close: 8,
  stat: 9,
  readdir: 10,
  remove: 11,
  rename: 12,
  mkdir: 13,
  tmpfile: 14,
  more: 15,
} as const;

export interface FileWindow {
  readonly i32: Int32Array;
  readonly f64: Float64Array;
  readonly data: Uint8Array;
}

export function fileWindow(buffer: SharedArrayBuffer): FileWindow {
  return {
    i32: new Int32Array(buffer, 0, FILE_WINDOW.CELLS),
    f64: new Float64Array(buffer, FILE_WINDOW.NUMBERS_AT, FILE_WINDOW.NUMBERS),
    data: new Uint8Array(buffer, FILE_WINDOW.HEADER_BYTES, FILE_WINDOW.DATA_BYTES),
  };
}

export const WHENCE = ["set", "cur", "end"] as const;

const ERRNOS: readonly number[] = [1, 2, 5, 9, 13, 17, 20, 21, 22, 24, 28, 38, 41];

export function putByteString(data: Uint8Array, at: number, s: string): number {
  if (at + s.length > data.length) return -1;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0xff) return -1;
    data[at + i] = c;
  }
  return at + s.length;
}

export function getByteString(data: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i += 4096) {
    out += String.fromCharCode(...data.subarray(i, Math.min(end, i + 4096)));
  }
  return out;
}

function utf8Bytes(s: string): Uint8Array {
  const out: number[] = [];
  for (const ch of s) {
    let c = ch.codePointAt(0)!;
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else {
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
  }
  return Uint8Array.from(out);
}

function utf8String(b: Uint8Array): string {
  let out = "";
  for (let i = 0; i < b.length; ) {
    const c = b[i]!;
    const n = c < 0x80 ? 1 : c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
    let cp = n === 1 ? c : c & (0xff >> (n + 1));
    for (let k = 1; k < n; k++) cp = (cp << 6) | ((b[i + k] ?? 0) & 63);
    out += cp > 0x10ffff || (n === 1 && c >= 0x80) ? "\ufffd" : String.fromCodePoint(cp);
    i += n;
  }
  return out;
}

class Writer {
  readonly data: Uint8Array;
  readonly view: DataView;
  pos = 0;

  constructor(data: Uint8Array) {
    this.data = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  get left(): number {
    return this.data.length - this.pos;
  }

  u8(v: number): void {
    this.data[this.pos++] = v;
  }

  u32(v: number): void {
    this.view.setUint32(this.pos, v, true);
    this.pos += 4;
  }

  i32(v: number): void {
    this.view.setInt32(this.pos, v, true);
    this.pos += 4;
  }

  f64(v: number): void {
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  bytes(src: Uint8Array): void {
    this.data.set(src, this.pos);
    this.pos += src.length;
  }

  byteString(s: string): void {
    this.u32(s.length);
    const end = putByteString(this.data, this.pos, s);
    if (end < 0)
      throw new RangeError("a byte string does not fit or holds a character above U+00FF");
    this.pos = end;
  }

  text(s: string, max = this.left - 4): void {
    let b = utf8Bytes(s);
    if (b.length > max) {
      let cut = max;
      while (cut > 0 && (b[cut]! & 0xc0) === 0x80) cut--;
      b = b.subarray(0, cut);
    }
    this.u32(b.length);
    this.bytes(b);
  }
}

class Reader {
  readonly data: Uint8Array;
  readonly view: DataView;
  readonly end: number;
  pos = 0;

  constructor(data: Uint8Array, length: number) {
    if (length > data.length) throw new RangeError("a length beyond the data area");
    this.data = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.end = length;
  }

  #need(n: number): void {
    if (this.pos + n > this.end) throw new RangeError("the data ends too soon");
  }

  u8(): number {
    this.#need(1);
    return this.data[this.pos++]!;
  }

  u32(): number {
    this.#need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  i32(): number {
    this.#need(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64(): number {
    this.#need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  byteString(): string {
    const n = this.u32();
    this.#need(n);
    const s = getByteString(this.data, this.pos, this.pos + n);
    this.pos += n;
    return s;
  }

  text(): string {
    const n = this.u32();
    this.#need(n);
    const s = utf8String(this.data.slice(this.pos, this.pos + n));
    this.pos += n;
    return s;
  }
}

export interface CallError {
  readonly kind: "error";
  readonly errno: number;
  readonly message: string;
  readonly detail: string;
}

export function encodeError(data: Uint8Array, e: CallError): number {
  const w = new Writer(data);
  w.i32(e.errno);
  w.text(e.message, 1024);
  w.text(e.detail, w.left - 4);
  return w.pos;
}

export function decodeError(data: Uint8Array, length: number): CallError {
  const r = new Reader(data, length);
  const errno = r.i32();
  const message = r.text();
  const detail = r.text();
  return { kind: "error", errno: ERRNOS.includes(errno) ? errno : 5, message, detail };
}

export interface CallStat {
  readonly kind: "file" | "folder";
  readonly name: string;
  readonly path: string;
  readonly size: number;
  readonly createdMs: number;
  readonly modifiedMs: number;
  readonly layer: "bundle" | "player";
  readonly origin: "default" | "modified" | "own";
}

const STAT_KINDS = ["file", "folder"] as const;
const STAT_LAYERS = ["bundle", "player"] as const;
const STAT_ORIGINS = ["default", "modified", "own"] as const;

function indexIn<T>(list: readonly T[], v: T): number {
  const i = list.indexOf(v);
  if (i < 0) throw new RangeError(`${String(v)} is not one of ${list.join(", ")}`);
  return i;
}

function member<T>(list: readonly T[], i: number): T {
  const v = list[i];
  if (v === undefined) throw new RangeError(`${i} is not a known value`);
  return v;
}

export function encodeStat(data: Uint8Array, s: CallStat): number {
  const w = new Writer(data);
  w.u8(indexIn(STAT_KINDS, s.kind));
  w.u8(indexIn(STAT_LAYERS, s.layer));
  w.u8(indexIn(STAT_ORIGINS, s.origin));
  w.f64(s.size);
  w.f64(s.createdMs);
  w.f64(s.modifiedMs);
  w.byteString(s.name);
  w.byteString(s.path);
  return w.pos;
}

export function decodeStat(data: Uint8Array, length: number): CallStat {
  const r = new Reader(data, length);
  const kind = member(STAT_KINDS, r.u8());
  const layer = member(STAT_LAYERS, r.u8());
  const origin = member(STAT_ORIGINS, r.u8());
  const size = r.f64();
  const createdMs = r.f64();
  const modifiedMs = r.f64();
  const name = r.byteString();
  const path = r.byteString();
  return { kind, name, path, size, createdMs, modifiedMs, layer, origin };
}

export interface CallDirEntry {
  readonly name: string;
  readonly folder: boolean;
  readonly size: number;
  readonly createdMs: number;
  readonly accessedMs: number;
  readonly modifiedMs: number;
  readonly archive: boolean;
  readonly hidden: boolean;
  readonly readOnly: boolean;
  readonly system: boolean;
}

const ENTRY_FLAGS = { FOLDER: 1, ARCHIVE: 2, HIDDEN: 4, READ_ONLY: 8, SYSTEM: 16 } as const;

function encodeList<T>(
  data: Uint8Array,
  items: readonly T[],
  from: number,
  size: (item: T) => number,
  put: (w: Writer, item: T) => void,
): number {
  const w = new Writer(data);
  w.u32(0);
  let n = 0;
  for (let i = from; i < items.length; i++) {
    const item = items[i]!;
    if (size(item) > w.left) {
      if (n === 0) throw new RangeError("one entry does not fit the data area");
      break;
    }
    put(w, item);
    n++;
  }
  w.view.setUint32(0, n, true);
  return w.pos;
}

export function listCount(data: Uint8Array): number {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, true);
}

function decodeList<T>(data: Uint8Array, length: number, get: (r: Reader) => T, into: T[]): number {
  const r = new Reader(data, length);
  const n = r.u32();
  for (let i = 0; i < n; i++) into.push(get(r));
  return n;
}

export function encodeDirEntries(
  data: Uint8Array,
  entries: readonly CallDirEntry[],
  from: number,
): number {
  return encodeList(
    data,
    entries,
    from,
    (e) => 1 + 32 + 4 + e.name.length,
    (w, e) => {
      w.u8(
        (e.folder ? ENTRY_FLAGS.FOLDER : 0) |
          (e.archive ? ENTRY_FLAGS.ARCHIVE : 0) |
          (e.hidden ? ENTRY_FLAGS.HIDDEN : 0) |
          (e.readOnly ? ENTRY_FLAGS.READ_ONLY : 0) |
          (e.system ? ENTRY_FLAGS.SYSTEM : 0),
      );
      w.f64(e.size);
      w.f64(e.createdMs);
      w.f64(e.accessedMs);
      w.f64(e.modifiedMs);
      w.byteString(e.name);
    },
  );
}

export function decodeDirEntries(data: Uint8Array, length: number, into: CallDirEntry[]): number {
  return decodeList(
    data,
    length,
    (r) => {
      const flags = r.u8();
      const size = r.f64();
      const createdMs = r.f64();
      const accessedMs = r.f64();
      const modifiedMs = r.f64();
      const name = r.byteString();
      return {
        name,
        folder: (flags & ENTRY_FLAGS.FOLDER) !== 0,
        size,
        createdMs,
        accessedMs,
        modifiedMs,
        archive: (flags & ENTRY_FLAGS.ARCHIVE) !== 0,
        hidden: (flags & ENTRY_FLAGS.HIDDEN) !== 0,
        readOnly: (flags & ENTRY_FLAGS.READ_ONLY) !== 0,
        system: (flags & ENTRY_FLAGS.SYSTEM) !== 0,
      };
    },
    into,
  );
}
