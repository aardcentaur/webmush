// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Files on the store: the module's import `Module.vmStore(op, a, b, c, d)`
// (vm/src/store.h has the operations and their arguments), answered with the
// `Storage` the host was given. Lua's file calls (vm/src/store_io.c), the
// directory scan behind utils.readdir and SQLite's file layer
// (vm/src/sqlite_vfs.c) all come here, so a script, SQLite and the engine
// see one copy of every file.
//
// The module holds small numbered handles, never the store's own file ids
// (an anonymous file's id is a large negative number, which the module could
// not tell from an error). Results are numbers: >= 0, or minus the Windows C
// library's error number the store gave.
//
// Paths and modes cross as bytes and become byte strings (one character per
// byte), never decoded.

import type {
  ByteString,
  FileId,
  SeekWhence,
  SqliteLockLevel,
  Storage,
  StorageError,
} from "../api/storage.ts";
import type { WebmushVmModule } from "./module.ts";

/** Operation numbers (vm/src/store.h). */
export const ST = {
  open: 1,
  read: 2,
  write: 3,
  seek: 4,
  tell: 5,
  unread: 6,
  close: 7,
  flush: 8,
  remove: 9,
  rename: 10,
  tmpfile: 11,
  tmpname: 12,
  readdir: 13,
  sqlOpen: 20,
  sqlRead: 21,
  sqlWrite: 22,
  sqlTruncate: 23,
  sqlSync: 24,
  sqlSize: 25,
  sqlLock: 26,
  sqlUnlock: 27,
  sqlReserved: 28,
  sqlClose: 29,
  sqlDelete: 30,
  sqlAccess: 31,
  sqlFullPath: 32,
  sqlIdentity: 33,
} as const;

const EIO = 5;
const EBADF = 9;
const EEXIST = 17;
const EINVAL = 22;

/** Where `os.tmpname` names live (created when first needed). */
const TEMP_FOLDER = "temp";

// _A_ bits of the Windows C library's _finddata (vm/src/compat/io.h)
const A_RDONLY = 0x01;
const A_HIDDEN = 0x02;
const A_SYSTEM = 0x04;
const A_SUBDIR = 0x10;
const A_ARCH = 0x20;

function isError(v: unknown): v is StorageError {
  return typeof v === "object" && v !== null && (v as { kind?: unknown }).kind === "error";
}

/** Bytes to a byte string, one character per byte. */
export function byteString(bytes: Uint8Array): ByteString {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return s;
}

/** A byte string to bytes; null if a character is above U+00FF. */
function bytesOfString(s: string): Uint8Array | null {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0xff) return null;
    out[i] = c;
  }
  return out;
}

const WHENCE: readonly SeekWhence[] = ["set", "cur", "end"];

/** The module's file handles and the store they lead to. */
export class StoreBridge {
  readonly #M: WebmushVmModule;
  readonly #store: Storage;
  readonly #onError: (e: unknown) => void;
  readonly #handles = new Map<number, FileId>();
  #next = 1;
  /** The store's identity of a file (any number) to the key the module
   * sees (1, 2, ...), which keys the write-ahead log's shared memory. */
  readonly #keys = new Map<number, number>();
  #tmpCount: number;

  constructor(M: WebmushVmModule, store: Storage, onError: (e: unknown) => void) {
    this.#M = M;
    this.#store = store;
    this.#onError = onError;
    this.#tmpCount = Math.floor(Math.random() * 0x8000);
  }

  /** Handles the module holds (tests). */
  get openHandles(): number {
    return this.#handles.size;
  }

  /** Module.vmStore. A store that throws (a programming error) is reported
   * and the module sees "Input/output error"; nothing is thrown through the
   * module. */
  call(op: number, a: number, b: number, c: number, d: number): number {
    try {
      return this.#dispatch(op, a, b, c, d);
    } catch (e) {
      this.#onError(e);
      return -EIO;
    }
  }

  /**
   * Closes every file the module still holds. Called when the instance dies,
   * so that a dead module leaves no file open (an open file cannot be
   * removed or renamed) for the store the next instance uses.
   */
  closeAll(): void {
    for (const id of this.#handles.values()) {
      try {
        this.#store.close(id);
      } catch (e) {
        this.#onError(e);
      }
    }
    this.#handles.clear();
  }

