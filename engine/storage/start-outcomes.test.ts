// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// How a start ends where the player's files can still be read: started, or
// open only to be copied out; failed only for a store a newer WebMUSH wrote
// (and refused where another holder has the store's files). Each case is a
// way a start once ended "failed" or stayed stuck:
//
// - a group of files at start in which one fails for another reason while
//   others are refused for want of places, and a single file failing for a
//   reason that is not the limit: open only to be copied out;
// - a browser call still waiting when the machine slept: the wait counts
//   only time the machine was awake, so waking does not end the start; a
//   call that really takes too long: open only to be copied out; a file
//   another holder keeps for the whole wait: refused, as another tab is;
// - a full quota with too few spare files: started with the spares there
//   are, and a new file refused with "No space left on device";
// - the remembered figure: a kill at any point of its rewrite leaves the old
//   or the new record readable; a refusal lingering on a file where another
//   version of the browser wrote the record keeps that version's figure; a
//   probe refused there sets the figure to the count met;
// - states every later start cannot leave (marked to do, with the start
//   they should give): spare files the browser would not remove, more of
//   them than it has places; a probe file that cannot be made for the quota.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  copyOrigin,
  type FakeOrigin,
  fakeOrigin,
  named,
  type OriginFiles,
  originFiles,
  replayOrigin,
  safari,
} from "./fake-opfs.ts";
import { decodeRecords, encodeRecord, limitFileName, type RecordBook } from "./handle-limit.ts";
import { MemoryBackend } from "./memory-backend.ts";
import {
  type DirectoryLike,
  type FileHandleLike,
  openOpfsBackend,
  type OpfsEnvironment,
  type SyncHandleLike,
  type WaitClock,
} from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, ok, str } from "./support.test.ts";

const RECORD = limitFileName("webmush-store");

/** A store of `n` files of the player's made where nothing limits handles. */
async function storeOf(n: number, poolTarget = 8): Promise<OriginFiles> {
  const o = fakeOrigin("Maker/1.0");
  const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget });
  ok(await s.prepare(n + poolTarget));
  for (let i = 0; i < n; i++) ok(s.writeFile(`C:\\f${i}.txt`, bytes(`file ${i}`)));
  await s.shutdown();
  return originFiles(o.root);
}

const storeFiles = (o: FakeOrigin) => originFiles(o.root.dir("webmush-store"));
const recordBook = (o: FakeOrigin): RecordBook | null => {
  const f = o.root.files.get(RECORD);
  return f === undefined ? null : decodeRecords(f.bytes());
};
const putRecord = (o: FakeOrigin, data: Uint8Array) => {
  const f = o.root.file(RECORD)!;
  f.data.truncate(0);
  f.data.write(data, 0);
  f.settle();
};

/**
 * `env` whose store files are changed by `wrap` when a handle is asked for
 * (`name` is the store file's name): the rest of the origin as it is.
 */
function storeHandles(
  env: OpfsEnvironment,
  wrap: (name: string, open: () => Promise<SyncHandleLike>) => Promise<SyncHandleLike>,
): OpfsEnvironment {
  const dirOf = (d: DirectoryLike, store: boolean): DirectoryLike => ({
    getFileHandle: async (n, o) => {
      const fh = await d.getFileHandle(n, o);
      if (!store) return fh;
      const out: FileHandleLike = {
        ...(fh.getFile === undefined ? {} : { getFile: fh.getFile.bind(fh) }),
        createSyncAccessHandle: () => wrap(n, () => fh.createSyncAccessHandle()),
      };
      return out;
    },
    getDirectoryHandle: async (n, o) =>
      dirOf(await d.getDirectoryHandle(n, o), n === "webmush-store"),
    removeEntry: (n) => d.removeEntry(n),
    keys: () => d.keys(),
  });
  return { ...env, root: async () => dirOf(await env.root(), false) };
}

