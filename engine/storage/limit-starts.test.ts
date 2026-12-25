// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// How the store starts where the browser limits the files open at once, on
// a private file system that behaves as Safari 27.2 was measured to (a file
// refused a handle stays refused and cannot be removed; places shared with
// another holder; `getFile()` needing no place; its two refusals):
//
// - a healthy store at its budget while another holder keeps 16, 32 or 48
//   places: open only to copy out, not one of its files refused (probes
//   are), nothing in its folder written, and once the holder has gone a
//   reload opens it normally with every file;
// - a file refused at a first meeting that is still refused at the reloads:
//   asked for once a start, after a probe, and the figure never lowered;
// - a store whose slots were freed and used again, then started with places
//   held elsewhere: no file lost;
// - a slot whose live header is in its second copy: never taken for an
//   empty one, by any reader;
// - a deleted bundle file's mark and a file's second stream: counted and
//   named in the export;
// - errors Firefox and Chromium give at start: open only to be copied out,
//   never a figure, nothing written;
// - a header written over by a failed flush (a deletion mark reused, an
//   entry freed or marked): what the caller is told is what the disk holds.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Backend, BackendFile } from "../api/storage.ts";
import { isError } from "./errors.ts";
import {
  type FakeOrigin,
  fakeOrigin,
  named,
  originFiles,
  safari,
  storeFolder,
} from "./fake-opfs.ts";
import { decodeRecords, limitFileName, limitHandles } from "./handle-limit.ts";
import { MemoryBackend } from "./memory-backend.ts";
import {
  COPY,
  encodeHeader,
  HEADER,
  holdsNothing,
  steadyHeader,
  T_FILE,
  T_FREE,
} from "./header.ts";
import { type DirectoryLike, openOpfsBackend, type OpfsEnvironment } from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, ok, read, str, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";

const folderOf = (o: FakeOrigin) => originFiles(o.root.dir("webmush-store"));

async function betweenRuns(s: Store): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await s.prepare(0);
  }
}

/** Every file keeps a slot of its own, so that the store stays at its budget. */
const SLOTS_ONLY = { packs: false } as const;

/** A Safari store filled to its budget over three sessions; the limit met on the way. */
async function fullBudgetStore(): Promise<{ o: FakeOrigin; want: Map<string, string> }> {
  const o = fakeOrigin("Safari/27.2");
  const want = new Map<string, string>();
  for (let session = 0; session < 3; session++) {
    const s = await Store.open(await openOpfsBackend(safari(o.env)), [], SLOTS_ONLY);
    for (let i = 0; i < 300; i++) {
      const path = `${L}f${session}_${i}.txt`;
      const r = s.writeFile(path, bytes(`file ${session} ${i}`));
      if (r === undefined) {
        want.set(path, `file ${session} ${i}`);
        continue;
      }
      if (r.errno === 24) break;
      await betweenRuns(s);
      i--;
    }
    await s.shutdown();
  }
  return { o, want };
}

/** The figure kept for Safari beside the store's folder. */
const figureOf = (o: FakeOrigin) =>
  decodeRecords(o.root.files.get(limitFileName("webmush-store"))!.bytes()).get("Safari/27.2")
    ?.figure ?? null;

/** The store's own files the browser refused, of all it refused. */
const storeRefused = (env: { refusedPaths(): readonly string[] }) =>
  env.refusedPaths().filter((p) => p.startsWith("webmush-store/"));

