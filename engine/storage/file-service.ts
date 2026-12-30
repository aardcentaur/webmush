// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file worker's work: it answers the engine's requests in the file block
// (protocol/file-block.ts), one at a time, on the browser's private file
// system.
//
// A file is opened when a request first needs it and kept open afterwards,
// up to `MAX_OPEN` files. To open one more, the file unused the longest is
// closed, after a save to the disk when it was written since its last one.
// A closed file is opened again by the next request that needs it, so the
// engine never learns which files are open.
//
// Only opening a file, finding one and removing one wait for the browser. A
// read, a write or a save to the disk of a file that is open is answered
// without waiting.
//
// If something else has a file open, the worker keeps trying for a few
// seconds, because a page that was just reloaded may not have released its
// files yet. Safari gives the same error when too many files are open, so the
// worker retries on that too. A file still refused after that is not asked
// for again for a while: the browser keeps refusing a file it has refused,
// and each new try would make the engine wait as long again.
//
// Browser objects are reached only through the same interfaces the backend
// uses (opfs-backend.ts), so this runs in Node on the tests' stand-in.

import {
  FILE_BLOCK as B,
  errorText,
  FILE_BLOCK_OP as OP,
  type FileWait,
  FOUND,
  fileBlock,
  getText,
  putText,
  FILE_BLOCK_STATE as S,
} from "../../protocol/file-block.ts";
import { refusedForPlaces } from "./handle-limit.ts";
import type { DirectoryLike, FileHandleLike, SyncHandleLike } from "./opfs-backend.ts";

/** The most files kept open at once. */
export const MAX_OPEN = 128;

/**
 * How long the loop sleeps before it looks again unasked. It is never asleep
 * for good, so a block closed without a wake-up is still noticed, and a
 * browser that ends a worker only between two steps of its code can end
 * this one.
 */
export const IDLE_MS = 100;

/** How long to wait before trying a refused file again. */
export const REFUSED_MS = 60_000;

/** How long a file another holder may have open is asked for again before giving up. */
export const BUSY_MS = 5_000;

export interface FileServiceOptions {
  /** `Atomics.wait`. */
  readonly wait: FileWait;
  readonly maxOpen?: number;
  /** `BUSY_MS`, for tests. */
  readonly busyMs?: number;
  /** Milliseconds, for the two waits above. Default: `Date.now`. */
  readonly now?: () => number;
  /** A pause. Default: a timer. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** A file the engine has named. */
interface Known {
  readonly id: number;
  readonly key: string;
  readonly fh: FileHandleLike;
  handle: SyncHandleLike | null;
  /** The count of uses when this one was last used. */
  used: number;
  /** Written since its last save to the disk. */
  dirty: boolean;
  refusedUntil: number;
  refusal: unknown;
}

const keyOf = (path: readonly string[]) => path.join("/");

function pathFrom(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((x) => typeof x !== "string")) {
    throw new Error("a path must be a list of names");
  }
  return value as string[];
}

const nameOf = (err: unknown) => (err as { name?: unknown } | null)?.name;

/**
 * Whether the refusal may only mean that another holder has the file open:
 * `NoModificationAllowedError` in Chromium and Firefox, and in Safari the
 * `InvalidStateError` it also gives for want of a place.
 */
function maybeHeldElsewhere(err: unknown): boolean {
  const name = nameOf(err);
  return name === "NoModificationAllowedError" || name === "InvalidStateError";
}

/**
 * Answers requests in `buffer` until the block is closed or a `stop`
 * arrives. `root` gives the private file system's root folder.
 */
