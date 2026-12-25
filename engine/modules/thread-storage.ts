// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The store of a thread's VM. Its C library's file calls (`io.open`,
// `loadfile`, `require` of a Lua file, `os.remove`, `io.tmpfile`) go to the
// engine, which holds the store, through the thread's file-call window; the
// thread sleeps until the engine answers. Everything else is refused: a
// thread has no SQLite and none of the page's file operations.

import {
  type CallDirEntry,
  decodeDirEntries,
  decodeError,
  decodeStat,
  FILE_OP,
  FILE_STATE,
  FILE_WINDOW,
  fileWindow,
  putByteString,
  WHENCE,
} from "../../protocol/thread-files.ts";
import { THREAD_SLICE_MS, type ThreadWait } from "../../protocol/thread.ts";
import type {
  ByteString,
  DirEntry,
  Errno,
  FileId,
  FileStat,
  SeekWhence,
  SqliteFiles,
  SqliteOpenFlags,
  Storage,
  StorageError,
} from "../api/storage.ts";
import { EINVAL, EIO as EIO_ERRNO, ENAMETOOLONG, fail } from "../storage/errors.ts";
import { isByteString } from "../storage/winpath.ts";

/** The error every call gives. */
export const EIO: StorageError = fail(EIO_ERRNO, "a thread has no file access");

const refuse = (): StorageError => EIO;
const failed = (): Promise<StorageError> => Promise.resolve(EIO);

const SQLITE: SqliteFiles = {
  open: refuse,
  read: refuse,
  write: refuse,
  truncate: refuse,
  sync: refuse,
  size: refuse,
  lock: refuse,
  unlock: refuse,
  checkReservedLock: refuse,
  close: refuse,
  delete: refuse,
  access: () => false,
  fullPathname: refuse,
  identity: refuse,
};

export function refusingStorage(installFolder = "C:\\MUSHclient\\"): Storage {
  return {
    installFolder,
    open: refuse,
    read: refuse,
    write: refuse,
    seek: refuse,
    tell: refuse,
    unread: refuse,
    truncate: refuse,
    flush: refuse,
    close: refuse,
    stat: refuse,
    readdir: refuse,
    remove: refuse,
    rename: refuse,
    mkdir: refuse,
    rmdir: refuse,
    fullPath: refuse,
    deletedDefaults: refuse,
    restoreDefault: refuse,
    readFile: refuse,
    writeFile: refuse,
    sqlite: SQLITE,
    roomForNewFiles: () => 0,
    prepare: failed,
    refusalForNewFiles: refuse,
    refusalForImport: refuse,
    usage: () => Promise.reject(new Error("a thread's store holds nothing")),
    exportFolder: failed,
    importEntries: failed,
    shutdown: () => Promise.resolve(),
  };
}

export interface ThreadStorageOptions {
  /** The thread's file-call window (`FILE_WINDOW.BYTES`). */
  readonly files: SharedArrayBuffer;
  /** The engine's wake cell, which a waiting `join` sleeps on. */
  readonly wake: SharedArrayBuffer;
  readonly wait: ThreadWait;
  /** Asks the page to tell an idle engine to look at the window. */
  readonly signal: () => void;
  /** Whether the engine has asked this thread to end. */
  readonly stopped: () => boolean;
  readonly installFolder?: ByteString;
}

const W = FILE_WINDOW;
const DATA = W.DATA_BYTES;