for (const taken of [16, 32, 48]) {
  test(`a healthy store at its budget while another holder keeps ${taken} places: open only to copy out where the places left are too few, not one of its files refused, nothing written, normal again once the holder has gone`, async () => {
    const { o, want } = await fullBudgetStore();
    assert.equal(figureOf(o), 253, "the limit met");
    assert.equal(want.size, 216, "and the install folder: the budget of 217");
    const before = folderOf(o);
    const n = [...(await storeFolder(o.root)).files.keys()].filter((k) => /^s\d+$/.test(k)).length;
    for (const _ of [1, 2]) {
      const env = safari(o.env, 253, { taken, poisonMs: 100 });
      const r = await startStorage(
        { backend: "browser", bundle: [] },
        { opfs: env, store: SLOTS_ONLY },
      );
      if (n <= 253 - taken) {
        // the places left are enough for every file: a normal start
        assert.equal(r.kind, "started");
        if (r.kind === "started") await r.storage.shutdown();
        assert.deepEqual(storeRefused(env), []);
        continue;
      }
      assert.equal(r.kind, "exportOnly");
      if (r.kind !== "exportOnly") return;
      const x = await r.storage.exportZip();
      assert.ok(!isError(x));
      if (!isError(x)) assert.deepEqual([x.notExported, x.notLatest], [[], []]);
      await r.storage.shutdown();
      assert.deepEqual(storeRefused(env), [], "only probes refused");
      assert.deepEqual(folderOf(o), before, "nothing written");
    }
    assert.equal(figureOf(o), 253, "a refusal with places held elsewhere lowers nothing");
    const again = await startStorage(
      { backend: "browser", bundle: [] },
      {
        opfs: safari(o.env, 253, { poisonMs: 100 }),
        store: SLOTS_ONLY,
      },
    );
    assert.equal(again.kind, "started", JSON.stringify(again));
    if (again.kind !== "started") return;
    for (const [path, text] of want) assert.equal(read(again.storage, path), text, path);
    await again.storage.shutdown();
  });
}

test("a file refused at a first meeting that has not come free by the reloads: open only to copy out, that file asked for once a start after a probe, the figure never lowered, nothing written", async () => {
  const { o, want } = await fullBudgetStore();
  // a first meeting: nothing remembered, another holder keeps 32 places
  o.root.files.delete(limitFileName("webmush-store"));
  const before = folderOf(o);
  const env0 = safari(o.env, 253, { taken: 32, poisonMs: 60_000 });
  const first = await startStorage({ backend: "browser", bundle: [] }, { opfs: env0 });
  assert.equal(first.kind, "exportOnly");
  if (first.kind === "exportOnly") await first.storage.shutdown();
  const refusedFirst = storeRefused(env0).length;
  assert.ok(refusedFirst > 0 && refusedFirst <= 64);
  assert.equal(figureOf(o), 221, "learned while another holder kept places: too low");
  for (let i = 0; i < 3; i++) {
    const env = safari(o.env, 253, { poisonMs: 60_000 });
    const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
    assert.ok(r.kind === "exportOnly", JSON.stringify(r).slice(0, 200));
    assert.equal(storeRefused(env).length, 1, "the first file refused before, asked last");
    if (r.kind === "exportOnly") await r.storage.shutdown();
    assert.ok((figureOf(o) ?? 0) >= 221);
  }
  assert.ok((figureOf(o) ?? 0) > 221, "a probe opened past it: raised");
  assert.deepEqual(folderOf(o), before);
  assert.equal(want.size, 216, "and the install folder: the budget of 217");
});

for (const n of [5, 20, 40]) {
  test(`slots freed and used again, then a start with ${n} fewer places than files: no file lost`, async () => {
    const o = fakeOrigin("Safari/27.2");
    const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 40 });
    for (let i = 0; i < 30; i++) write(s, `${L}a${i}.txt`, "a");
    for (let i = 0; i < 30; i++) ok(s.remove(`${L}a${i}.txt`));
    await betweenRuns(s);
    ok(await s.prepare(60));
    for (let i = 0; i < 30; i++) {
      ok(s.mkdir(`${L}d${i}`));
      write(s, `${L}d${i}\\k.txt`, `keep ${i}`);
    }
    await s.shutdown();
    const slots = [...(await storeFolder(o.root)).files.keys()].filter((x) => /^s\d+$/.test(x));
    const before = folderOf(o);
    const env = safari(o.env, 200, { taken: 200 - (slots.length - n) });
    const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
    if (r.kind === "exportOnly") {
      const x = ok(await r.storage.exportAll());
      for (const e of x.entries) {
        if (e.kind === "file") assert.match(str(e.data!), /^keep \d+$/);
      }
      await r.storage.shutdown();
      assert.deepEqual(folderOf(o), before);
    } else if (r.kind === "started") await r.storage.shutdown();
    const s2 = await Store.open(await openOpfsBackend(o.env), [], {});
    for (let i = 0; i < 30; i++) assert.equal(read(s2, `${L}d${i}\\k.txt`), `keep ${i}`);
    await s2.shutdown();
  });
}