  #bytes(p: number, n: number): Uint8Array {
    return this.#M.HEAPU8.subarray(p, p + n);
  }
  #path(p: number, n: number): ByteString {
    return byteString(this.#bytes(p, n));
  }
  #cString(p: number): string {
    const heap = this.#M.HEAPU8;
    let e = p;
    while (heap[e] !== 0) e++;
    return byteString(heap.subarray(p, e));
  }
  #id(h: number): FileId | null {
    return this.#handles.get(h) ?? null;
  }
  #add(id: FileId): number {
    const h = this.#next++;
    this.#handles.set(h, id);
    return h;
  }
  #num(r: number | StorageError): number {
    return isError(r) ? -r.errno : r;
  }
  #none(r: undefined | StorageError): number {
    return isError(r) ? -r.errno : 0;
  }
  /** Writes a byte string into the module's memory: its length, or -EINVAL
   * when it does not fit or is not a byte string. */
  #putString(s: string, p: number, cap: number): number {
    const bytes = bytesOfString(s);
    if (bytes === null || bytes.length > cap) return -EINVAL;
    this.#M.HEAPU8.set(bytes, p);
    return bytes.length;
  }

  #dispatch(op: number, a: number, b: number, c: number, d: number): number {
    const S = this.#store;
    switch (op) {
      case ST.open: {
        const r = S.open(this.#path(a, b), this.#cString(c));
        return isError(r) ? -r.errno : this.#add(r);
      }
      case ST.tmpfile: {
        const r = S.sqlite.open(null, {
          readWrite: true,
          create: true,
          exclusive: false,
          deleteOnClose: true,
        });
        return isError(r) ? -r.errno : this.#add(r);
      }
      case ST.sqlOpen: {
        const r = S.sqlite.open(a === 0 ? null : this.#path(a, b), {
          readWrite: (c & 1) !== 0,
          create: (c & 2) !== 0,
          exclusive: (c & 4) !== 0,
          deleteOnClose: (c & 8) !== 0,
        });
        return isError(r) ? -r.errno : this.#add(r);
      }
      case ST.remove:
        return this.#none(S.remove(this.#path(a, b)));
      case ST.rename:
        return this.#none(S.rename(this.#path(a, b), this.#path(c, d)));
      case ST.tmpname:
        return this.#tmpname(a, b);
      case ST.readdir:
        return this.#readdir(this.#path(a, b));
      case ST.sqlDelete:
        return this.#none(S.sqlite.delete(this.#path(a, b)));
      case ST.sqlAccess:
        return S.sqlite.access(this.#path(a, b), c === 0 ? "exists" : "readwrite") ? 1 : 0;
      case ST.sqlFullPath: {
        const r = S.sqlite.fullPathname(this.#path(a, b));
        return isError(r) ? -r.errno : this.#putString(r, c, d);
      }
    }
    // the rest act on an open file
    const id = this.#id(a);
    if (id === null) return -EBADF;
    switch (op) {
      case ST.read:
        return this.#num(S.read(id, this.#bytes(b, c)));
      case ST.write:
        return this.#num(S.write(id, this.#bytes(b, c)));
      case ST.seek: {
        const whence = WHENCE[c];
        return whence === undefined ? -EINVAL : this.#num(S.seek(id, b, whence));
      }
      case ST.tell:
        return this.#num(S.tell(id));
      case ST.unread:
        return this.#num(S.unread(id, b));
      case ST.flush:
        return this.#none(S.flush(id));
      case ST.close:
      case ST.sqlClose: {
        this.#handles.delete(a);
        return this.#none(op === ST.close ? S.close(id) : S.sqlite.close(id));
      }
      case ST.sqlRead:
        return this.#num(S.sqlite.read(id, this.#bytes(b, c), d));
      case ST.sqlWrite:
        return this.#none(S.sqlite.write(id, this.#bytes(b, c), d));
      case ST.sqlTruncate:
        return this.#none(S.sqlite.truncate(id, b));
      case ST.sqlSync:
        return this.#none(S.sqlite.sync(id));
      case ST.sqlSize:
        return this.#num(S.sqlite.size(id));
      case ST.sqlLock: {
        const r = S.sqlite.lock(id, b as SqliteLockLevel);
        return isError(r) ? -r.errno : r ? 1 : 0;
      }
      case ST.sqlUnlock:
        return this.#none(S.sqlite.unlock(id, b as SqliteLockLevel));
      case ST.sqlReserved: {
        const r = S.sqlite.checkReservedLock(id);
        return isError(r) ? -r.errno : r ? 1 : 0;
      }
      case ST.sqlIdentity: {
        const r = S.sqlite.identity(id);
        if (isError(r)) return -r.errno;
        let key = this.#keys.get(r);
        if (key === undefined) {
          key = this.#keys.size + 1;
          this.#keys.set(r, key);
        }
        return key;
      }
    }
    return -EINVAL;
  }

  /**
   * os.tmpname: a name that does not exist yet in the install folder's temp
   * folder, created if missing, in the shape Windows' C library gives
   * (`s` and a base-32 number, then `.` and a counter); the file itself is
   * not created.
   */
  #tmpname(p: number, cap: number): number {
    const S = this.#store;
    const folder = S.installFolder + TEMP_FOLDER;
    const made = S.mkdir(folder);
    if (isError(made) && made.errno !== EEXIST) return -made.errno;
    for (let tries = 0; tries < 1000; tries++) {
      const n = this.#tmpCount++;
      const name = `${folder}\\s${(n >>> 5).toString(32)}.${n & 31}`;
      if (isError(S.stat(name))) return this.#putString(name, p, cap);
    }
    return -EEXIST;
  }

  /** utils.readdir's listing, encoded as vm/src/store.h says, in memory the
   * module frees. */
  #readdir(pattern: ByteString): number {
    const r = this.#store.readdir(pattern);
    if (isError(r)) return -r.errno;
    const names = r.map((e) => bytesOfString(e.name) ?? new Uint8Array(0));
    let size = 4;
    for (const n of names) size += 4 + n.length + 4 + 32;
    const M = this.#M;
    const p = M._malloc(size);
    if (p === 0) return -12;
    const view = new DataView(M.HEAPU8.buffer, p, size);
    view.setUint32(0, r.length, true);
    let o = 4;
    r.forEach((e, i) => {
      const name = names[i]!;
      view.setUint32(o, name.length, true);
      M.HEAPU8.set(name, p + o + 4);
      o += 4 + name.length;
      const attrib =
        (e.folder ? A_SUBDIR : 0) |
        (e.archive ? A_ARCH : 0) |
        (e.hidden ? A_HIDDEN : 0) |
        (e.readOnly ? A_RDONLY : 0) |
        (e.system ? A_SYSTEM : 0);
      view.setUint32(o, attrib, true);
      view.setFloat64(o + 4, e.size, true);
      view.setFloat64(o + 12, Math.floor(e.createdMs / 1000), true);
      view.setFloat64(o + 20, Math.floor(e.accessedMs / 1000), true);
      view.setFloat64(o + 28, Math.floor(e.modifiedMs / 1000), true);
      o += 36;
    });
    return p;
  }
}