/** A thread's store: its file calls answered by the engine, the rest refused. */
export function threadStorage(options: ThreadStorageOptions): Storage {
  const { i32, f64, data } = fileWindow(options.files);
  const wake = new Int32Array(options.wake);
  let length = 0;

  const call = (op: number, sent: number): number => {
    length = 0;
    Atomics.store(i32, W.OP, op);
    Atomics.store(i32, W.LEN, sent);
    if (
      Atomics.compareExchange(i32, W.STATE, FILE_STATE.IDLE, FILE_STATE.REQUEST) !== FILE_STATE.IDLE
    ) {
      return -EIO_ERRNO;
    }
    Atomics.add(wake, 0, 1);
    Atomics.notify(wake, 0);
    if (Atomics.exchange(i32, W.SIGNALLED, 1) === 0) options.signal();
    for (;;) {
      const state = Atomics.load(i32, W.STATE);
      if (state === FILE_STATE.REPLY) break;
      if (state === FILE_STATE.CLOSED) return -EIO_ERRNO;
      if (
        state === FILE_STATE.REQUEST &&
        options.stopped() &&
        Atomics.compareExchange(i32, W.STATE, FILE_STATE.REQUEST, FILE_STATE.IDLE) ===
          FILE_STATE.REQUEST
      ) {
        return -EIO_ERRNO;
      }
      options.wait(i32, W.STATE, state, THREAD_SLICE_MS);
    }
    const result = Atomics.load(i32, W.RESULT);
    length = Atomics.load(i32, W.LEN);
    Atomics.compareExchange(i32, W.STATE, FILE_STATE.REPLY, FILE_STATE.IDLE);
    return result;
  };

  const error = (): StorageError => {
    if (length === 0) return fail(EIO_ERRNO, "the thread's file access has ended");
    const e = decodeError(data, length);
    return { kind: "error", errno: e.errno as Errno, message: e.message, detail: e.detail };
  };
  const put = (at: number, text: string, what: string): number | StorageError => {
    const end = putByteString(data, at, text);
    if (end >= 0) return end;
    return isByteString(text)
      ? fail(ENAMETOOLONG, `${what} does not fit one call`)
      : fail(EINVAL, `${what} holds a character above U+00FF`);
  };
  const number = (op: number, a = 0, b = 0, c = 0): number | StorageError => {
    f64[0] = a;
    f64[1] = b;
    f64[2] = c;
    return call(op, 0) < 0 ? error() : f64[0]!;
  };
  const none = (op: number, a = 0, b = 0): undefined | StorageError => {
    const r = number(op, a, b);
    return typeof r === "number" ? undefined : r;
  };
  const byPath = (op: number, path: ByteString): undefined | StorageError => {
    const end = put(0, path, "the path");
    if (typeof end !== "number") return end;
    return call(op, end) < 0 ? error() : undefined;
  };

  return {
    ...refusingStorage(options.installFolder),
    open(path: ByteString, mode: string): FileId | StorageError {
      const a = put(0, path, "the path");
      if (typeof a !== "number") return a;
      const b = put(a, mode, "the mode");
      if (typeof b !== "number") return b;
      f64[0] = a;
      return call(FILE_OP.open, b) < 0 ? error() : f64[0]!;
    },
    read(file: FileId, into: Uint8Array): number | StorageError {
      let done = 0;
      do {
        const want = Math.min(DATA, into.length - done);
        const got = number(FILE_OP.read, file, want);
        if (typeof got !== "number") return done > 0 ? done : got;
        into.set(data.subarray(0, got), done);
        done += got;
        if (got < want) break;
      } while (done < into.length);
      return done;
    },
    write(file: FileId, bytes: Uint8Array): number | StorageError {
      let done = 0;
      do {
        const n = Math.min(DATA, bytes.length - done);
        data.set(bytes.subarray(done, done + n));
        f64[0] = file;
        f64[1] = n;
        if (call(FILE_OP.write, n) < 0) return done > 0 ? done : error();
        const wrote = f64[0]!;
        done += wrote;
        if (wrote < n) break;
      } while (done < bytes.length);
      return done;
    },
    seek: (file: FileId, offset: number, whence: SeekWhence) =>
      number(FILE_OP.seek, file, offset, WHENCE.indexOf(whence)),
    tell: (file: FileId) => number(FILE_OP.tell, file),
    unread: (file: FileId, count: number) => number(FILE_OP.unread, file, count),
    flush: (file: FileId) => none(FILE_OP.flush, file),
    close: (file: FileId) => none(FILE_OP.close, file),
    stat(path: ByteString): FileStat | StorageError {
      const end = put(0, path, "the path");
      if (typeof end !== "number") return end;
      return call(FILE_OP.stat, end) < 0 ? error() : decodeStat(data, length);
    },
    readdir(pattern: ByteString): DirEntry[] | StorageError {
      const end = put(0, pattern, "the pattern");
      if (typeof end !== "number") return end;
      const out: CallDirEntry[] = [];
      let r = call(FILE_OP.readdir, end);
      for (;;) {
        if (r < 0) return error();
        const more = f64[0] === 1;
        decodeDirEntries(data, length, out);
        if (!more) return out;
        r = call(FILE_OP.more, 0);
      }
    },
    remove: (path: ByteString) => byPath(FILE_OP.remove, path),
    rename(from: ByteString, to: ByteString): undefined | StorageError {
      const a = put(0, from, "the path");
      if (typeof a !== "number") return a;
      const b = put(a, to, "the new path");
      if (typeof b !== "number") return b;
      f64[0] = a;
      return call(FILE_OP.rename, b) < 0 ? error() : undefined;
    },
    mkdir: (path: ByteString) => byPath(FILE_OP.mkdir, path),
    sqlite: {
      ...SQLITE,
      // `io.tmpfile` opens its file this way
      open: (path: ByteString | null, flags: SqliteOpenFlags) =>
        path === null && flags.deleteOnClose ? number(FILE_OP.tmpfile) : EIO,
      close: (file: FileId) => none(FILE_OP.close, file),
    },
  };
}