/** A slot whose newer, live header is in its second copy, and an older free header in its first. */
function liveInSecondCopy(name: string, parent: number, data: string): Uint8Array {
  const raw = new Uint8Array(HEADER + data.length);
  raw.set(
    encodeHeader({
      seq: 4,
      type: T_FREE,
      opaque: false,
      uid: 0,
      parent: 0,
      ctime: 0,
      mtime: 0,
      name: "",
    }),
    0,
  );
  raw.set(
    encodeHeader({
      seq: 5,
      type: T_FILE,
      opaque: false,
      uid: 777,
      parent,
      ctime: 1,
      mtime: 1,
      name,
    }),
    COPY,
  );
  raw.set(bytes(data), HEADER);
  return raw;
}

test("a reused slot whose live header is in its second copy: never taken for an empty one, by the store, the backend, or a read without a handle", async () => {
  const o = fakeOrigin("Safari/27.2");
  const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 8 });
  ok(await s.prepare(64));
  for (let i = 0; i < 60; i++) write(s, `${L}x${i}.txt`, `x ${i}`);
  await s.shutdown();
  const dir = await storeFolder(o.root);
  // the root's uid is 0: the file sits at the drive's root
  dir.file("s000999")!.data.write(liveInSecondCopy("reused.txt", 0, "still here"), 0);
  // normal: the store sees the file, and the backend never removes it
  const backend = await openOpfsBackend(o.env);
  const n = await Store.open(backend, [], { poolTarget: 8, maxSpare: 0 });
  assert.equal(read(n, "C:\\reused.txt"), "still here");
  await assert.rejects(backend.delete(999), /holds an entry/);
  await n.shutdown();
  // read without a handle: trusted as the live entry it is
  const raw = dir.files.get("s000999")!.bytes();
  assert.equal(holdsNothing(raw.subarray(0, HEADER), raw.length), false);
  assert.equal(steadyHeader(raw.subarray(0, HEADER))?.name, "reused.txt");
  // the first meeting with a limit: exported whether read through a handle or without one
  const env = safari(o.env, 40);
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
  assert.ok(r.kind === "exportOnly");
  if (r.kind !== "exportOnly") return;
  const x = ok(await r.storage.exportAll());
  const got = x.entries.find((e) => e.path === "reused.txt");
  assert.equal(got === undefined ? null : str(got.data!), "still here");
  await r.storage.shutdown();
  assert.equal(str(dir.files.get("s000999")!.bytes().subarray(HEADER)), "still here");
});

test("a deleted bundle file's mark and a file's second stream: counted and named in every export", async () => {
  const bundle = [
    {
      path: "worlds\\plugins\\bundled.xml",
      kind: "file" as const,
      data: bytes("<p/>"),
    },
  ];
  const o = fakeOrigin("Safari/27.2");
  const s = await Store.open(await openOpfsBackend(o.env), bundle, { poolTarget: 80 });
  ok(await s.prepare(54));
  for (let i = 0; i < 50; i++) write(s, `${L}f${i}.txt`, `f${i}`);
  ok(s.remove(`${L}worlds\\plugins\\bundled.xml`));
  ok(s.writeFile(`${L}f1.txt:Zone.Identifier`, bytes("[ZoneTransfer]")));
  await s.shutdown();
  let firstRefused = 0;
  for (let session = 0; session < 3; session++) {
    const env = safari(o.env, 40);
    const r = await startStorage({ backend: "browser", bundle }, { opfs: env });
    assert.ok(r.kind === "exportOnly", r.kind);
    if (r.kind !== "exportOnly") return;
    const x = await r.storage.exportZip();
    assert.ok(!isError(x));
    if (isError(x)) return;
    assert.equal(x.marks, 1);
    assert.deepEqual(
      x.notCarried.map((c) => c.path),
      [`${L}f1.txt:Zone.Identifier`],
    );
    assert.match(x.notCarried[0]!.reason, /second stream/);
    if (session === 0) firstRefused = storeRefused(env).length;
    else {
      // only probes refused; the files refused at the first meeting read without a handle
      assert.equal(storeRefused(env).length, 0);
      assert.equal(x.notExported.length + x.notLatest.length, firstRefused);
    }
    await r.storage.shutdown();
  }
});

