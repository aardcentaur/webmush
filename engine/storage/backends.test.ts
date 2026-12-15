// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// One suite any backend must pass, run on the memory
// backend and on the private-file-system backend over a fake browser; then
// the browser backend's own rules (the one-tab lock, a reload racing the old
// worker) and starting the store.
//
// The fake implements only what OpfsEnvironment names. The real browser is
// reached only by browserEnvironment(), which no Node test can run past its
// first check (it returns null here: Node has no navigator.storage).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Backend } from "../api/storage.ts";
import { MemFile, MemoryBackend } from "./memory-backend.ts";
import {
  browserEnvironment,
  type DirectoryLike,
  type FileHandleLike,
  type LocksLike,
  openOpfsBackend,
  type OpfsEnvironment,
  StoreInUseError,
  type SyncHandleLike,
} from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, ok, read, str, write } from "./support.test.ts";

function named(name: string, message = name): Error {
  return Object.assign(new Error(message), { name });
}

class FakeSync implements SyncHandleLike {
  private readonly file: MemFile;
  private readonly release: () => void;
  private closed = false;
  constructor(file: MemFile, release: () => void) {
    this.file = file;
    this.release = release;
  }
  private check() {
    if (this.closed) throw named("InvalidStateError");
  }
  read(buffer: Uint8Array, { at }: { at: number }): number {
    this.check();
    const n = Math.max(0, Math.min(buffer.length, this.file.len - at));
    buffer.set(this.file.buf.subarray(at, at + n));
    return n;
  }
  write(buffer: Uint8Array, { at }: { at: number }): number {
    this.check();
    this.file.write(buffer, at);
    return buffer.length;
  }
  truncate(size: number): void {
    this.check();
    this.file.truncate(size);
  }
  getSize(): number {
    this.check();
    return this.file.len;
  }
  flush(): void {
    this.check();
  }
  close(): void {
    if (!this.closed) this.release();
    this.closed = true;
  }
}

class FakeFile implements FileHandleLike {
  readonly data = new MemFile();
  held = false;
  createSyncAccessHandle(): Promise<SyncHandleLike> {
    if (this.held) return Promise.reject(named("NoModificationAllowedError"));
    this.held = true;
    return Promise.resolve(new FakeSync(this.data, () => (this.held = false)));
  }
}

class FakeDir implements DirectoryLike {
  readonly files = new Map<string, FakeFile>();
  readonly dirs = new Map<string, FakeDir>();
  getFileHandle(name: string, { create }: { create: boolean }): Promise<FileHandleLike> {
    let f = this.files.get(name);
    if (f === undefined) {
      if (!create) return Promise.reject(named("NotFoundError"));
      f = new FakeFile();
      this.files.set(name, f);
    }
    return Promise.resolve(f);
  }
  getDirectoryHandle(name: string, { create }: { create: boolean }): Promise<DirectoryLike> {
    let d = this.dirs.get(name);
    if (d === undefined) {
      if (!create) return Promise.reject(named("NotFoundError"));
      d = new FakeDir();
      this.dirs.set(name, d);
    }
    return Promise.resolve(d);
  }
  removeEntry(name: string): Promise<void> {
    const f = this.files.get(name);
    if (f?.held) return Promise.reject(named("NoModificationAllowedError"));
    this.files.delete(name);
    return Promise.resolve();
  }
  async *keys(): AsyncIterable<string> {
    await Promise.resolve();
    yield* [...this.files.keys(), ...this.dirs.keys()];
  }
}