/** `env` where store file `target` is refused a handle with `err` every time. */
function oneRefused(env: OpfsEnvironment, target: string, err: () => unknown): OpfsEnvironment {
  return storeHandles(env, (name, open) => (name === target ? Promise.reject(err()) : open()));
}

const NOT_READABLE = () => named("NotReadableError", "The file could not be read.");
const SIGNATURE = () => named("InvalidStateError", "The object is in an invalid state.");
const HELD = () =>
  named(
    "NoModificationAllowedError",
    "Access Handles cannot be created if there is another open Access Handle",
  );
const QUOTA = () => named("QuotaExceededError", "The quota has been exceeded.");

/**
 * A clock whose time passes only when the test says: `advance` is time the
 * machine is awake (timers fire in order as they fall due); `sleep` is the
 * machine asleep (on waking, every timer that fell due fires at once, late).
 */
function virtualClock(): WaitClock & { advance(ms: number): void; sleep(ms: number): void } {
  let now = 1_000_000;
  let serial = 0;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const earliest = (): [number, { due: number; fn: () => void }] | undefined =>
    [...timers].sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      timers.set(++serial, { due: now + Math.max(0, ms), fn });
      return serial;
    },
    clearTimer: (h) => {
      timers.delete(h as number);
    },
    advance(ms) {
      const end = now + ms;
      for (let next = earliest(); next !== undefined && next[1].due <= end; next = earliest()) {
        now = next[1].due;
        timers.delete(next[0]);
        next[1].fn();
      }
      now = end;
    },
    sleep(ms) {
      now += ms;
      for (let next = earliest(); next !== undefined && next[1].due <= now; next = earliest()) {
        timers.delete(next[0]);
        next[1].fn();
      }
    },
  };
}

/** Lets awake time pass on `clock`, `step` ms at a time, until `p` settles. */
async function pump<T>(
  p: Promise<T>,
  clock: ReturnType<typeof virtualClock>,
  step = 5,
): Promise<T> {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; !done; i++) {
    await new Promise((r) => setTimeout(r, 0));
    if (done) break;
    clock.advance(step);
    if (i > 200_000) throw new Error("never settled");
  }
  return await p;
}

const realDelay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- a file that cannot be opened at start ----

test("a group at start where one file fails for another reason while others are refused for want of places: open only to be copied out, every file listed, nothing written", async () => {
  const base = await storeOf(100);
  const o = copyOrigin(base, {}, "Safari/27.2");
  const before = storeFiles(o);
  // 50 places free: the first group of 64 is refused in part; one file of it
  // fails with an error of its own
  const env = oneRefused(safari(o.env, 253, { taken: 203 }), "s000003", NOT_READABLE);
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
  assert.equal(r.kind, "exportOnly", JSON.stringify(r).slice(0, 300));
  if (r.kind !== "exportOnly") return;
  assert.equal((await r.storage.list()).length, 100);
  const x = ok(await r.storage.exportAll());
  assert.equal(x.entries.filter((e) => e.kind === "file").length, 100);
  await r.storage.shutdown();
  assert.deepEqual(storeFiles(o), before, "nothing in the store's folder written");
  assert.equal(o.counts.open, 0);
});