/** `env` whose handles past `after` are refused with `err` (a browser's own error, not a limit). */
function failsAfter(env: OpfsEnvironment, after: number, err: () => unknown): OpfsEnvironment {
  let opened = 0;
  const wrap = (d: DirectoryLike): DirectoryLike => ({
    getFileHandle: async (n, o) => {
      const fh = await d.getFileHandle(n, o);
      return {
        ...(fh.getFile === undefined ? {} : { getFile: fh.getFile.bind(fh) }),
        createSyncAccessHandle: async () => {
          if (opened >= after) throw err();
          opened++;
          return await fh.createSyncAccessHandle();
        },
      };
    },
    getDirectoryHandle: async (n, o) => wrap(await d.getDirectoryHandle(n, o)),
    removeEntry: (n) => d.removeEntry(n),
    keys: () => d.keys(),
  });
  return { ...env, root: async () => wrap(await env.root()) };
}

const OTHER_BROWSERS: Array<[string, () => unknown]> = [
  ["Chromium's NotReadableError", () => named("NotReadableError", "The file could not be read.")],
  [
    "Chromium's InvalidStateError for a used object",
    () =>
      named(
        "InvalidStateError",
        "An attempt was made to use an object that is not, or is no longer, usable",
      ),
  ],
  [
    "Firefox's UnknownError",
    () => named("UnknownError", "The operation failed for an unknown transient reason"),
  ],
  ["Firefox's internal failure", () => named("NS_ERROR_FAILURE", "Failure")],
  ["a quota refusal", () => named("QuotaExceededError", "The quota has been exceeded.")],
  ["an UnknownError saying the quota is reached", () => named("UnknownError", "Quota exceeded.")],
];

for (const [what, error] of OTHER_BROWSERS) {
  test(`${what} at start with many handles held: open only to be copied out, every file exported, no figure, nothing written`, async () => {
    const o = fakeOrigin("Firefox/161.0");
    const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 8 });
    ok(await s.prepare(104));
    for (let i = 0; i < 100; i++) write(s, `${L}f${i}.txt`, `f${i}`);
    await s.shutdown();
    const before = folderOf(o);
    for (let i = 0; i < 2; i++) {
      const r = await startStorage(
        { backend: "browser", bundle: [] },
        {
          opfs: failsAfter(o.env, 60, error),
        },
      );
      assert.equal(r.kind, "exportOnly", JSON.stringify(r));
      if (r.kind !== "exportOnly") continue;
      const x = await r.storage.exportAll();
      assert.ok(!isError(x));
      if (isError(x)) continue;
      assert.equal(x.entries.filter((e) => e.kind === "file").length, 100);
      await r.storage.shutdown();
    }
    assert.equal(o.root.files.has(limitFileName("webmush-store")), false, "nothing learned");
    assert.deepEqual(folderOf(o), before);
    assert.equal(o.counts.open, 0);
  });
}

test("Safari's refusal with fewer than 16 handles held: open only to copy out, no figure learned, every file read without a handle and named", async () => {
  const o = fakeOrigin("Safari/27.2");
  const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 8 });
  ok(await s.prepare(44));
  for (let i = 0; i < 40; i++) write(s, `${L}f${i}.txt`, `f${i}`);
  await s.shutdown();
  const before = folderOf(o);
  const r = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: limitHandles(o.env, 253, { taken: 253 - 10 }),
    },
  );
  assert.equal(r.kind, "exportOnly");
  if (r.kind !== "exportOnly") return;
  const x = ok(await r.storage.exportAll());
  assert.equal(x.entries.filter((e) => e.kind === "file").length, 40);
  assert.equal(x.notLatest.length, 41, "the files and their folder");
  await r.storage.shutdown();
  assert.equal(figureOf(o), null);
  assert.deepEqual(folderOf(o), before);
});

