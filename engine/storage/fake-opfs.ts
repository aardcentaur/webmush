// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A browser's private file system in memory, for tests in any folder:
// folders, files, synchronous handles that one holder at a time may have,
// and recursive removal. Test support only: no production module imports it
// (fake-opfs-imports.test.ts fails the gate if one does), and the browser
// build only copies it. A limit on handles open at once is added with
// `limitHandles` (handle-limit.ts), as the storage measurement adds one to a
// real browser; `safari` adds Safari's as it was measured (a refused file
// stays refused and cannot be removed, places shared with other holders,
// `getFile()` needing no place, its two refusals).
//
// Nobody has measured how a browser behaves in several ways, so each can
// be set to the unkind answer (`Unkind`): what `getFile()` gives of a file
// written through a handle (the store never reads through it; the answer
// shows that), whether a file whose handle is open can be removed, and
// whether calls answer at once or let other work (a script) run first. Every change can also be logged and
// replayed up to any point, as a killed page leaves the files.

import { type ImposedLimit, limitHandles, SAFARI_MEASURED } from "./handle-limit.ts";
import { MemFile } from "./memory-backend.ts";
import type {
  BlobLike,
  DirectoryLike,
  FileHandleLike,
  OpfsEnvironment,
  SyncHandleLike,
} from "./opfs-backend.ts";

/** An error with a DOMException's name. */
export function named(name: string, message = name): Error {
  return Object.assign(new Error(message), { name });
}

/** A snapshot of bytes, as `getFile()` gives one. */
export function blobOf(bytes: Uint8Array): BlobLike {
  return {
    size: bytes.length,
    slice: (start: number, end: number) => blobOf(bytes.slice(start, end)),
    arrayBuffer: () => Promise.resolve(bytes.slice().buffer as ArrayBuffer),
  };
}

/** The answers to what nobody has measured; each defaults to the kind one. */
export interface Unkind {
  /**
   * What `getFile()` gives: "fresh" (the bytes as they are), "stale" (as
   * they were when a handle on the file was closed before the last one:
   * nothing written since, and not the last session's writes either), or
   * "partial" (the first half of the bytes as they are).
   */
  readonly getFile?: "fresh" | "stale" | "partial";
  /**
   * Removing a file whose synchronous handle is open: "refused" (as
   * Chromium does) or "works" (the entry goes; the handle writes to
   * nothing).
   */
  readonly removeHeld?: "refused" | "works";
  /** Every asynchronous call lets other work run (a macrotask) before it answers. */
  readonly yields?: boolean;
  /** Called before an asynchronous call answers, with the call and the name: a test runs a script there. */
  readonly pause?: (op: string, name: string) => void | Promise<void>;
}

/** One change to the origin's files, in order. */
export type FakeOp =
  | { readonly kind: "mkdir"; readonly path: string }
  | { readonly kind: "create"; readonly path: string }
  | { readonly kind: "remove"; readonly path: string }
  | {
      readonly kind: "write";
      readonly path: string;
      readonly at: number;
      readonly data: Uint8Array;
    }
  | { readonly kind: "truncate"; readonly path: string; readonly size: number };

/** What the files and folders of an origin share: open handles, the log, the unkind answers. */
interface Shared {
  open: number;
  log: FakeOp[] | null;
  readonly unkind: Unkind;
}

async function answer(shared: Shared, op: string, name: string): Promise<void> {
  if (shared.unkind.yields === true) await new Promise((r) => setTimeout(r, 0));
  else await Promise.resolve();
  await shared.unkind.pause?.(op, name);
}

