// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The browser's private file system backend.
//
// Each numbered file is `s000000`, `s000001`, ... in one folder of the
// origin private file system, opened once with `createSyncAccessHandle()`
// and held open, because the browser allows synchronous access only to
// files already open. A pack file (pack.ts) is `p000001`, `p000002`, ... in
// the same folder. It is never held open. It is read with `getFile()` and
// written through a handle opened for the write alone. Any other name in
// the folder is not one of the store's files and nothing is done on its
// account.
//
// A call the browser refuses is rethrown as a `BackendFailure`: the browser's
// exception name and message, which call, which file, how many handles were
// open and how long it took, so that the store's error can say all of it.
//
// The browser's limit on handles open at once (handle-limit.ts). A refused
// request spoils that file for an unknown while (Safari), so the backend
// never asks for one of the store's files where it has reason to think the
// browser will refuse it, and never asks again in a session for a file the
// browser refused. Where the backend opens, its start ends one of two ways:
// every file of the store is held (normal), or it could not get a handle on
// every one of them now, and the session only reads (`HandleShortage`); or,
// rarely, it throws (another holder, a folder that cannot be listed). Where
// every file was held but the store could not finish opening, the backend
// lets go of them all and gives the reader of a session that only reads
// (`readerAfterFailure`). At start:
//
//   1. The numbered files are listed without opening any; the record beside
//      the folder is read (`getFile()`, no place); probe files left beside
//      the folder are removed. Files the record names as
//      left empty by a refused creation, and that read as empty without a
//      handle, are neither opened nor counted.
//   2. With no record (no refusal with Safari's signature ever met here),
//      one probe file is asked for (where another holder has every place,
//      no file of the store's is spoiled and nothing more is asked for),
//      then the files are opened in groups of `GROUP` at once. At the first
//      refusal with that signature nothing more is asked for, the count
//      held is recorded as the figure (where it is at least `MIN_LIMIT`),
//      and the session only reads. At most one group of the store's files
//      is refused, once.
//   3. With a record, every request for the store's files is tested first:
//      as many probe files beside the folder are asked for at once as the
//      next group has files, and only where every probe opens (they are let
//      go of at once) are the store's files asked for. Groups never take
//      the count held past a known figure; past it, one file at a time,
//      each after a probe of its own. A probe refused with the signature
//      while files of the store remain: the session only reads, and not one
//      of the store's files was refused. A probe that fails another way
//      (a quota, a security or lock error) shows nothing about places: the
//      session only reads, nothing is learned and the record is not
//      written. Files the record names as refused are asked for last, one
//      at a time. (A first meeting's probe that fails another way is let
//      be: the start goes on as it would without it.)
//   4. Every file held: normal. Where a figure is known and the store with
//      its spare files comes near it, the figure is tested: probe files are
//      asked for one at a time until the count held is the figure plus one,
//      or one is refused; reaching the figure plus one shows the figure was
//      too low, and probes are asked for until one is refused (at most
//      `RAISE_CAP` above the figure), and the higher count is recorded. A
//      refusal at or below the figure changes nothing: someone may hold
//      places now. Every probe is let go of and removed (a refused one
//      cannot be removed for a while; the next start sweeps it).
//
// A file of the store's that fails at start for another reason (an error of
// the browser's own, a call that took too long) teaches nothing and the
// record is not written, but the files can still be read: the session only
// reads, as for a refusal. A file another holder keeps for the whole wait
// is the store in use elsewhere (`StoreInUseError`). Every wait counts only
// time the machine was awake (`afterAwake`).
//
// A session that only reads goes through a folder that throws on every
// write (a new file, a write, a resize, a flush, a removal). Its reader
// opens files a batch at a time, never more at once than the start held,
// reads them and closes them; a batch refused with fewer than `MIN_LIMIT`
// opened stops it asking. A file refused in this session or named as
// refused in the record is not asked for: it is read last through `getFile()`, which needs no
// place, and the caller checks and names it.
//
// In a normal session a new file the browser refuses is never asked for
// again nor removed in that session, and no new file is asked for until the
// store lets go of one of its own: each refused request leaves another empty
// file that cannot be removed for a while. The record names it; a later
// start removes it once it can be held and read as holding nothing.
//
// Nothing is removed on a guess. `delete` removes only a file it holds and
// has just read through that handle as holding nothing; a removal the
// browser refuses lets go of the file and keeps it (`RemovalRefused`), and
// the next start reads it as a free one.
//
// One tab at a time: before opening any file the backend takes a Web Lock
// for the store. A second tab waits `lockWaitMs` (a reload races the old
// page's worker for a second or two) and is then refused with
// `StoreInUseError`; it never falls back to memory.
//
// The browser's objects are reached through `OpfsEnvironment`, so that the
// backend's logic runs in Node against a fake (fake-opfs.ts). Only
// `browserEnvironment()` touches the real browser; no Node test reaches it
// (its lines are marked "not reached in Node").

import type { Backend, BackendFile, BackendRead, BackendReader } from "../api/storage.ts";
import {
  type BackendContext,
  BackendFailure,
  HandleShortage,
  PlacesWithheld,
  ReadOnlySession,
  RemovalRefused,
  SlotTaken,
  thrownDetail,
  thrownName,
} from "./errors.ts";
import {
  afterHolding,
  afterRefusal,
  budgetFor,
  decodeRecords,
  encodeRecord,
  limitFileName,
  type LimitRecord,
  MIN_LIMIT,
  type ReadRecord,
  type RecordBook,
  recordFor,
  refusedForPlaces,
} from "./handle-limit.ts";
import { HEADER, holdsNothing } from "./header.ts";