test("a file the browser refuses that reads, without a handle, as an empty spare: named as left out, never taken for nothing", async () => {
  const o = fakeOrigin("Safari/27.2");
  const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 8 });
  ok(await s.prepare(64));
  for (let i = 0; i < 40; i++) write(s, `${L}x${i}.txt`, `x ${i}`);
  await s.shutdown();
  const dir = await storeFolder(o.root);
  // a free header: what an older copy of a live file could read as
  dir.file("s000999")!.data.write(
    encodeHeader({
      seq: 1,
      type: T_FREE,
      opaque: false,
      uid: 0,
      parent: 0,
      ctime: 0,
      mtime: 0,
      name: "",
    }),
    COPY,
  );
  assert.equal(steadyHeader(dir.files.get("s000999")!.bytes()), null);
  // refused at start, alone among the files: read without a handle
  const refusing = (env: OpfsEnvironment): OpfsEnvironment => {
    const wrap = (d: DirectoryLike): DirectoryLike => ({
      getFileHandle: async (n, opts) => {
        const fh = await d.getFileHandle(n, opts);
        if (n !== "s000999") return fh;
        return {
          ...(fh.getFile === undefined ? {} : { getFile: fh.getFile.bind(fh) }),
          createSyncAccessHandle: () =>
            Promise.reject(named("InvalidStateError", "The object is in an invalid state.")),
        };
      },
      getDirectoryHandle: async (n, opts) => wrap(await d.getDirectoryHandle(n, opts)),
      removeEntry: (n) => d.removeEntry(n),
      keys: () => d.keys(),
    });
    return { ...env, root: async () => wrap(await env.root()) };
  };
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: refusing(o.env) });
  assert.ok(r.kind === "exportOnly", r.kind);
  if (r.kind !== "exportOnly") return;
  const x = ok(await r.storage.exportAll());
  assert.deepEqual(
    x.notExported.map((n) => n.path),
    ["s000999"],
  );
  await r.storage.shutdown();
});

test("a new file whose header write landed and whose flush failed: its slot goes back to the spares only with a free header over it; no file appears at the next start", async () => {
  const mem = new MemoryBackend();
  // the next flush of any backend file fails, once (its write has landed)
  let failNext = false;
  const wrap = (f: BackendFile): BackendFile => ({
    read: (b, at) => f.read(b, at),
    write: (b, at) => f.write(b, at),
    truncate: (n) => f.truncate(n),
    size: () => f.size(),
    flush: () => {
      if (failNext) {
        failNext = false;
        throw named("UnknownError", "the flush failed");
      }
      f.flush();
    },
  });
  const faulty: Backend = {
    name: "faulty",
    persistent: false,
    openAll: async () => new Map([...(await mem.openAll())].map(([n, f]) => [n, wrap(f)])),
    create: async (n) => wrap(await mem.create(n)),
    delete: (n) => mem.delete(n),
    close: () => mem.close(),
    estimate: () => mem.estimate(),
  };
  const s = await Store.open(faulty, [], { poolTarget: 8 });
  failNext = true;
  const e = s.writeFile(`${L}ghost.txt`, bytes("never"));
  assert.ok(e !== undefined && isError(e), "the creation reported failing");
  await s.shutdown();
  const again = await Store.open(mem, [], { poolTarget: 8 });
  assert.ok(isError(again.stat(`${L}ghost.txt`)), "no file brought back");
  assert.equal((await again.usage()).ownFiles, 0, "nor the folder it was being made in");
  await again.shutdown();
});