export async function serveFiles(
  buffer: SharedArrayBuffer,
  root: () => Promise<DirectoryLike>,
  options: FileServiceOptions,
): Promise<void> {
  const { i32, f64, data } = fileBlock(buffer);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const maxOpen = Math.max(1, options.maxOpen ?? MAX_OPEN);
  const busyMs = options.busyMs ?? BUSY_MS;
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  const files = new Map<number, Known>();
  const byKey = new Map<string, Known>();
  const folders = new Map<string, DirectoryLike>();
  let nextId = 1;
  let uses = 0;
  let openNow = 0;
  let high = 0;
  /** Whether the browser reads and writes straight from shared memory. */
  let shared = true;

  const text = () => getText(data, Atomics.load(i32, B.LEN));

  async function folderAt(path: readonly string[], create: boolean): Promise<DirectoryLike> {
    const key = keyOf(path);
    const had = folders.get(key);
    if (had !== undefined) return had;
    let dir = path.length === 0 ? await root() : await folderAt(path.slice(0, -1), create);
    if (path.length > 0) dir = await dir.getDirectoryHandle(path[path.length - 1]!, { create });
    folders.set(key, dir);
    return dir;
  }

  function known(id: number): Known {
    const k = files.get(id);
    if (k === undefined) throw new Error(`no file has the number ${id}`);
    return k;
  }

  function closeFile(k: Known): void {
    const h = k.handle;
    if (h === null) return;
    k.handle = null;
    openNow--;
    h.close();
  }

  /** Closes the open file unused the longest, saved to the disk first if it was written. */
  function closeOldest(): void {
    let oldest: Known | null = null;
    for (const k of files.values()) {
      if (k.handle !== null && (oldest === null || k.used < oldest.used)) oldest = k;
    }
    if (oldest === null || oldest.handle === null) return;
    if (oldest.dirty) {
      try {
        oldest.handle.flush();
        oldest.dirty = false;
      } catch {
        // still marked written: the next save to the disk the engine asks for does it
      }
    }
    closeFile(oldest);
  }

  async function open(k: Known): Promise<SyncHandleLike> {
    if (k.refusedUntil > now()) throw k.refusal;
    while (openNow >= maxOpen) closeOldest();
    const started = now();
    let pause = 25;
    for (;;) {
      try {
        const h = await k.fh.createSyncAccessHandle();
        k.handle = h;
        k.used = ++uses;
        openNow++;
        if (openNow > high) high = openNow;
        return h;
      } catch (err) {
        if (maybeHeldElsewhere(err) && now() - started < busyMs) {
          await sleep(pause);
          pause = Math.min(200, pause * 2);
          continue;
        }
        // Refused for want of a place, or still held elsewhere after the
        // wait: either way the next request for it fails without waiting.
        if (refusedForPlaces(err) || maybeHeldElsewhere(err)) {
          k.refusedUntil = now() + REFUSED_MS;
          k.refusal = err;
        }
        throw err;
      }
    }
  }

  /** Runs `fn` on the file's open handle, opening it first when it is closed. */
  function withFile(id: number, fn: (h: SyncHandleLike, k: Known) => void): void | Promise<void> {
    const k = known(id);
    if (k.handle !== null) {
      k.used = ++uses;
      fn(k.handle, k);
      return;
    }
    return open(k).then((h) => fn(h, k));
  }

  function register(key: string, fh: FileHandleLike): Known {
    const had = byKey.get(key);
    if (had !== undefined) return had;
    const k: Known = {
      id: nextId++,
      key,
      fh,
      handle: null,
      used: 0,
      dirty: false,
      refusedUntil: 0,
      refusal: null,
    };
    files.set(k.id, k);
    byKey.set(key, k);
    return k;
  }

  /** The file's size and its first `want` bytes, without opening it where the browser allows. */
  async function peek(k: Known, want: number): Promise<{ size: number; head: Uint8Array }> {
    const none = { size: -1, head: new Uint8Array(0) };
    if (k.handle !== null) {
      const size = k.handle.getSize();
      const head = new Uint8Array(Math.min(size, want));
      if (head.length > 0) k.handle.read(head, { at: 0 });
      return { size, head };
    }
    if (k.fh.getFile === undefined) return none;
    try {
      const blob = await k.fh.getFile();
      const n = Math.min(blob.size, want);
      const head = n > 0 ? new Uint8Array(await blob.slice(0, n).arrayBuffer()) : none.head;
      return { size: blob.size, head };
    } catch {
      return none;
    }
  }

  function read(h: SyncHandleLike, at: number, n: number): number {
    if (shared) {
      try {
        return h.read(data.subarray(0, n), { at });
      } catch (err) {
        if (!(err instanceof TypeError)) throw err;
        shared = false;
      }
    }
    const own = new Uint8Array(n);
    const got = h.read(own, { at });
    data.set(own.subarray(0, got));
    return got;
  }

  function write(h: SyncHandleLike, at: number, n: number): number {
    if (shared) {
      try {
        return h.write(data.subarray(0, n), { at });
      } catch (err) {
        if (!(err instanceof TypeError)) throw err;
        shared = false;
      }
    }
    return h.write(data.slice(0, n), { at });
  }

  function closeAll(): void {
    for (const k of files.values()) {
      try {
        closeFile(k);
      } catch {
        // closed already
      }
    }
    files.clear();
    byKey.clear();
    folders.clear();
  }

  async function find(): Promise<void> {
    const asked = JSON.parse(text()) as { path?: unknown; create?: unknown };
    const path = pathFrom(asked.path);
    if (path.length === 0) throw new Error("a file needs a name");
    const want = f64[0]!;
    const dir = await folderAt(path.slice(0, -1), false);
    const key = keyOf(path);
    const k =
      byKey.get(key) ??
      register(
        key,
        await dir.getFileHandle(path[path.length - 1]!, { create: asked.create === true }),
      );
    const { size, head } = await peek(k, want);
    f64[0] = k.id;
    f64[1] = size;
    data.set(head);
    Atomics.store(i32, B.LEN, head.length);
  }

  async function findMany(): Promise<void> {
    const asked = JSON.parse(text()) as { folder?: unknown; names?: unknown };
    const folder = pathFrom(asked.folder);
    const names = pathFrom(asked.names);
    const want = f64[0]!;
    const each = FOUND.HEAD_AT + want;
    if (names.length * each > data.length) throw new Error("too many names for one request");
    const dir = await folderAt(folder, false);
    const found = await Promise.all(
      names.map(async (name) => {
        try {
          const key = keyOf([...folder, name]);
          const k =
            byKey.get(key) ?? register(key, await dir.getFileHandle(name, { create: false }));
          return { id: k.id, ...(await peek(k, want)) };
        } catch {
          return { id: -1, size: -1, head: new Uint8Array(0) };
        }
      }),
    );
    found.forEach((r, i) => {
      const at = i * each;
      view.setFloat64(at + FOUND.FILE, r.id, true);
      view.setFloat64(at + FOUND.SIZE, r.size, true);
      view.setUint32(at + FOUND.HEAD_BYTES, r.head.length, true);
      data.set(r.head, at + FOUND.HEAD_AT);
    });
    Atomics.store(i32, B.LEN, names.length * each);
  }

  async function list(): Promise<void> {
    const dir = await folderAt(pathFrom(JSON.parse(text())), false);
    const skip = f64[0]!;
    const all: string[] = [];
    for await (const name of dir.keys()) all.push(name);
    all.sort();
    // As many names as fit: the engine asks again for the rest.
    let take = all.length - skip;
    let bytes = -1;
    while (take >= 0) {
      bytes = putText(data, JSON.stringify(all.slice(skip, skip + take)));
      if (bytes >= 0) break;
      take = Math.floor(take / 2) - 1;
    }
    if (bytes < 0) throw new Error("a name in the folder is too long to list");
    f64[0] = all.length;
    Atomics.store(i32, B.LEN, bytes);
  }

  async function remove(): Promise<void> {
    const path = pathFrom(JSON.parse(text()));
    if (path.length === 0) throw new Error("the root cannot be removed");
    const key = keyOf(path);
    const k = byKey.get(key);
    if (k !== undefined) {
      closeFile(k);
      files.delete(k.id);
      byKey.delete(key);
    }
    for (const f of [...folders.keys()]) {
      if (f === key || f.startsWith(`${key}/`)) folders.delete(f);
    }
    const dir = await folderAt(path.slice(0, -1), false);
    await dir.removeEntry(path[path.length - 1]!);
  }

  function run(op: number): void | Promise<void> {
    switch (op) {
      case OP.nop:
        return;
      case OP.folder: {
        const create = f64[0] === 1;
        return folderAt(pathFrom(JSON.parse(text())), create).then(() => undefined);
      }
      case OP.list:
        return list();
      case OP.find:
        return find();
      case OP.findMany:
        return findMany();
      case OP.read: {
        const at = f64[1]!;
        const n = Math.min(f64[2]!, data.length);
        return withFile(f64[0]!, (h) => {
          Atomics.store(i32, B.LEN, read(h, at, n));
        });
      }
      case OP.write: {
        const at = f64[1]!;
        const n = Atomics.load(i32, B.LEN);
        return withFile(f64[0]!, (h, k) => {
          k.dirty = true;
          f64[0] = write(h, at, n);
        });
      }
      case OP.truncate: {
        const size = f64[1]!;
        return withFile(f64[0]!, (h, k) => {
          k.dirty = true;
          h.truncate(size);
        });
      }
      case OP.size:
        return withFile(f64[0]!, (h) => {
          f64[0] = h.getSize();
        });
      case OP.flush:
        return withFile(f64[0]!, (h, k) => {
          h.flush();
          k.dirty = false;
        });
      case OP.ready:
        return withFile(f64[0]!, () => undefined);
      case OP.close: {
        const k = known(f64[0]!);
        files.delete(k.id);
        byKey.delete(k.key);
        closeFile(k);
        return;
      }
      case OP.remove:
        return remove();
      case OP.inspect:
        f64[0] = openNow;
        f64[1] = high;
        f64[2] = files.size;
        return;
      case OP.stop:
        closeAll();
        return;
      default:
        throw new Error(`unknown request ${op}`);
    }
  }

  for (;;) {
    const state = Atomics.load(i32, B.STATE);
    if (state === S.CLOSED) {
      closeAll();
      return;
    }
    if (state !== S.REQUEST) {
      options.wait(i32, B.STATE, state, IDLE_MS);
      continue;
    }
    const op = Atomics.load(i32, B.OP);
    try {
      const r = run(op);
      if (r !== undefined) await r;
      Atomics.store(i32, B.RESULT, 0);
    } catch (err) {
      Atomics.store(i32, B.LEN, Math.max(0, putText(data, errorText(err))));
      Atomics.store(i32, B.RESULT, 1);
    }
    // The engine may have stopped waiting meanwhile: then the block is closed.
    if (Atomics.compareExchange(i32, B.STATE, S.REQUEST, S.REPLY) === S.REQUEST) {
      Atomics.notify(i32, B.STATE);
    }
    if (op === OP.stop) return;
  }
}