export class FakeFile implements FileHandleLike {
  data = new MemFile();
  held = false;
  /** The bytes when a handle on it was last closed, and when one was closed before that. */
  private closedLast: Uint8Array = new Uint8Array(0);
  private closedBefore: Uint8Array = new Uint8Array(0);
  private readonly shared: Shared;
  readonly path: string;
  constructor(shared: Shared, path: string) {
    this.shared = shared;
    this.path = path;
  }
  /** Takes the bytes now as what the last two closed handles left (a file another session left). */
  settle(): void {
    this.closedBefore = this.closedLast = this.bytes();
  }
  /** The bytes now. */
  bytes(): Uint8Array {
    return this.data.buf.slice(0, this.data.len);
  }
  async getFile(): Promise<BlobLike> {
    await answer(this.shared, "getFile", this.path);
    const mode = this.shared.unkind.getFile ?? "fresh";
    if (mode === "stale") return blobOf(this.closedBefore.slice());
    const now = this.bytes();
    return blobOf(mode === "partial" ? now.slice(0, now.length >> 1) : now);
  }
  async createSyncAccessHandle(): Promise<SyncHandleLike> {
    await answer(this.shared, "createSyncAccessHandle", this.path);
    if (this.held) throw named("NoModificationAllowedError");
    this.held = true;
    this.shared.open++;
    const file = this.data;
    const shared = this.shared;
    const path = this.path;
    let closed = false;
    const check = () => {
      if (closed) throw named("InvalidStateError", "The handle is closed.");
    };
    return {
      read: (b: Uint8Array, { at }: { at: number }) => {
        check();
        const n = Math.max(0, Math.min(b.length, file.len - at));
        b.set(file.buf.subarray(at, at + n));
        return n;
      },
      write: (b: Uint8Array, { at }: { at: number }) => {
        check();
        shared.log?.push({ kind: "write", path, at, data: b.slice() });
        file.write(b, at);
        return b.length;
      },
      truncate: (n: number) => {
        check();
        shared.log?.push({ kind: "truncate", path, size: n });
        file.truncate(n);
      },
      getSize: () => {
        check();
        return file.len;
      },
      flush: () => check(),
      close: () => {
        if (!closed) {
          shared.open--;
          if (this.data === file) {
            this.held = false;
            this.closedBefore = this.closedLast;
            this.closedLast = file.buf.slice(0, file.len);
          }
        }
        closed = true;
      },
    };
  }
}

export class FakeDir implements DirectoryLike {
  readonly files = new Map<string, FakeFile>();
  readonly dirs = new Map<string, FakeDir>();
  /** When it returns true, removing a file is refused (Safari at its handle limit). */
  refuseRemove: () => boolean = () => false;
  private readonly shared: Shared;
  readonly path: string;
  constructor(shared: Shared, path = "") {
    this.shared = shared;
    this.path = path;
  }
  private join(name: string): string {
    return this.path === "" ? name : `${this.path}/${name}`;
  }
  async getFileHandle(name: string, { create }: { create: boolean }): Promise<FileHandleLike> {
    await answer(this.shared, "getFileHandle", this.join(name));
    let f = this.files.get(name);
    if (f === undefined) {
      if (this.dirs.has(name)) throw named("TypeMismatchError");
      if (!create) throw named("NotFoundError");
      f = new FakeFile(this.shared, this.join(name));
      this.files.set(name, f);
      this.shared.log?.push({ kind: "create", path: f.path });
    }
    return f;
  }
  async getDirectoryHandle(name: string, { create }: { create: boolean }): Promise<FakeDir> {
    await answer(this.shared, "getDirectoryHandle", this.join(name));
    return this.dir(name, create);
  }
  /** A folder, made when missing and `create`; synchronous, for tests. */
  dir(name: string, create = true): FakeDir {
    let d = this.dirs.get(name);
    if (d === undefined) {
      if (this.files.has(name)) throw named("TypeMismatchError");
      if (!create) throw named("NotFoundError");
      d = new FakeDir(this.shared, this.join(name));
      d.refuseRemove = () => this.refuseRemove();
      this.dirs.set(name, d);
      this.shared.log?.push({ kind: "mkdir", path: d.path });
    }
    return d;
  }
  /** A file, made (not logged) when missing and `create`; synchronous, for tests. */
  file(name: string, create = true): FakeFile | undefined {
    let f = this.files.get(name);
    if (f === undefined && create) {
      f = new FakeFile(this.shared, this.join(name));
      this.files.set(name, f);
    }
    return f;
  }
  async removeEntry(name: string, options: { recursive?: boolean } = {}): Promise<void> {
    await answer(this.shared, "removeEntry", this.join(name));
    const d = this.dirs.get(name);
    if (d !== undefined) {
      if (!options.recursive && (d.files.size > 0 || d.dirs.size > 0)) {
        throw named("InvalidModificationError");
      }
      if (d.anyHeld()) throw named("NoModificationAllowedError");
      this.dirs.delete(name);
      this.shared.log?.push({ kind: "remove", path: d.path });
      return;
    }
    const f = this.files.get(name);
    if (f === undefined) throw named("NotFoundError");
    if (f.held && this.shared.unkind.removeHeld !== "works") {
      throw named("NoModificationAllowedError");
    }
    if (this.refuseRemove()) throw named("UnknownError", "Invalid platform file handle");
    this.files.delete(name);
    this.shared.log?.push({ kind: "remove", path: f.path });
  }
  anyHeld(): boolean {
    for (const f of this.files.values()) if (f.held) return true;
    for (const d of this.dirs.values()) if (d.anyHeld()) return true;
    return false;
  }
  async *keys(): AsyncIterable<string> {
    await answer(this.shared, "keys", this.path);
    yield* [...this.files.keys(), ...this.dirs.keys()];
  }
}