/** A backend over `mem` whose next flush fails once, after its write has landed. */
function flushFailsOnce(mem: MemoryBackend): { backend: Backend; fail: () => void } {
  let failNext = false;
  const wrap = (f: BackendFile): BackendFile => ({
    read: (b, at) => f.read(b, at),
    write: (b, at) => f.write(b, at),
    truncate: (n) => f.truncate(n),
    size: () => f.size(),
    flush: () => {
      if (failNext) {
        failNext = false;
        throw named("UnknownError", "the flush failed");
      }
      f.flush();
    },
  });
  return {
    backend: {
      name: "faulty",
      persistent: false,
      openAll: async () => new Map([...(await mem.openAll())].map(([n, f]) => [n, wrap(f)])),
      create: async (n) => wrap(await mem.create(n)),
      delete: (n) => mem.delete(n),
      close: () => mem.close(),
      estimate: () => mem.estimate(),
    },
    fail: () => {
      failNext = true;
    },
  };
}

test("a failed flush where a deletion mark is turned into a new file, where an entry is freed, and where one becomes a mark: the error means the disk holds what it held", async () => {
  const bundle = [{ path: "worlds\\given.txt", kind: "file" as const, data: bytes("given") }];
  const mem = new MemoryBackend();
  const { backend, fail } = flushFailsOnce(mem);
  const s = await Store.open(backend, bundle, { poolTarget: 8 });
  write(s, `${L}mine.txt`, "mine");
  write(s, `${L}worlds\\given.txt`, "over");
  ok(s.remove(`${L}worlds\\given.txt`)); // a deletion mark over the bundle's file
  // the mark's slot made into a new file: the flush fails
  fail();
  assert.ok(isError(s.writeFile(`${L}worlds\\given.txt`, bytes("again"))));
  assert.ok(isError(s.stat(`${L}worlds\\given.txt`)), "still deleted, as told");
  // a file of the player's freed: the flush fails
  fail();
  assert.ok(isError(s.remove(`${L}mine.txt`)));
  assert.equal(read(s, `${L}mine.txt`), "mine", "still there, as told");
  await s.shutdown();
  const again = await Store.open(mem, bundle, { poolTarget: 8 });
  assert.ok(isError(again.stat(`${L}worlds\\given.txt`)), "the mark is on disk, not the new file");
  assert.equal(read(again, `${L}mine.txt`), "mine", "the file is on disk");
  // a file over a bundle file turned into a mark: the flush fails
  write(again, `${L}worlds\\given.txt`, "over again");
  await again.shutdown();
  const { backend: b3, fail: fail3 } = flushFailsOnce(mem);
  const third = await Store.open(b3, bundle, { poolTarget: 8 });
  fail3();
  assert.ok(isError(third.remove(`${L}worlds\\given.txt`)));
  assert.equal(read(third, `${L}worlds\\given.txt`), "over again");
  await third.shutdown();
  const fourth = await Store.open(mem, bundle, { poolTarget: 8 });
  assert.equal(read(fourth, `${L}worlds\\given.txt`), "over again", "on disk as told");
  await fourth.shutdown();
});

test("the reader stops asking once a batch opens fewer than 16: everything after it is read without a handle and named", async () => {
  const o = fakeOrigin("Safari/27.2");
  const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 8 });
  ok(await s.prepare(104));
  for (let i = 0; i < 100; i++) write(s, `${L}f${i}.txt`, `f${i}`);
  await s.shutdown();
  const t = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 0, maxSpare: 0 });
  await t.shutdown();
  o.root.file(limitFileName("webmush-store"))!.data.write(
    bytes(
      JSON.stringify({
        version: 3,
        browsers: { "Safari/27.2": { figure: 253, refused: [], empties: [], learnedMs: 0 } },
      }),
    ),
    0,
  );
  let taken = 200; // 53 places at start
  const env = safari(o.env, 253, { taken: () => taken });
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
  assert.equal(r.kind, "exportOnly");
  if (r.kind !== "exportOnly") return;
  assert.equal(r.storage.opened, 53);
  taken = 245; // 8 places by the time of the export
  const x = ok(await r.storage.exportAll());
  await r.storage.shutdown();
  // the first batch of 53 got 8: nothing more is asked for, the rest read without a handle
  assert.equal(x.entries.filter((e) => e.kind === "file").length, 100);
  const handled = 100 + 1 - x.notLatest.length; // the files and their folder
  // the 8 the batch got, and the folder, whose header was read at start
  assert.ok(handled <= 9, `${handled} read through a handle`);
  assert.equal(storeRefused(env).length, 53 - 8, "one batch refused, no more");
});