for (const n of [5, 30]) {
  test(`one file of ${n} a browser will not open for a reason that is not the limit: open only to be copied out, only that file read without a handle, every other file whole, nothing learned or written`, async () => {
    const base = await storeOf(n);
    const o = copyOrigin(base, {}, "Chrome/140");
    const before = storeFiles(o);
    // the backend file holding f3.txt
    const dir = o.root.dir("webmush-store");
    const target = [...dir.files.keys()].find((k) =>
      str(dir.files.get(k)!.bytes()).endsWith("file 3"),
    )!;
    const r = await startStorage(
      { backend: "browser", bundle: [] },
      {
        opfs: oneRefused(o.env, target, NOT_READABLE),
      },
    );
    assert.equal(r.kind, "exportOnly", JSON.stringify(r).slice(0, 300));
    if (r.kind !== "exportOnly") return;
    const x = ok(await r.storage.exportAll());
    const files = x.entries.filter((e) => e.kind === "file");
    assert.equal(files.length, n);
    for (const f of files) {
      const i = /f(\d+)\.txt$/.exec(f.path)![1];
      assert.equal(str((f as { data: Uint8Array }).data), `file ${i}`);
    }
    assert.equal(x.notExported.length, 0, JSON.stringify(x.notExported));
    assert.deepEqual(
      x.notLatest.map((e) => e.path),
      ["C:\\f3.txt"],
      "only the file the browser would not open",
    );
    await r.storage.shutdown();
    assert.deepEqual(storeFiles(o), before);
    assert.equal(o.root.files.has(RECORD), false, "nothing learned");
    assert.equal(o.counts.open, 0);
  });
}

// ---- waits ----

test("a browser call still waiting when the machine sleeps: waking does not end the start, which goes on normally", async () => {
  const base = await storeOf(20);
  const o = copyOrigin(base, {}, "Chrome/140");
  const clock = virtualClock();
  let waiting: () => void = () => {};
  const asked = new Promise<void>((r) => (waiting = r));
  let wake: () => void = () => {};
  const woken = new Promise<void>((r) => (wake = r));
  const env = storeHandles(o.env, async (name, open) => {
    if (name === "s000004") {
      waiting();
      await woken;
    }
    return await open();
  });
  const start = startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: env,
      opfsOptions: { timeoutMs: 50, clock },
    },
  );
  await asked;
  // asleep: nothing runs, and no time the machine was awake passes
  await realDelay(120);
  clock.sleep(10 * 60_000);
  wake();
  const r = await pump(start, clock);
  assert.equal(r.kind, "started", JSON.stringify(r).slice(0, 300));
  if (r.kind !== "started") return;
  assert.equal(str(ok(r.storage.readFile("C:\\f19.txt"))), "file 19");
  await r.storage.shutdown();
});

test("a browser call that never answers at start, with the machine awake: open only to be copied out, every file listed", async () => {
  const base = await storeOf(20);
  const o = copyOrigin(base, {}, "Chrome/140");
  const before = storeFiles(o);
  const clock = virtualClock();
  const env = storeHandles(o.env, (name, open) =>
    name === "s000004" ? new Promise<SyncHandleLike>(() => {}) : open(),
  );
  const r = await pump(
    startStorage(
      { backend: "browser", bundle: [] },
      {
        opfs: env,
        opfsOptions: { timeoutMs: 1000, clock },
      },
    ),
    clock,
    20,
  );
  assert.equal(r.kind, "exportOnly", JSON.stringify(r).slice(0, 300));
  if (r.kind !== "exportOnly") return;
  assert.equal((await pump(r.storage.list(), clock, 20)).length, 20);
  const x = ok(await pump(r.storage.exportAll(), clock, 20));
  assert.equal(x.entries.filter((e) => e.kind === "file").length, 20);
  await r.storage.shutdown();
  assert.deepEqual(storeFiles(o), before);
});

test("a file another holder keeps for the whole wait at start: refused, as a store open in another tab is, nothing held or written", async () => {
  const base = await storeOf(20);
  const o = copyOrigin(base, {}, "Chrome/140");
  const before = storeFiles(o);
  const clock = virtualClock();
  const r = await pump(
    startStorage(
      { backend: "browser", bundle: [] },
      {
        opfs: oneRefused(o.env, "s000004", HELD),
        opfsOptions: { lockWaitMs: 100, clock },
      },
    ),
    clock,
  );
  assert.equal(r.kind, "refused", JSON.stringify(r).slice(0, 300));
  if (r.kind === "refused") assert.match(r.message, /already open in another tab/);
  assert.deepEqual(storeFiles(o), before);
  assert.equal(o.root.files.has(RECORD), false);
  assert.equal(o.counts.open, 0);
});