/** The part of `FileSystemSyncAccessHandle` the backend uses. */
export interface SyncHandleLike {
  read(buffer: Uint8Array, options: { at: number }): number;
  write(buffer: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}

/** The part of `File` (a `Blob`) the backend uses. */
export interface BlobLike {
  readonly size: number;
  slice(start: number, end: number): BlobLike;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The part of `FileSystemFileHandle` the backend uses. */
export interface FileHandleLike {
  createSyncAccessHandle(): Promise<SyncHandleLike>;
  /**
   * `getFile()`: the file's contents, read asynchronously without a
   * synchronous handle, so without one of the places the browser limits.
   * Absent: read through a synchronous handle opened for the read alone.
   */
  getFile?(): Promise<BlobLike>;
}

/** The part of `FileSystemDirectoryHandle` the backend uses. */
export interface DirectoryLike {
  getFileHandle(name: string, options: { create: boolean }): Promise<FileHandleLike>;
  getDirectoryHandle(name: string, options: { create: boolean }): Promise<DirectoryLike>;
  removeEntry(name: string): Promise<void>;
  keys(): AsyncIterable<string>;
}

/** The part of `LockManager` the backend uses. */
export interface LocksLike {
  request(
    name: string,
    options: { mode: "exclusive"; signal: AbortSignal },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<void>;
}

/** What the backend needs from the browser. */
export interface OpfsEnvironment {
  /** `navigator.storage.getDirectory()`. */
  root(): Promise<DirectoryLike>;
  /** `navigator.locks`, or null where Web Locks are missing. */
  readonly locks: LocksLike | null;
  /** `navigator.storage.estimate()`. */
  estimate(): Promise<{ usage: number; quota: number } | null>;
  /**
   * `navigator.storage.persisted()`: whether the browser will keep the site's
   * data. Asking for it (`persist()`) exists only in a page, not in a worker,
   * so the page asks; the worker can only read the answer.
   */
  persisted(): Promise<boolean | null>;
  /**
   * The browser's description of itself (`navigator.userAgent`): a limit
   * learned on handles open at once is remembered for this exact browser,
   * and learned again after an update. Absent: "".
   */
  readonly browser?: string;
}

/** The store is open in another tab of this site. */
export class StoreInUseError extends Error {
  constructor(waitedMs: number) {
    super(
      `WebMUSH is already open in another tab or window of this site; ` +
        `close it, or use that one (waited ${waitedMs} ms for it to let go)`,
    );
    this.name = "StoreInUseError";
  }
}

export interface OpfsOptions {
  /** The folder in the private file system. */
  readonly folder?: string;
  /** How long a second tab waits for the lock before it is refused. */
  readonly lockWaitMs?: number;
  /** How long any one browser call may take (time the machine was awake). */
  readonly timeoutMs?: number;
  /** The clock and timer of every wait: the system's when absent. */
  readonly clock?: WaitClock;
  /** How many files are asked for at once at start: default `GROUP`. */
  readonly group?: number;
  /** Told each step of the start and how long it took (ms): for the storage measurement. */
  readonly onMark?: (step: string, ms: number) => void;
}

export const OPFS_FOLDER = "webmush-store";

/**
 * Files asked for at once at start, and read at once where no figure is
 * known: one group's worth is the most a first meeting with the browser's
 * limit can spoil.
 */
export const GROUP = 64;

/**
 * How long the backend waits after letting go of handles before it asks for
 * new ones where nothing tested the places first (the reader's batches, the
 * record after a refusal): Safari was seen to free places at once, but a
 * place freed a moment late would turn the next request into a refusal,
 * which spoils a file.
 */
export const SETTLE_MS = 50;

/**
 * The spare files the store keeps ready beyond its own (its default pool):
 * the figure is tested at start only where the store's files, these and a
 * group more come to the budget's ceiling.
 */
export const SPARE_POOL = 64;

/** The most probe files held above the figure while testing it: the test's cost is bounded. */
export const RAISE_CAP = 256;

/** The backend's own name for file `n`. */
export function slotName(n: number): string {
  return "s" + String(n).padStart(6, "0");
}

/** The backend's own name for pack file `generation`. */
export function packName(generation: number): string {
  return "p" + String(generation).padStart(6, "0");
}

/**
 * The clock and the timer every wait of the backend runs on. A test gives
 * its own, to stand in for a machine that sleeps without waiting for one.
 */
export interface WaitClock {
  /** The wall-clock time in ms (it goes on while the machine sleeps). */
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const SYSTEM_CLOCK: WaitClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * A step of a wait that ends this much later than it was due is taken for a
 * machine that slept (a laptop's lid closed, a Mac asleep after a while
 * unattended): a wall-clock timer fires at once on waking, which would end
 * every wait the sleep outlasted. Such a step counts only its own length. A
 * busy machine's lateness, well under this, counts in full.
 */
export const LATE_MS = 1000;

/**
 * Calls `fire` once `ms` of the machine's awake time have passed: the wait
 * ticks in short steps and a step that arrives far later than it was due
 * counts as its own length only (`LATE_MS`). Returns the cancel.
 */
export function afterAwake(clock: WaitClock, ms: number, fire: () => void): () => void {
  const step = Math.min(250, Math.max(1, Math.ceil(ms / 8)));
  let counted = 0;
  let last = clock.now();
  let done = false;
  let handle: unknown;
  const tick = () => {
    if (done) return;
    const t = clock.now();
    const took = Math.max(0, t - last);
    last = t;
    counted += took <= step + LATE_MS ? took : step;
    if (counted >= ms) {
      done = true;
      fire();
      return;
    }
    handle = clock.setTimer(tick, Math.min(step, ms - counted));
  };
  handle = clock.setTimer(tick, Math.min(step, ms));
  return () => {
    done = true;
    clock.clearTimer(handle);
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string, clock: WaitClock): Promise<T> {
  let cancel = () => {};
  const late = new Promise<never>((_, reject) => {
    cancel = afterAwake(clock, ms, () => {
      const e = new Error(`${what} did not answer within ${ms} ms`);
      e.name = "TimeoutError";
      reject(e);
    });
  });
  return Promise.race([p, late]).finally(() => cancel());
}

function delayOn(clock: WaitClock, ms: number): Promise<void> {
  return new Promise((resolve) => {
    clock.setTimer(resolve, ms);
  });
}

/**
 * One open file. Each call the browser refuses is rethrown as a
 * `BackendFailure` that keeps the browser's exception (and its name, which
 * the store reads to tell a full store from a broken one) with what was asked.
 */
class OpfsFile implements BackendFile {
  readonly handle: SyncHandleLike;
  private readonly name: string;
  private readonly openHandles: () => number;
  constructor(handle: SyncHandleLike, name: string, openHandles: () => number) {
    this.handle = handle;
    this.name = name;
    this.openHandles = openHandles;
  }
  private failed(err: unknown, op: string, extra: Partial<BackendContext> = {}): BackendFailure {
    let size: number | undefined;
    try {
      size = this.handle.getSize();
    } catch {
      size = undefined;
    }
    return new BackendFailure(err, {
      op,
      file: this.name,
      openHandles: this.openHandles(),
      ...extra,
      ...(size === undefined ? {} : { size }),
    });
  }
  read(into: Uint8Array, at: number): number {
    try {
      return this.handle.read(into, { at });
    } catch (err) {
      throw this.failed(err, "read", { at, bytes: into.length });
    }
  }
  write(data: Uint8Array, at: number): number {
    // Past the end the browser fills the gap with zeros (File System spec).
    let n: number;
    try {
      n = this.handle.write(data, { at });
    } catch (err) {
      throw this.failed(err, "write", { at, bytes: data.length });
    }
    if (n !== data.length) {
      const short = new Error(`short write: ${n} of ${data.length} bytes`);
      short.name = "ShortWriteError";
      throw this.failed(short, "write", { at, bytes: data.length });
    }
    return n;
  }
  truncate(size: number): void {
    try {
      this.handle.truncate(size);
    } catch (err) {
      throw this.failed(err, "truncate", { bytes: size });
    }
  }
  size(): number {
    try {
      return this.handle.getSize();
    } catch (err) {
      throw new BackendFailure(err, {
        op: "getSize",
        file: this.name,
        openHandles: this.openHandles(),
      });
    }
  }
  flush(): void {
    try {
      this.handle.flush();
    } catch (err) {
      throw this.failed(err, "flush");
    }
  }
}

/** Takes the one-tab lock, or throws StoreInUseError after `waitMs` awake. Returns the release. */
async function takeLock(
  locks: LocksLike,
  name: string,
  waitMs: number,
  clock: WaitClock,
): Promise<() => void> {
  return await new Promise<() => void>((resolve, reject) => {
    const ac = new AbortController();
    const cancel = afterAwake(clock, waitMs, () => ac.abort());
    locks
      .request(name, { mode: "exclusive", signal: ac.signal }, () => {
        cancel();
        return new Promise<void>((release) => resolve(() => release()));
      })
      .catch((err: unknown) => {
        cancel();
        const errName =
          typeof err === "object" && err !== null ? (err as { name?: unknown }).name : null;
        reject(errName === "AbortError" ? new StoreInUseError(waitMs) : err);
      });
  });
}

/**
 * A folder through which nothing can be written: a new file or folder, a
 * write, a resize, a flush and a removal each throw `ReadOnlySession`. Every
 * call of a session that only reads goes through it, so that a write cannot
 * reach the browser's storage by any path the code takes.
 */
export function readOnlyFolder(dir: DirectoryLike): DirectoryLike {
  const wrapHandle = (h: SyncHandleLike, name: string): SyncHandleLike => ({
    read: (b, o) => h.read(b, o),
    getSize: () => h.getSize(),
    close: () => h.close(),
    write: () => {
      throw new ReadOnlySession("write", name);
    },
    truncate: () => {
      throw new ReadOnlySession("truncate", name);
    },
    flush: () => {
      throw new ReadOnlySession("flush", name);
    },
  });
  return {
    getFileHandle: async (name, o) => {
      if (o.create) throw new ReadOnlySession("getFileHandle with create", name);
      const fh = await dir.getFileHandle(name, { create: false });
      const getFile = fh.getFile?.bind(fh);
      return {
        createSyncAccessHandle: async () => wrapHandle(await fh.createSyncAccessHandle(), name),
        ...(getFile === undefined ? {} : { getFile }),
      };
    },
    getDirectoryHandle: async (name, o) => {
      if (o.create) throw new ReadOnlySession("getDirectoryHandle with create", name);
      return readOnlyFolder(await dir.getDirectoryHandle(name, { create: false }));
    },
    removeEntry: (name) => Promise.reject(new ReadOnlySession("removeEntry", name)),
    keys: () => dir.keys(),
  };
}

/** Why a file the browser refused to open could not be read without a handle either. */
const NOT_ASKED =
  "the browser refused to open it in this session, and it could not be read " + "another way";

/** The time now in ms, as finely as the platform gives it. */
function nowMs(): number {
  return typeof performance === "object" ? performance.now() : Date.now();
}

/** The browser backend, with the way to a session that only reads after a start failed. */
export interface OpfsBackend extends Backend {
  /**
   * Where every file was held at start but the store could not finish
   * opening (a repair it could not write, a new spare file it could not
   * make): lets go of every handle, makes every later write through the
   * folder throw, and gives the reader of a session that only reads. Null
   * where the start did not hold every file.
   */
  readerAfterFailure(): BackendReader | null;
}

/** Opens the backend: takes the lock, then the folder. Throws StoreInUseError for a second tab. */
export async function openOpfsBackend(
  env: OpfsEnvironment,
  options: OpfsOptions = {},
): Promise<OpfsBackend> {
  const folder = options.folder ?? OPFS_FOLDER;
  const lockWaitMs = options.lockWaitMs ?? 5000;
  const timeoutMs = options.timeoutMs ?? 20000;
  const group = Math.max(1, options.group ?? GROUP);
  // Every wait counts only time the machine was awake (`afterAwake`).
  const clock = options.clock ?? SYSTEM_CLOCK;
  const timed = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
    withTimeout(p, ms, what, clock);
  const delay = (ms: number): Promise<void> => delayOn(clock, ms);
  let lastMark = nowMs();
  const mark = (step: string) => {
    const t = nowMs();
    options.onMark?.(step, Math.round((t - lastMark) * 10) / 10);
    lastMark = t;
  };
  const release =
    env.locks === null
      ? () => {}
      : await takeLock(env.locks, `webmush-store:${folder}`, lockWaitMs, clock);
  mark("lock");
  /** The site's root folder: the record and the probe files are kept here, beside the store's folder. */
  let root: DirectoryLike;
  /** The folder as the browser gives it: written through only in a normal session. */
  let raw: DirectoryLike;
  try {
    root = await timed(env.root(), timeoutMs, "the private file system");
    raw = await timed(
      root.getDirectoryHandle(folder, { create: true }),
      timeoutMs,
      `folder ${folder}`,
    );
  } catch (err) {
    release();
    throw err;
  }
  mark("folder");
  const limitName = limitFileName(folder);
  /** The folder every call goes through; replaced by `readOnlyFolder(raw)` for a session that only reads. */
  let dir = raw;
  const open = new Map<number, SyncHandleLike>();
  const openCount = () => open.size;
  /** The most handles held at once in this session (the store's files and probes). */
  let high = 0;
  const held = (more = 0) => {
    if (open.size + more > high) high = open.size + more;
  };
  const browser = env.browser ?? "";
  /** The record as read at start, and as changed since. */
  let record: ReadRecord | null = null;
  /** Every browser's record in the record's file, as read or last written. */
  let book: RecordBook = new Map();
  /** A record not yet written (no place known to write it until a handle is let go of). */
  let pending: LimitRecord | null = null;
  /** Names the browser refused a handle in this session: never asked for again. */
  const refused = new Set<string>();
  /** Empty files a refused creation left, not opened in this session (`SlotTaken`). */
  let leftovers = new Set<string>();
  /** New files may be asked for: false after a refusal, until a handle of the store's is let go of. */
  let armed = true;
  /** The store's files as the start held every one of them, or null. */
  let heldAtStart: Array<[number, string]> | null = null;

  /**
   * The figure the store's budget is reckoned from, or null while none is
   * known: the record's (never lowered by a smaller count), or the most
   * handles held at once in this session where that is more.
   */
  const figure = (): number | null =>
    record === null || record.figure === null ? null : Math.max(record.figure, high);

  const asRead = (r: LimitRecord): ReadRecord => ({ ...r, own: true });

  /** One asynchronous browser call, with a time limit; a failure keeps what was asked. */
  const ask = async <T>(op: string, file: string, call: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    try {
      return await timed(call(), timeoutMs, `${op} of ${file}`);
    } catch (err) {
      if (
        err instanceof StoreInUseError ||
        err instanceof BackendFailure ||
        err instanceof ReadOnlySession
      )
        throw err;
      throw new BackendFailure(err, { op, file, openHandles: open.size, ms: Date.now() - t0 });
    }
  };

  /**
   * Opens a handle at start. A reload can race the previous page's worker
   * letting go of its handles: a handle another holder has is tried again
   * until `lockWaitMs` of the machine's awake time have passed in the pauses
   * between tries (a pause that ends far later than due was a sleep, and
   * counts as its own length), then the store is in use elsewhere.
   */
  const openAtStart = async (fh: FileHandleLike, name: string): Promise<SyncHandleLike> => {
    const t0 = clock.now();
    let waited = 0;
    for (let wait = 20; ; wait = Math.min(wait * 2, 500)) {
      try {
        return await timed(fh.createSyncAccessHandle(), timeoutMs, `opening ${name}`);
      } catch (err) {
        if (thrownName(err) !== "NoModificationAllowedError") {
          throw new BackendFailure(err, {
            op: "createSyncAccessHandle",
            file: name,
            openHandles: open.size,
            ms: clock.now() - t0,
          });
        }
        if (waited > lockWaitMs) throw new StoreInUseError(lockWaitMs);
        const before = clock.now();
        await delay(wait);
        const took = Math.max(0, clock.now() - before);
        waited += took <= wait + LATE_MS ? took : wait;
      }
    }
  };

  /**
   * Opens a handle once the store is open, in one try. The one-tab lock is
   * held, so a handle held elsewhere is never another tab's: the failure is
   * reported as the browser gave it.
   */
  const openNow = async (fh: FileHandleLike, name: string): Promise<SyncHandleLike> => {
    const t0 = Date.now();
    try {
      return await timed(fh.createSyncAccessHandle(), timeoutMs, `opening ${name}`);
    } catch (err) {
      throw new BackendFailure(err, {
        op: "createSyncAccessHandle",
        file: name,
        openHandles: open.size,
        ms: Date.now() - t0,
      });
    }
  };

  const closeQuietly = (h: SyncHandleLike) => {
    try {
      h.close();
    } catch {
      // already closed
    }
  };

  const closeAll = () => {
    for (const h of open.values()) closeQuietly(h);
    open.clear();
  };

  /** The numbered files of the folder, by number; any other name is not the store's. */
  const listed = async (): Promise<Array<[number, string]>> => {
    const names: Array<[number, string]> = [];
    for await (const name of dir.keys()) {
      const m = /^s(\d{6,})$/.exec(name);
      if (m) names.push([Number(m[1]), name]);
    }
    return names.sort((a, b) => a[0] - b[0]);
  };

  /**
   * A file's bytes without a handle (`getFile()`, no place), up to 64 KB;
   * null where it is absent or cannot be read that way.
   */
  const peek = async (where: DirectoryLike, name: string): Promise<Uint8Array | null> => {
    try {
      const fh = await timed(where.getFileHandle(name, { create: false }), timeoutMs, name);
      if (fh.getFile === undefined) return null;
      const blob = await timed(fh.getFile(), timeoutMs, name);
      return new Uint8Array(await blob.slice(0, Math.min(blob.size, 65536)).arrayBuffer());
    } catch {
      return null;
    }
  };

  /** The record beside the store's folder. */
  const readRecord = async (): Promise<void> => {
    try {
      const own = await peek(root, limitName);
      if (own !== null) {
        book = decodeRecords(own);
        record = recordFor(book, browser);
      }
    } catch {
      // nothing remembered
    }
  };

  /**
   * Writes the record beside the store's folder (never inside it). Asks for
   * a handle only where a place is known to be free: none of the store's is
   * held, or one was let go of since the last refusal and the count held is
   * below the figure. Otherwise it waits for that moment.
   */
  const writeRecord = async (r: LimitRecord): Promise<void> => {
    pending = r;
    record = asRead(r);
    if (refused.has(limitName)) return;
    const f = figure();
    if (open.size > 0 && (!armed || (f !== null && open.size + 1 > f))) return;
    const data = encodeRecord(book, browser, r);
    let fh: FileHandleLike;
    try {
      fh = await timed(root.getFileHandle(limitName, { create: true }), timeoutMs, limitName);
    } catch {
      return;
    }
    let h: SyncHandleLike;
    try {
      h = await timed(fh.createSyncAccessHandle(), timeoutMs, limitName);
    } catch (err) {
      if (refusedForPlaces(err)) refused.add(limitName);
      return;
    }
    try {
      // Written whole over the old record in one write, padded with spaces
      // (which JSON allows after the value) to the old record's length, and
      // only then cut to the new length: a page killed between the two
      // leaves the new record readable, and one killed before the write the
      // old one. Writing the shorter record and cutting after would leave
      // the old record's tail behind the new, and neither would read.
      // Where the old length cannot be read, the new record is written and
      // always cut to its length, so that no old tail is left behind it.
      let was: number | null;
      try {
        was = h.getSize();
      } catch {
        was = null;
      }
      const whole = new Uint8Array(Math.max(was ?? 0, data.length)).fill(0x20);
      whole.set(data, 0);
      h.write(whole, { at: 0 });
      if (was === null || whole.length !== data.length) h.truncate(data.length);
      h.flush();
      book = decodeRecords(data);
      if (pending === r) pending = null;
    } catch {
      // written at the next handle let go of, or at shut-down
    } finally {
      h.close();
    }
  };

  /** Writes a record that is waiting, now that a place may be free. */
  const writePending = async (): Promise<void> => {
    if (pending !== null) await writeRecord(pending);
  };

  /**
   * The browser refused `names` for want of places with `count` handles
   * held (0 where the count shows no figure): the record after it.
   */
  const noteRefusal = (
    count: number,
    names: readonly string[],
    emptied: readonly string[] = [],
  ): LimitRecord => {
    for (const n of [...names, ...emptied]) refused.add(n);
    return afterRefusal(record, count, names, emptied);
  };

  const probePrefix = `${folder}.probe-`;
  const probeTag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`;
  let probeSerial = 0;
  /** Probe files made in this session and let go of (they can be asked for again). */
  const probesMade: string[] = [];
  /** Every probe file this session made, refused ones too: removed at the end of the start. */
  const probesAll: string[] = [];

  /**
   * Asks for `k` probe files beside the folder at once, never the store's:
   * whether the browser has `k` places free now, at the cost of no file of
   * the store's. The handles it got are given back to be let go of.
   */
  const askProbes = async (
    k: number,
  ): Promise<{ got: SyncHandleLike[]; refused: boolean; failure: unknown }> => {
    while (probesMade.length < k) {
      const name = `${probePrefix}${probeTag}-${probeSerial++}`;
      probesMade.push(name);
      probesAll.push(name);
    }
    const names = probesMade.slice(0, k);
    const settled = await Promise.allSettled(
      names.map(async (name) => {
        const fh = await timed(root.getFileHandle(name, { create: true }), timeoutMs, name);
        return await timed(fh.createSyncAccessHandle(), timeoutMs, name);
      }),
    );
    const got: SyncHandleLike[] = [];
    let wasRefused = false;
    let failure: unknown = null;
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") {
        got.push(r.value);
        return;
      }
      // a refused probe is spoiled: never asked for again, swept at a later start
      probesMade.splice(probesMade.indexOf(names[i]!), 1);
      if (refusedForPlaces(r.reason)) wasRefused = true;
      else {
        failure ??= new BackendFailure(r.reason, {
          op: "probe",
          file: names[i]!,
          openHandles: open.size,
        });
      }
    });
    held(got.length);
    return { got, refused: wasRefused, failure };
  };

  /** Removes this session's probe files (a refused one stays: a later start sweeps it). */
  const removeProbes = async (): Promise<void> => {
    for (const name of probesAll.splice(0)) {
      try {
        await timed(root.removeEntry(name), timeoutMs, name);
      } catch {
        // swept at a later start
      }
    }
    probesMade.length = 0;
  };

  /** Probe files left behind that could not be removed (outside the store's folder). */
  const sweepProbes = async (): Promise<void> => {
    try {
      const names: string[] = [];
      for await (const name of root.keys()) if (name.startsWith(probePrefix)) names.push(name);
      for (const name of names) {
        try {
          await timed(root.removeEntry(name), timeoutMs, name);
        } catch {
          // still refused: tried again at a later start
        }
      }
    } catch {
      // nothing to sweep
    }
  };

  /**
   * Tests a known figure once every file of the store is held (see the
   * file's head), where the store and its spare files come near it: new
   * probe files one at a time, each held, until one is refused or the count
   * held reaches the cap. Every probe that opens raises the count held.
   */
  const testFigure = async (n: number): Promise<void> => {
    const f = record?.figure ?? null;
    if (f === null || n + SPARE_POOL + group <= budgetFor(f).ceiling) return;
    const got: SyncHandleLike[] = [];
    try {
      while (open.size + got.length <= f || open.size + got.length < f + RAISE_CAP) {
        const name = `${probePrefix}${probeTag}-${probeSerial++}`;
        probesAll.push(name);
        try {
          const fh = await timed(root.getFileHandle(name, { create: true }), timeoutMs, name);
          got.push(await timed(fh.createSyncAccessHandle(), timeoutMs, name));
          held(got.length);
        } catch {
          // refused (or failed): the count held before it is what the browser allowed
          break;
        }
      }
    } finally {
      for (const h of got) closeQuietly(h);
    }
  };

  /** Opens file `name` for a read by the reader: a fresh file handle each time. */
  const openForRead = async (name: string): Promise<SyncHandleLike> => {
    const fh = await ask("getFileHandle", name, () => dir.getFileHandle(name, { create: false }));
    return await openNow(fh, name);
  };

  /** Reads file `name` without a synchronous handle, so without a place. */
  const readWithout = async (name: string, part: "header" | "whole"): Promise<BackendRead> => {
    try {
      const fh = await ask("getFileHandle", name, () => dir.getFileHandle(name, { create: false }));
      if (fh.getFile === undefined) {
        return { refused: NOT_ASKED, detail: "getFile is missing" };
      }
      const blob = await ask("getFile", name, () => fh.getFile!());
      const size = blob.size;
      const piece = part === "whole" ? blob : blob.slice(0, Math.min(size, HEADER));
      const data = new Uint8Array(await ask("arrayBuffer", name, () => piece.arrayBuffer()));
      return { data, size, unsure: true };
    } catch (err) {
      return { refused: "the browser could not read it", detail: thrownDetail(err) };
    }
  };

  /**
   * The reader of a session that only reads. Files never refused are read
   * first, a batch at a time (all of a batch asked for at once, read, then
   * closed before the next), never more at once than the start held when
   * the browser refused (`opened`), and none at all where that was below
   * `MIN_LIMIT`. A batch the browser refuses with the signature makes later
   * batches no larger than what it allowed, and where it allowed fewer than
   * `MIN_LIMIT`, nothing more is asked for. Files refused in this session or
   * named as refused in the record (a refusal may linger, and asking again
   * may prolong it) are never asked for: they are read last through `getFile()`, as is every
   * file not read through a handle.
   *
   * After a start that met no refusal for want of places but failed another
   * way (`trusted`), the count held says nothing about places: every file
   * is read through a handle, at least `MIN_LIMIT` at a time (as many as
   * the start held, up to a group), and only a file whose handle cannot be
   * had is read through `getFile()` and named.
   */
  const reader: BackendReader & { files: number[]; opened: number; trusted: boolean } = {
    files: [],
    opened: 0,
    trusted: false,
    async read(ns, part) {
      const out = new Map<number, BackendRead>();
      let size = reader.trusted
        ? Math.min(group, Math.max(reader.opened, MIN_LIMIT))
        : reader.opened < MIN_LIMIT
          ? 0
          : Math.min(group, reader.opened);
      const readOne = (h: SyncHandleLike): BackendRead => {
        const length = h.getSize();
        const data = new Uint8Array(part === "whole" ? length : Math.min(length, HEADER));
        if (data.length > 0) h.read(data, { at: 0 });
        return { data, size: length };
      };
      const readHeld = (n: number, h: SyncHandleLike) => {
        try {
          out.set(n, readOne(h));
        } catch (err) {
          out.set(n, { refused: "the browser could not read it", detail: thrownDetail(err) });
        }
      };
      const earlier = new Set(record?.refused ?? []);
      const first = ns.filter((n) => !refused.has(slotName(n)) && !earlier.has(slotName(n)));
      const last: number[] = ns.filter((n) => refused.has(slotName(n)) || earlier.has(slotName(n)));
      if (size === 0) last.push(...first.splice(0));
      for (let i = 0; i < first.length; ) {
        if (i > 0) await delay(SETTLE_MS);
        const batch = first.slice(i, i + size);
        i += batch.length;
        const settled = await Promise.allSettled(batch.map((n) => openForRead(slotName(n))));
        const got: Array<[number, SyncHandleLike]> = [];
        const placesRefused: string[] = [];
        settled.forEach((r, k) => {
          const n = batch[k]!;
          if (r.status === "fulfilled") {
            got.push([n, r.value]);
            return;
          }
          // never asked for again: read without a handle at the end
          refused.add(slotName(n));
          last.push(n);
          if (refusedForPlaces(r.reason)) placesRefused.push(slotName(n));
        });
        try {
          for (const [n, h] of got) readHeld(n, h);
        } finally {
          for (const [, h] of got) closeQuietly(h);
        }
        if (placesRefused.length > 0) {
          await writeRecord(noteRefusal(0, placesRefused));
          if (got.length < MIN_LIMIT) {
            last.push(...first.slice(i));
            break;
          }
          size = Math.min(size, got.length);
        }
      }
      for (const n of last) out.set(n, await readWithout(slotName(n), part));
      return out;
    },
    async readPack(generation) {
      try {
        return await packWithout(generation);
      } catch {
        return null;
      }
    },
    close() {
      closeAll();
      release();
      return Promise.resolve();
    },
  };

  /** From here on the session only reads: nothing is held, every write throws. */
  const shortage = (opened: number, names: Array<[number, string]>, trusted = false): never => {
    closeAll();
    dir = readOnlyFolder(raw);
    reader.files = names.map(([n]) => n);
    reader.opened = opened;
    reader.trusted = trusted;
    throw new HandleShortage(opened, names.length, reader);
  };

  /**
   * A handle on one file of the folder for a single read or write, let go
   * of straight after. It is asked for only where a place is known to be
   * free. That is where the name was not refused in this session, the count
   * held is below the figure, and, where the site has met the limit, a
   * probe file opened first. Otherwise it throws `PlacesWithheld`, and no
   * file is spoiled.
   */
  const briefHandle = async (name: string, create: boolean): Promise<SyncHandleLike> => {
    const f = figure();
    if (refused.has(name) || (f !== null && open.size + 1 > f)) throw new PlacesWithheld(name);
    if (record !== null) {
      const p = await askProbes(1);
      for (const h of p.got) closeQuietly(h);
      await removeProbes();
      if (p.got.length !== 1) throw new PlacesWithheld(name);
    }
    const fh = await ask("getFileHandle", name, () => dir.getFileHandle(name, { create }));
    try {
      const h = await openNow(fh, name);
      held(1);
      return h;
    } catch (err) {
      if (refusedForPlaces(err)) refused.add(name);
      throw err;
    }
  };

  /** Whether a browser call failed because the file is not there. */
  const notFound = (err: unknown): boolean => thrownName(err) === "NotFoundError";

  /** Pack file `generation` whole, read without a handle, or null where it is absent or `getFile()` is. */
  const packWithout = async (generation: number): Promise<Uint8Array | null> => {
    const name = packName(generation);
    let fh: FileHandleLike;
    try {
      fh = await ask("getFileHandle", name, () => dir.getFileHandle(name, { create: false }));
    } catch (err) {
      if (notFound(err)) return null;
      throw err;
    }
    if (fh.getFile === undefined) return null;
    const blob = await ask("getFile", name, () => fh.getFile!());
    return new Uint8Array(await ask("arrayBuffer", name, () => blob.arrayBuffer()));
  };

  /** A leftover empty file removed by the ordinary rule: held, read as holding nothing, removed. */
  const removeLeftover = async (name: string): Promise<boolean> => {
    let h: SyncHandleLike;
    try {
      h = await openForRead(name);
    } catch (err) {
      if (refusedForPlaces(err)) refused.add(name);
      return false;
    }
    let empty: boolean;
    try {
      empty = h.getSize() === 0;
    } catch {
      empty = false;
    } finally {
      closeQuietly(h);
    }
    if (!empty) return false;
    try {
      await ask("removeEntry", name, () => dir.removeEntry(name));
      return true;
    } catch {
      return false;
    }
  };

  return {
    name: "opfs",
    persistent: true,
    handleLimit: figure,
    readerAfterFailure(): BackendReader | null {
      if (heldAtStart === null) return null;
      const opened = open.size;
      closeAll();
      dir = readOnlyFolder(raw);
      reader.files = heldAtStart.map(([n]) => n);
      reader.opened = opened;
      reader.trusted = true;
      heldAtStart = null;
      return reader;
    },
    async openAll(): Promise<Map<number, BackendFile>> {
      const all = await listed();
      mark("list");
      await readRecord();
      await sweepProbes();
      mark("figure");
      // Empty files a refused creation left: not opened (each request may
      // be refused again) and not counted while they read as empty.
      const own = record as ReadRecord | null;
      for (const name of own?.own === true ? own.empties : []) {
        if (!all.some(([, x]) => x === name)) continue;
        const bytes = await peek(raw, name);
        if (bytes !== null && bytes.length === 0) leftovers.add(name);
      }
      const names = all.filter(([, name]) => !leftovers.has(name));
      const n = names.length;
      // Every request for the store's files is tested by probes first once
      // the site has met the limit (a record exists); groups never take the
      // count held past a known figure.
      const tested = own !== null;
      const f = own?.figure ?? null;
      // Files the record names as refused last, one at a time: a refusal
      // of one of them may be the recorded one lingering.
      const before = new Set(own?.refused ?? []);
      const order = [
        ...names.filter(([, name]) => !before.has(name)),
        ...names.filter(([, name]) => before.has(name)),
      ];
      const refusedNow: string[] = [];
      let failure: unknown = null;
      /** The count held when a probe was refused, or null. */
      let probeRefusedAt: number | null = null;
      /** The count held when a probe failed without the signature, or null. */
      let probeFailedAt: number | null = null;
      // A first meeting asks for one probe before any file of the store's:
      // where another holder has every place, not even the record could be
      // written afterwards, and the next start would spoil the same group.
      if (!tested && order.length > 0) {
        const p = await askProbes(1);
        for (const h of p.got) closeQuietly(h);
        if (p.refused) probeRefusedAt = 0;
      }
      for (let i = 0; i < order.length && probeRefusedAt === null && probeFailedAt === null; ) {
        const run = order.slice(i).findIndex(([, name]) => before.has(name));
        let k = run === 0 ? 1 : Math.min(group, run < 0 ? order.length - i : run);
        if (f !== null) k = open.size < f ? Math.min(k, f - open.size) : 1;
        if (tested) {
          const p = await askProbes(k);
          for (const h of p.got) closeQuietly(h);
          if (p.failure !== null) {
            // A probe failed for some other reason (a quota, a security or
            // lock error): its answer says nothing about places, and asking
            // for the store's files untested could spoil them. Read only,
            // nothing learned, the record not written.
            probeFailedAt = open.size + p.got.length;
            break;
          }
          if (p.refused) {
            probeRefusedAt = open.size + p.got.length;
            break;
          }
        }
        const batch = order.slice(i, i + k);
        i += batch.length;
        const settled = await Promise.allSettled(
          batch.map(async ([key, name]) => {
            if (open.has(key)) return;
            const fh = await ask("getFileHandle", name, () =>
              dir.getFileHandle(name, { create: false }),
            );
            open.set(key, await openAtStart(fh, name));
          }),
        );
        held();
        settled.forEach((r, j) => {
          if (r.status === "fulfilled") return;
          if (refusedForPlaces(r.reason)) refusedNow.push(batch[j]![1]);
          else failure ??= r.reason;
        });
        if (refusedNow.length > 0 || failure !== null) break;
      }
      mark("open");
      /**
       * Records what the browser refused for want of places (and lets go of
       * every handle and probe): the count held when it refused.
       */
      const recordRefusals = async (): Promise<number> => {
        // The count held when the browser refused is a figure only where
        // nothing tested the places first (a first meeting); a file of the
        // store's refused after probes opened is a refusal lingering.
        const count = probeRefusedAt ?? open.size;
        let next = noteRefusal(probeRefusedAt ?? (tested ? 0 : open.size), refusedNow);
        // more held at once than a known figure (probes past it opened): raised
        if (next.figure !== null && high > next.figure) next = { ...next, figure: high };
        closeAll();
        await removeProbes();
        // Written only where it changed, and only where the start held a
        // place to give back: with none, the request would be refused and
        // the record's own file spoiled for the next start.
        const was = record as ReadRecord | null;
        const changed =
          was === null ||
          !was.own ||
          was.figure !== next.figure ||
          was.refused.join() !== next.refused.join() ||
          was.empties.join() !== next.empties.join();
        if (changed && count > 0) {
          await delay(SETTLE_MS);
          await writeRecord(next);
        }
        return count;
      };
      if (failure instanceof StoreInUseError) {
        // Another holder kept a file for the whole wait: the store is in use
        // elsewhere, as when another tab holds the lock. Files of the same
        // group refused for want of places are recorded first, as below:
        // each refusal spoiled its file, and the next start asks for them
        // last.
        if (refusedNow.length > 0) await recordRefusals();
        else {
          closeAll();
          await removeProbes();
        }
        mark("record");
        release();
        throw failure;
      }
      if (failure !== null && refusedNow.length === 0) {
        // A file of the store's failed for a reason that is not the limit
        // (an error of the browser's own, a call that took too long): it
        // cannot be held for writing now, but the files can still be read,
        // so the session only reads: each file through a handle, and through
        // `getFile()` only one whose handle cannot be had. Nothing is learned
        // from it: the record is not written.
        const opened = open.size;
        closeAll();
        await removeProbes();
        mark("record");
        shortage(opened, names, true);
      }
      if (probeFailedAt !== null && refusedNow.length === 0) {
        closeAll();
        await removeProbes();
        mark("record");
        shortage(probeFailedAt, names);
      }
      if (refusedNow.length > 0 || probeRefusedAt !== null) {
        // (A file of the same group that failed another way changes nothing
        // here: it is not counted as a refusal, and the session only reads.)
        const count = await recordRefusals();
        mark("record");
        shortage(count, names);
      }
      await testFigure(n);
      await removeProbes();
      mark("figure test");
      const out = new Map<number, BackendFile>();
      for (const [k, name] of names) out.set(k, new OpfsFile(open.get(k)!, name, openCount));
      heldAtStart = names;
      return out;
    },
    async started(): Promise<void> {
      // the store read every header and found nothing of a newer version
      lastMark = nowMs();
      // Leftover empty files are asked for only where a place is known to be
      // free (below the figure, and a probe opened first where the site has
      // met the limit), so that a request does not spoil them again.
      const still = new Set<string>();
      for (const name of leftovers) {
        const f = figure();
        let free = f === null || open.size + 1 <= f;
        if (free && record !== null) {
          const p = await askProbes(1);
          for (const h of p.got) closeQuietly(h);
          free = p.got.length === 1;
        }
        if (!free || !(await removeLeftover(name))) still.add(name);
      }
      await removeProbes();
      leftovers = still;
      // more held than the figure raises it; every file held forgets the refused names
      const next = afterHolding(record, high, [...leftovers]);
      if (next !== null) await writeRecord(next);
      mark("record");
    },
    async create(k: number): Promise<BackendFile> {
      // A refused handle leaves the file the browser made, empty, and spoils
      // it for a while: the store never asks for the same number again, and
      // the backend asks for no new file until it lets go of one of its own.
      // Nothing is removed; the record names it for a later start.
      const name = slotName(k);
      if (leftovers.has(name)) throw new SlotTaken(name);
      if (refused.has(name) || !armed) throw new PlacesWithheld(name);
      const fh = await ask("getFileHandle", name, () => dir.getFileHandle(name, { create: true }));
      let h: SyncHandleLike;
      try {
        h = await openNow(fh, name);
      } catch (err) {
        if (refusedForPlaces(err)) {
          armed = false;
          await writeRecord(noteRefusal(open.size, [], [name]));
        }
        throw err;
      }
      open.set(k, h);
      held();
      return new OpfsFile(h, name, openCount);
    },
    async delete(k: number): Promise<void> {
      // Only a file held now and read now through its handle as holding
      // nothing is removed; anything else is refused and kept, still held.
      const name = slotName(k);
      const h = open.get(k);
      if (h === undefined) throw new Error(`backend file ${name} is not held: not removed`);
      let empty: boolean;
      try {
        const size = h.getSize();
        const head = new Uint8Array(HEADER);
        if (size > 0) h.read(head.subarray(0, Math.min(size, HEADER)), { at: 0 });
        empty = holdsNothing(head, size);
      } catch (err) {
        throw new BackendFailure(err, { op: "read", file: name, openHandles: open.size });
      }
      if (!empty) throw new Error(`backend file ${name} holds an entry: not removed`);
      h.close();
      open.delete(k);
      armed = true;
      try {
        await ask("removeEntry", name, () => dir.removeEntry(name));
      } catch (first) {
        // Refused: tried once more 50 ms later, held and read again as
        // holding nothing first (the file was held a moment ago, never
        // refused). Refused again, the file stays, closed and free, and a
        // later start reads it as a free one.
        let removed = false;
        await delay(50);
        try {
          const again = await openForRead(name);
          const size = again.getSize();
          const head = new Uint8Array(HEADER);
          if (size > 0) again.read(head.subarray(0, Math.min(size, HEADER)), { at: 0 });
          again.close();
          if (holdsNothing(head, size)) {
            await ask("removeEntry", name, () => dir.removeEntry(name));
            removed = true;
          }
        } catch {
          // kept
        }
        if (!removed) {
          await writePending();
          throw new RemovalRefused(name, first);
        }
      }
      await writePending();
    },
    release(k: number): void {
      const h = open.get(k);
      if (h === undefined) return;
      open.delete(k);
      armed = true;
      closeQuietly(h);
    },
    async listPacks(): Promise<number[]> {
      const out: number[] = [];
      for await (const name of dir.keys()) {
        const m = /^p(\d{6,})$/.exec(name);
        if (m) out.push(Number(m[1]));
      }
      return out.sort((a, b) => a - b);
    },
    async readPack(generation: number, throughHandle = false): Promise<Uint8Array | null> {
      if (!throughHandle) {
        const got = await packWithout(generation);
        if (got !== null) return got;
      }
      const name = packName(generation);
      let h: SyncHandleLike;
      try {
        h = await briefHandle(name, false);
      } catch (err) {
        if (notFound(err)) return null;
        throw err;
      }
      try {
        const data = new Uint8Array(h.getSize());
        if (data.length > 0) h.read(data, { at: 0 });
        return data;
      } catch (err) {
        throw new BackendFailure(err, { op: "read", file: name, openHandles: open.size });
      } finally {
        closeQuietly(h);
      }
    },
    async writePack(generation: number, data: Uint8Array): Promise<void> {
      const name = packName(generation);
      const h = await briefHandle(name, true);
      try {
        h.truncate(0);
        const n = h.write(data, { at: 0 });
        if (n !== data.length) {
          const short = new Error(`short write: ${n} of ${data.length} bytes`);
          short.name = "ShortWriteError";
          throw short;
        }
        h.flush();
      } catch (err) {
        closeQuietly(h);
        try {
          await ask("removeEntry", name, () => dir.removeEntry(name));
        } catch {
          // A later start removes a pack the pointer does not name.
        }
        throw new BackendFailure(err, {
          op: "write",
          file: name,
          openHandles: open.size,
          bytes: data.length,
        });
      }
      closeQuietly(h);
    },
    async removePack(generation: number): Promise<void> {
      const name = packName(generation);
      try {
        await ask("removeEntry", name, () => dir.removeEntry(name));
      } catch (err) {
        if (!notFound(err)) throw err;
      }
    },
    async close(): Promise<void> {
      closeAll();
      heldAtStart = null;
      armed = true;
      try {
        await writePending();
      } finally {
        release();
      }
    },
    async estimate() {
      try {
        return await env.estimate();
      } catch {
        return null;
      }
    },
  };
}

/**
 * The real browser, or null where the private file system with synchronous
 * handles is missing (some private windows, old browsers). Must run in a
 * worker: `createSyncAccessHandle` exists only there.
 */
export function browserEnvironment(): OpfsEnvironment | null {
  const nav = (globalThis as { navigator?: WorkerNavigator }).navigator;
  const storage = nav?.storage;
  if (storage === undefined || typeof storage.getDirectory !== "function") return null;
  // --- not reached in Node from here to the end of the function ---
  const fsh = (globalThis as { FileSystemFileHandle?: { prototype: object } }).FileSystemFileHandle;
  if (fsh === undefined || !("createSyncAccessHandle" in fsh.prototype)) return null;
  return {
    root: async () => (await storage.getDirectory()) as unknown as DirectoryLike,
    locks: (nav?.locks as unknown as LocksLike | undefined) ?? null,
    estimate: async () => {
      const e = await storage.estimate();
      return { usage: e.usage ?? 0, quota: e.quota ?? 0 };
    },
    persisted: async () => {
      if (typeof storage.persisted !== "function") return null;
      return await storage.persisted();
    },
    browser: typeof nav?.userAgent === "string" ? nav.userAgent : "",
  };
  // --- end of the lines not reached in Node ---
}