/** Web Locks for one origin: exclusive, with waiting and abort. */
class FakeLocks implements LocksLike {
  private readonly held = new Set<string>();
  private wake: Array<() => void> = [];
  async request(
    name: string,
    options: { mode: "exclusive"; signal: AbortSignal },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<void> {
    while (this.held.has(name)) {
      await new Promise<void>((resolve, reject) => {
        if (options.signal.aborted) reject(named("AbortError"));
        this.wake.push(resolve);
        options.signal.addEventListener("abort", () => reject(named("AbortError")), { once: true });
      });
    }
    this.held.add(name);
    try {
      await callback({ name });
    } finally {
      this.held.delete(name);
      const w = this.wake;
      this.wake = [];
      for (const f of w) f();
    }
  }
}

/** One origin: its private file system and its locks, shared by every tab. */
function origin() {
  const root = new FakeDir();
  const locks = new FakeLocks();
  const env = (persisted: boolean | null = true): OpfsEnvironment => ({
    root: () => Promise.resolve(root),
    locks,
    estimate: () => Promise.resolve({ usage: 1234, quota: 1e9 }),
    persisted: () => Promise.resolve(persisted),
  });
  return { root, locks, env };
}

// ---- the suite every backend passes ----

async function backendSuite(
  make: () => Promise<{ backend: Backend; reopen: () => Promise<Backend> }>,
) {
  const { backend, reopen } = await make();
  assert.equal((await backend.openAll()).size, 0);
  const a = await backend.create(3);
  const b = await backend.create(10);
  assert.equal(a.size(), 0);
  assert.equal(a.write(bytes("hello"), 0), 5);
  a.write(bytes("!"), 10);
  assert.equal(a.size(), 11);
  const buf = new Uint8Array(20);
  assert.equal(a.read(buf, 0), 11);
  assert.equal(str(buf.subarray(0, 11)), "hello\0\0\0\0\0!");
  assert.equal(a.read(buf, 20), 0);
  a.truncate(2);
  assert.equal(a.size(), 2);
  a.truncate(4);
  assert.equal(a.read(buf, 0), 4);
  assert.equal(str(buf.subarray(0, 4)), "he\0\0");
  a.flush();
  b.write(bytes("b"), 0);
  await backend.delete(10);
  await backend.create(7);
  await backend.close();
  const again = await reopen();
  const files = await again.openAll();
  assert.deepEqual([...files.keys()], [3, 7]);
  assert.equal(files.get(3)!.size(), 4);
  // the store on it: written, shut down, reopened
  const store = await Store.open(again, [], { poolTarget: 8 });
  write(store, "logs\\on-backend.txt", "kept");
  await store.shutdown();
  const third = await reopen();
  const s3 = await Store.open(third, [], { poolTarget: 8 });
  assert.equal(read(s3, "logs\\on-backend.txt"), "kept");
  const u = await s3.usage();
  assert.equal(u.files, 1);
  await s3.shutdown();
}

test("backend suite: memory", async () => {
  const files = new Map<number, MemFile>();
  await backendSuite(() =>
    Promise.resolve({
      backend: new MemoryBackend(files),
      reopen: () => Promise.resolve(new MemoryBackend(files)),
    }),
  );
});

test("backend suite: the private file system (over a fake browser)", async () => {
  const o = origin();
  await backendSuite(async () => ({
    backend: await openOpfsBackend(o.env()),
    reopen: () => openOpfsBackend(o.env()),
  }));
  // only numbered files are the store's; others in the folder are left alone
  const dir = o.root.dirs.get("webmush-store")!;
  await dir.getFileHandle("notes.txt", { create: true });
  const b = await openOpfsBackend(o.env());
  assert.ok(![...(await b.openAll()).keys()].some((n) => Number.isNaN(n)));
  await b.close();
});

// ---- the browser backend's own rules ----

test("a second tab is refused, never run on memory; it can start once the first lets go", async () => {
  const o = origin();
  const first = await startStorage({ backend: "browser", bundle: [] }, { opfs: o.env() });
  assert.equal(first.kind, "started");
  if (first.kind !== "started") return;
  assert.deepEqual([first.persistent, first.evictionProtected], [true, true]);
  const second = await startStorage(
    { backend: "browser", bundle: [] },
    { opfs: o.env(), opfsOptions: { lockWaitMs: 30 } },
  );
  assert.equal(second.kind, "refused");
  assert.match(second.kind === "refused" ? second.message : "", /another tab/);
  await assert.rejects(openOpfsBackend(o.env(), { lockWaitMs: 10 }), StoreInUseError);
  await first.storage.shutdown();
  const third = await startStorage({ backend: "browser", bundle: [] }, { opfs: o.env(false) });
  assert.equal(third.kind, "started");
  if (third.kind === "started") {
    assert.equal(third.evictionProtected, false);
    const u = await third.storage.usage();
    assert.deepEqual(
      [u.backend, u.persistent, u.browserUsage, u.browserQuota],
      ["opfs", true, 1234, 1e9],
    );
    await third.storage.shutdown();
  }
});

test("a reload racing the old worker: busy handles are retried until they are let go", async () => {
  const o = origin();
  const s = await startStorage({ backend: "browser", bundle: [] }, { opfs: o.env() });
  assert.equal(s.kind, "started");
  if (s.kind !== "started") return;
  write(s.storage, "logs\\x.txt", "x");
  await s.storage.shutdown();
  // the old worker still holds one handle for 40 ms (no lock: the old page released it)
  const f = o.root.dirs.get("webmush-store")!.files.get("s000000")!;
  const held = await f.createSyncAccessHandle();
  setTimeout(() => held.close(), 40);
  const b = await openOpfsBackend({ ...o.env(), locks: null }, { lockWaitMs: 2000 });
  const store = await Store.open(b, []);
  assert.equal(read(store, "logs\\x.txt"), "x");
  // held for good: the store is in use elsewhere
  await store.shutdown();
  const h2 = await f.createSyncAccessHandle();
  await assert.rejects(
    (await openOpfsBackend({ ...o.env(), locks: null }, { lockWaitMs: 60 })).openAll(),
    StoreInUseError,
  );
  h2.close();
});

test("starting: memory when asked; memory with the reason when the browser lacks the file system", async () => {
  assert.equal(browserEnvironment(), null, "Node has no navigator.storage.getDirectory");
  const m = await startStorage({ backend: "memory", bundle: [] });
  assert.equal(m.kind, "started");
  if (m.kind === "started") assert.deepEqual([m.persistent, m.notPersistentReason], [false, null]);
  const n = await startStorage({ backend: "browser", bundle: [] }, { opfs: null });
  assert.equal(n.kind, "started");
  if (n.kind === "started") {
    assert.equal(n.persistent, false);
    assert.match(n.notPersistentReason ?? "", /does not offer/);
  }
  const broken: OpfsEnvironment = {
    root: () => Promise.reject(named("SecurityError", "denied")),
    locks: null,
    estimate: () => Promise.resolve(null),
    persisted: () => Promise.resolve(null),
  };
  const b = await startStorage({ backend: "browser", bundle: [] }, { opfs: broken });
  assert.equal(b.kind, "started");
  if (b.kind === "started") {
    assert.equal(b.persistent, false);
    assert.match(b.notPersistentReason ?? "", /denied/);
    // and a memory store works
    ok(b.storage.writeFile("logs\\m.txt", bytes("m")));
    assert.equal(read(b.storage, "logs\\m.txt"), "m");
  }
});

test("starting: stored files the browser will not open give export only, not a silent memory store", async () => {
  const o = origin();
  const env = o.env();
  const bad: OpfsEnvironment = {
    ...env,
    root: async () => {
      const r = await env.root();
      const d = (await r.getDirectoryHandle("webmush-store", { create: true })) as FakeDir;
      const f = (await d.getFileHandle("s000000", { create: true })) as FakeFile;
      f.data.write(new Uint8Array(10), 0);
      d.files.set(
        "s000000",
        Object.assign(f, { createSyncAccessHandle: () => Promise.reject(new Error("broken")) }),
      );
      return r;
    },
  };
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: bad });
  assert.equal(r.kind, "exportOnly");
  if (r.kind !== "exportOnly") return;
  // ten bytes that are no header: named as left out, never taken for nothing
  const x = await r.storage.exportAll();
  assert.ok(!("kind" in x));
  if ("kind" in x) return;
  assert.deepEqual(
    x.notExported.map((e) => e.path),
    ["s000000"],
  );
  await r.storage.shutdown();
});