/** One origin: its root folder, how many handles are open, its environment and its log. */
export interface FakeOrigin {
  readonly root: FakeDir;
  readonly counts: { readonly open: number };
  readonly env: OpfsEnvironment;
  /** Starts logging every change (and forgets any log so far); the log. */
  record(): FakeOp[];
  /** Stops logging. */
  stopRecording(): void;
}

/** An origin with no files, answering as `unkind` says. */
export function fakeOrigin(browser = "TestBrowser/1.0", unkind: Unkind = {}): FakeOrigin {
  const shared: Shared = { open: 0, log: null, unkind };
  const root = new FakeDir(shared);
  const env: OpfsEnvironment = {
    root: () => Promise.resolve(root),
    locks: null,
    estimate: () => Promise.resolve({ usage: 1000, quota: 1e9 }),
    persisted: () => Promise.resolve(true),
    browser,
  };
  return {
    root,
    counts: {
      get open() {
        return shared.open;
      },
    },
    env,
    record: () => (shared.log = []),
    stopRecording: () => {
      shared.log = null;
    },
  };
}

/**
 * Safari 27.2 as measured, over `env`: at most `limit` handles (253 by
 * default) shared with `taken` held by others; a file refused a handle
 * stays refused, with any file handle, and cannot be removed, for the
 * session (or `poisonMs`, kept across sessions on the same `env`);
 * `getFile()` needs no place; the refusal is `UnknownError: Invalid
 * platform file handle` for a file new in the session and `InvalidStateError:
 * The object is in an invalid state.` for one that was there. `refusals()`
 * counts every handle refused.
 */
export function safari(
  env: OpfsEnvironment,
  limit = 253,
  how: ImposedLimit = {},
): ReturnType<typeof limitHandles> {
  return limitHandles(env, limit, { ...SAFARI_MEASURED, ...how });
}

/** The store's folder of an origin (created when missing). */
export async function storeFolder(root: FakeDir, name = "webmush-store"): Promise<FakeDir> {
  return await root.getDirectoryHandle(name, { create: true });
}

/** Every file of an origin by path, and every folder: what a reload would find. */
export interface OriginFiles {
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly dirs: ReadonlySet<string>;
}

/** The files and folders of an origin now (a copy). */
export function originFiles(root: FakeDir): OriginFiles {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  const walk = (d: FakeDir) => {
    for (const f of d.files.values()) files.set(f.path, f.bytes());
    for (const sub of d.dirs.values()) {
      dirs.add(sub.path);
      walk(sub);
    }
  };
  walk(root);
  return { files, dirs };
}

/** A new origin holding `files`, answering as `unkind` says (a reload in another browser). */
export function copyOrigin(
  files: OriginFiles,
  unkind: Unkind = {},
  browser = "TestBrowser/1.0",
): FakeOrigin {
  return replayOrigin(files, [], 0, false, browser, unkind);
}

/**
 * A new origin holding `base` with the first `k` changes of `log` applied,
 * as a page killed at that point leaves it. With `torn`, change k (if a
 * write) is applied half-way, as a power loss could.
 */
export function replayOrigin(
  base: OriginFiles,
  log: readonly FakeOp[],
  k: number,
  torn = false,
  browser = "TestBrowser/1.0",
  unkind: Unkind = {},
): FakeOrigin {
  const o = fakeOrigin(browser, unkind);
  const parentOf = (path: string): { dir: FakeDir; name: string } => {
    const parts = path.split("/");
    let d = o.root;
    for (const p of parts.slice(0, -1)) d = d.dir(p);
    return { dir: d, name: parts[parts.length - 1]! };
  };
  const fileAt = (path: string): FakeFile => {
    const { dir, name } = parentOf(path);
    return dir.file(name)!;
  };
  for (const d of [...base.dirs].sort()) parentOf(d + "/x");
  for (const [path, bytes] of base.files) {
    const f = fileAt(path);
    f.data.write(bytes, 0);
    f.settle();
  }
  const apply = (op: FakeOp, half: boolean) => {
    switch (op.kind) {
      case "mkdir":
        parentOf(op.path + "/x");
        return;
      case "create":
        fileAt(op.path);
        return;
      case "remove": {
        const { dir, name } = parentOf(op.path);
        dir.files.delete(name);
        dir.dirs.delete(name);
        return;
      }
      case "truncate":
        fileAt(op.path).data.truncate(op.size);
        return;
      case "write":
        fileAt(op.path).data.write(
          half ? op.data.subarray(0, op.data.length >> 1) : op.data,
          op.at,
        );
        return;
    }
  };
  for (let i = 0; i < k && i < log.length; i++) apply(log[i]!, false);
  const next = log[k];
  if (torn && next !== undefined && next.kind === "write") apply(next, true);
  return o;
}