test("a file another holder lets go of while the machine sleeps: the retries count only time awake, and the start goes on normally", async () => {
  const base = await storeOf(20);
  const o = copyOrigin(base, {}, "Chrome/140");
  const clock = virtualClock();
  let held = true;
  let first: () => void = () => {};
  const refusedOnce = new Promise<void>((r) => (first = r));
  const env = storeHandles(o.env, (name, open) => {
    if (name !== "s000004" || !held) return open();
    first();
    return Promise.reject(HELD());
  });
  const start = startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: env,
      opfsOptions: { lockWaitMs: 100, clock },
    },
  );
  await refusedOnce;
  await realDelay(150);
  clock.sleep(10 * 60_000);
  held = false;
  const r = await pump(start, clock);
  assert.equal(r.kind, "started", JSON.stringify(r).slice(0, 300));
  if (r.kind === "started") await r.storage.shutdown();
});

test("a group where one file is kept by another holder while others are refused for want of places: the refusals are recorded, and the start is refused", async () => {
  const base = await storeOf(100);
  const o = copyOrigin(base, {}, "Safari/27.2");
  const before = storeFiles(o);
  const clock = virtualClock();
  // 50 places free: the first group of 64 is refused in part, and one file
  // of it is kept by another holder for the whole wait
  const inner = safari(o.env, 253, { taken: 203 });
  const r = await pump(
    startStorage(
      { backend: "browser", bundle: [] },
      {
        opfs: oneRefused(inner, "s000003", HELD),
        opfsOptions: { lockWaitMs: 100, clock },
      },
    ),
    clock,
  );
  assert.equal(r.kind, "refused", JSON.stringify(r).slice(0, 300));
  const refusedNow = inner
    .refusedPaths()
    .filter((p) => p.startsWith("webmush-store/"))
    .map((p) => p.slice("webmush-store/".length));
  assert.ok(refusedNow.length > 0, "files of the store's refused for want of places");
  const mine = recordBook(o)?.get("Safari/27.2");
  assert.ok(mine !== undefined, "a record written");
  assert.deepEqual([...mine.refused].sort(), [...refusedNow].sort());
  assert.deepEqual(storeFiles(o), before);
  assert.equal(o.counts.open, 0);
});

// ---- a repair at start that cannot be written ----

test("a repair at start whose write the browser refuses: open only to be copied out, every file listed and whole, nothing further written", async () => {
  const base = await storeOf(20);
  const o = copyOrigin(base, {}, "Chrome/140");
  // a spare file with data left after its free header: the start cuts it
  // back to the header, and that cut is refused
  const dir = o.root.dir("webmush-store");
  const spare = [...dir.files.keys()]
    .filter((k) => /^s\d+$/.test(k))
    .sort()
    .reverse()
    .find((k) => dir.files.get(k)!.data.len === 4096)!;
  dir.files.get(spare)!.data.write(bytes("left over"), 4096);
  dir.files.get(spare)!.settle();
  const before = storeFiles(o);
  const env = storeHandles(o.env, async (name, open) => {
    const h = await open();
    if (name !== spare) return h;
    return {
      read: (b, at) => h.read(b, at),
      getSize: () => h.getSize(),
      flush: () => h.flush(),
      close: () => h.close(),
      write: (b, at) => h.write(b, at),
      truncate: () => {
        throw named("InvalidModificationError", "The file could not be changed.");
      },
    };
  });
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
  assert.equal(r.kind, "exportOnly", JSON.stringify(r).slice(0, 300));
  if (r.kind !== "exportOnly") return;
  assert.equal((await r.storage.list()).length, 20);
  const x = ok(await r.storage.exportAll());
  const files = x.entries.filter((e) => e.kind === "file");
  assert.equal(files.length, 20);
  for (const f of files) {
    const i = /f(\d+)\.txt$/.exec(f.path)![1];
    assert.equal(str((f as { data: Uint8Array }).data), `file ${i}`);
  }
  await r.storage.shutdown();
  assert.deepEqual(storeFiles(o), before, "nothing in the store's folder written");
  assert.equal(o.counts.open, 0);
});