test("an empty file a refused creation left, still refused at the next start: neither asked for nor counted there, and the start is normal", async () => {
  const o = fakeOrigin("Safari/27.2");
  let taken = 0;
  const env = safari(o.env, 253, { taken: () => taken, poisonLoads: 1 });
  const backend = await openOpfsBackend(env);
  const s = await Store.open(backend, [], { poolTarget: 8 });
  ok(await s.prepare(24));
  for (let i = 0; i < 20; i++) write(s, `${L}f${i}.txt`, `f${i}`);
  taken = 253;
  await assert.rejects(backend.create(9999));
  taken = 0;
  await s.shutdown();
  const empties = decodeRecords(o.root.files.get(limitFileName("webmush-store"))!.bytes()).get(
    "Safari/27.2",
  )!.empties;
  assert.ok(empties.includes("s009999"), empties.join());
  const next = safari(o.env, 253, { poisonLoads: 1 });
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: next });
  assert.equal(r.kind, "started", JSON.stringify(r).slice(0, 200));
  if (r.kind === "started") {
    assert.equal(read(r.storage, `${L}f19.txt`), "f19");
    await r.storage.shutdown();
  }
  // each asked for once, after the store's files were held, to remove it:
  // still refused, kept; nothing else refused but probes
  for (const p of next.refusedPaths()) {
    assert.ok(
      p.startsWith("webmush-store.probe-") || empties.includes(p.slice("webmush-store/".length)),
      p,
    );
  }
  assert.ok((await storeFolder(o.root)).files.has("s009999"));
});

test("files refused in an earlier session that are still refused: asked for last and one at a time, so only one is refused again", async () => {
  const o = fakeOrigin("Safari/27.2");
  const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 8 });
  ok(await s.prepare(104));
  for (let i = 0; i < 100; i++) write(s, `${L}f${i}.txt`, `f${i}`);
  await s.shutdown();
  const names = [...(await storeFolder(o.root)).files.keys()]
    .filter((k) => /^s\d+$/.test(k))
    .sort()
    .slice(-10);
  o.root.file(limitFileName("webmush-store"))!.data.write(
    bytes(
      JSON.stringify({
        version: 3,
        browsers: { "Safari/27.2": { figure: 253, refused: names, empties: [], learnedMs: 0 } },
      }),
    ),
    0,
  );
  // those ten still refused, as Safari refuses a file whose refusal lingers
  const asked: string[] = [];
  const lingering = (env: OpfsEnvironment): OpfsEnvironment => {
    const wrap = (d: DirectoryLike): DirectoryLike => ({
      getFileHandle: async (n, opts) => {
        const fh = await d.getFileHandle(n, opts);
        if (!names.includes(n)) return fh;
        return {
          ...(fh.getFile === undefined ? {} : { getFile: fh.getFile.bind(fh) }),
          createSyncAccessHandle: () => {
            asked.push(n);
            return Promise.reject(named("InvalidStateError", "The object is in an invalid state."));
          },
        };
      },
      getDirectoryHandle: async (n, opts) => wrap(await d.getDirectoryHandle(n, opts)),
      removeEntry: (n) => d.removeEntry(n),
      keys: () => d.keys(),
    });
    return { ...env, root: async () => wrap(await env.root()) };
  };
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: lingering(o.env) });
  assert.equal(r.kind, "exportOnly");
  if (r.kind !== "exportOnly") return;
  const x = ok(await r.storage.exportAll());
  await r.storage.shutdown();
  assert.equal(asked.length, 1, asked.join());
  assert.equal(x.entries.filter((e) => e.kind === "file").length, 100);
});