test("a small store whose repair at start cannot be written: every file read through a handle, none named as perhaps not the latest, no spare named as unreadable", async () => {
  // 10 files and 4 spare files: fewer than 16 held at start
  const base = await storeOf(10, 4);
  const o = copyOrigin(base, {}, "Chrome/140");
  const dir = o.root.dir("webmush-store");
  const spare = [...dir.files.keys()]
    .filter((k) => /^s\d+$/.test(k))
    .sort()
    .reverse()
    .find((k) => dir.files.get(k)!.data.len === 4096)!;
  dir.files.get(spare)!.data.write(bytes("stray data"), 4096);
  dir.files.get(spare)!.settle();
  const before = storeFiles(o);
  const env = storeHandles(o.env, async (name, open) => {
    const h = await open();
    if (name !== spare) return h;
    return {
      read: (b, at) => h.read(b, at),
      getSize: () => h.getSize(),
      flush: () => h.flush(),
      close: () => h.close(),
      write: (b, at) => h.write(b, at),
      truncate: () => {
        throw named("NotReadableError", "The file could not be changed.");
      },
    };
  });
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
  assert.equal(r.kind, "exportOnly", JSON.stringify(r).slice(0, 300));
  if (r.kind !== "exportOnly") return;
  const x = ok(await r.storage.exportAll());
  const files = x.entries.filter((e) => e.kind === "file");
  assert.equal(files.length, 10);
  for (const f of files) {
    const i = /f(\d+)\.txt$/.exec(f.path)![1];
    assert.equal(str((f as { data: Uint8Array }).data), `file ${i}`);
  }
  assert.deepEqual(x.notLatest, [], "no file named as perhaps not the latest");
  assert.deepEqual(x.notExported, [], "no spare named as unreadable");
  assert.equal(o.counts.open, 0, "no handle held while open only to be copied out");
  await r.storage.shutdown();
  assert.equal(o.counts.open, 0);
  assert.deepEqual(storeFiles(o), before, "nothing in the store's folder written");
});

// ---- a full quota ----

/** `env` where nothing in the store's folder may grow while `full()` (a quota reached). */
function quotaFull(env: OpfsEnvironment, full: () => boolean): OpfsEnvironment {
  return storeHandles(env, async (_name, open) => {
    const h = await open();
    return {
      read: (b, at) => h.read(b, at),
      getSize: () => h.getSize(),
      flush: () => h.flush(),
      close: () => h.close(),
      write: (b, { at }) => {
        if (full() && at + b.length > h.getSize()) throw QUOTA();
        return h.write(b, { at });
      },
      truncate: (n) => {
        if (full() && n > h.getSize()) throw QUOTA();
        h.truncate(n);
      },
    };
  });
}

test("a full quota with fewer spare files than the pool wants: started with the spares there are, every file readable, a new file refused for no space", async () => {
  const base = await storeOf(20, 4);
  const o = copyOrigin(base, {}, "Chrome/140");
  const r = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: quotaFull(o.env, () => true),
    },
  );
  assert.equal(r.kind, "started", JSON.stringify(r).slice(0, 300));
  if (r.kind !== "started") return;
  assert.equal(str(ok(r.storage.readFile("C:\\f19.txt"))), "file 19");
  const e = r.storage.writeFile("C:\\new.txt", bytes("new"));
  assert.ok(e !== undefined && e.errno === 28, JSON.stringify(e));
  await r.storage.shutdown();
});

test("a full quota with too few spare files on the memory backend: the store opens", async () => {
  const backend = new MemoryBackend();
  const s = await Store.open(backend, [], { poolTarget: 4 });
  ok(await s.prepare(14));
  for (let i = 0; i < 10; i++) ok(s.writeFile(`C:\\f${i}.txt`, bytes(`file ${i}`)));
  await s.shutdown();
  backend.quotaBytes = backend.bytes();
  const again = await Store.open(backend, [], { poolTarget: 64 });
  assert.equal(str(ok(again.readFile("C:\\f9.txt"))), "file 9");
  await again.shutdown();
});

// ---- the remembered figure ----

test("the record rewritten at start, cut at every change of its file: the old record or the new one, never nothing", async () => {
  const base = await storeOf(20);
  const o = copyOrigin(base, {}, "Safari/27.2");
  const refusedNames = Array.from({ length: 40 }, (_, i) => `s${String(900 + i).padStart(6, "0")}`);
  const other = decodeRecords(
    encodeRecord(new Map(), "Safari/27.1", { figure: 240, refused: [], empties: [] }, 1),
  );
  putRecord(
    o,
    encodeRecord(other, "Safari/27.2", { figure: 253, refused: refusedNames, empties: [] }, 2),
  );
  const book = recordBook(o)!;
  const old = originFiles(o.root);
  const log = o.record();
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: safari(o.env, 253) });
  assert.equal(r.kind, "started");
  if (r.kind === "started") await r.storage.shutdown();
  o.stopRecording();
  const after = recordBook(o)!;
  assert.deepEqual(after.get("Safari/27.2")?.refused, [], "the record was rewritten");
  const shape = (b: RecordBook | null) =>
    JSON.stringify([...(b ?? new Map())].map(([k, v]) => [k, v.figure, v.refused]).sort());
  const cuts = log.map((op, k) => [op, k] as const).filter(([op]) => op.path === RECORD);
  assert.ok(cuts.length > 0);
  for (const [, k] of cuts) {
    for (const at of [k, k + 1]) {
      const got = recordBook(replayOrigin(old, log, at));
      assert.ok(
        shape(got) === shape(book) || shape(got) === shape(after),
        `cut at ${at}: ${shape(got)}`,
      );
    }
  }
});

test("the record rewritten where the browser cannot say how long the old one was: cut to the new length, and it reads", async () => {
  const base = await storeOf(20);
  const o = copyOrigin(base, {}, "Safari/27.2");
  const refusedNames = Array.from({ length: 40 }, (_, i) => `s${String(900 + i).padStart(6, "0")}`);
  const other = decodeRecords(
    encodeRecord(new Map(), "Safari/27.1", { figure: 240, refused: [], empties: [] }, 1),
  );
  putRecord(
    o,
    encodeRecord(other, "Safari/27.2", { figure: 253, refused: refusedNames, empties: [] }, 2),
  );
  const inner = safari(o.env, 253);
  const env: OpfsEnvironment = {
    ...inner,
    root: async () => {
      const d = await inner.root();
      return {
        getFileHandle: async (n, opt) => {
          const fh = await d.getFileHandle(n, opt);
          if (n !== RECORD) return fh;
          return {
            ...(fh.getFile === undefined ? {} : { getFile: fh.getFile.bind(fh) }),
            createSyncAccessHandle: async () => {
              const h = await fh.createSyncAccessHandle();
              return {
                ...h,
                read: (b, at) => h.read(b, at),
                write: (b, at) => h.write(b, at),
                truncate: (x) => h.truncate(x),
                flush: () => h.flush(),
                close: () => h.close(),
                getSize: () => {
                  throw named("InvalidStateError", "The size could not be read.");
                },
              };
            },
          };
        },
        getDirectoryHandle: (n, opt) => d.getDirectoryHandle(n, opt),
        removeEntry: (n) => d.removeEntry(n),
        keys: () => d.keys(),
      };
    },
  };
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
  assert.equal(r.kind, "started");
  if (r.kind === "started") await r.storage.shutdown();
  const book = recordBook(o)!;
  assert.deepEqual(book.get("Safari/27.2")?.refused, [], "the new record reads");
  assert.equal(book.get("Safari/27.1")?.figure, 240, "the other browser's record kept");
});

test("another version's record and a refusal lingering on one file: the record written for this version keeps that figure", async () => {
  const base = await storeOf(30);
  const o = copyOrigin(base, {}, "Safari/27.2");
  putRecord(
    o,
    encodeRecord(new Map(), "Safari/27.1", { figure: 253, refused: [], empties: [] }, 1),
  );
  const r = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: oneRefused(safari(o.env, 253), "s000005", SIGNATURE),
    },
  );
  assert.equal(r.kind, "exportOnly");
  if (r.kind === "exportOnly") await r.storage.shutdown();
  const mine = recordBook(o)?.get("Safari/27.2");
  assert.ok(mine !== undefined, "a record of this version's written");
  assert.deepEqual(mine.refused, ["s000005"]);
  assert.equal(mine.figure, 253);
});

test("another version's record and a probe refused at a lower count: the count met becomes this version's figure, as a limit an update lowered would be learned", async () => {
  const base = await storeOf(220);
  const o = copyOrigin(base, {}, "Safari/27.2");
  putRecord(
    o,
    encodeRecord(new Map(), "Safari/27.1", { figure: 253, refused: [], empties: [] }, 1),
  );
  const env = safari(o.env, 253, { taken: 60 });
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
  assert.equal(r.kind, "exportOnly");
  if (r.kind === "exportOnly") await r.storage.shutdown();
  assert.equal(recordBook(o)?.get("Safari/27.2")?.figure, 193);
  assert.deepEqual(
    env.refusedPaths().filter((p) => p.startsWith("webmush-store/")),
    [],
  );
});

// ---- states no later start leaves ----

test("spare files a removal refusal left, more of them than the browser has places: a later start should open the store and remove them", {
  todo: "every later start is open only to be copied out, and that state never removes them",
}, async () => {
  // 10 files and 50 spare files, made where nothing limits handles
  const base = await storeOf(10, 50);
  const o = copyOrigin(base, {}, "Safari/27.2");
  putRecord(o, encodeRecord(new Map(), "Safari/27.2", { figure: 40, refused: [], empties: [] }, 1));
  for (let i = 0; i < 2; i++) {
    const r = await startStorage(
      { backend: "browser", bundle: [] },
      {
        opfs: safari(o.env, 40),
      },
    );
    if (r.kind === "exportOnly" || r.kind === "started") await r.storage.shutdown();
    assert.equal(r.kind, "started", `start ${i}: ${r.kind}`);
  }
});

test("a probe file that cannot be made for a full quota, where the site has met the limit: a start should still open the store", {
  todo: "every start is open only to be copied out, which cannot free space",
}, async () => {
  const base = await storeOf(30);
  const o = copyOrigin(base, {}, "Safari/27.2");
  putRecord(
    o,
    encodeRecord(new Map(), "Safari/27.2", { figure: 253, refused: [], empties: [] }, 1),
  );
  const inner = safari(o.env, 253);
  const env: OpfsEnvironment = {
    ...inner,
    root: async () => {
      const d = await inner.root();
      return {
        ...d,
        getFileHandle: (n, opt) =>
          n.includes(".probe-") && opt.create ? Promise.reject(QUOTA()) : d.getFileHandle(n, opt),
        getDirectoryHandle: (n, opt) => d.getDirectoryHandle(n, opt),
        removeEntry: (n) => d.removeEntry(n),
        keys: () => d.keys(),
      };
    },
  };
  for (let i = 0; i < 2; i++) {
    const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
    if (r.kind === "exportOnly" || r.kind === "started") await r.storage.shutdown();
    assert.equal(r.kind, "started", `start ${i}: ${r.kind}`);
  }
});
