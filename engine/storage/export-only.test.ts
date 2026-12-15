// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A store whose files the browser would not all give a handle on at start
// is opened for export only: at the first meeting with the limit, and in
// the sessions after it with the figure known. The rule is absolute:
// whatever is done with it (listed, exported, exported again, shut down,
// abandoned as a killed page leaves it), the store's folder holds the same
// bytes afterwards, file for file, from before the session's first call,
// and not one change in it is logged (the record is kept beside it).
// Checked here under every unkind answer of the fake private file system and
// of `limitHandles`, with places appearing and disappearing between the
// reader's batches; with a file the browser refuses during an export (read
// without a handle, checked and named, or named as left out where that
// fails too: never left out or included silently); with a newer version's
// file (not opened at all); and through the folder wrapper that makes a write
// impossible.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExportOnlyStorage } from "../api/storage.ts";
import { DEFAULTS_RECORD } from "./defaults.ts";
import { isError, NEWER_STORE_SENTENCE, ReadOnlySession } from "./errors.ts";
import {
  copyOrigin,
  type FakeOrigin,
  fakeOrigin,
  named,
  type OriginFiles,
  originFiles,
  storeFolder,
  type Unkind,
} from "./fake-opfs.ts";
import { encodeRecord, type ImposedLimit, limitFileName, limitHandles } from "./handle-limit.ts";
import { COPY, encodeHeader, HEADER } from "./header.ts";
import { MemoryBackend } from "./memory-backend.ts";
import {
  type DirectoryLike,
  openOpfsBackend,
  type OpfsEnvironment,
  readOnlyFolder,
} from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, ok, str, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";
const LIMIT = 60;

/** The store's folder of an origin now. */
const folderOf = (o: FakeOrigin) => originFiles(o.root.dir("webmush-store"));

/** Changes logged in the store's folder (not the figure's file or a probe beside it). */
const inFolder = (log: readonly { path: string }[]) =>
  log.filter((op) => op.path.startsWith("webmush-store/"));

/** Records `limit` beside the store's folder, as a session that met it would have. */
function confirm(o: FakeOrigin, limit = LIMIT): void {
  const f = o.root.file(limitFileName("webmush-store"))!;
  f.data.truncate(0);
  f.data.write(
    encodeRecord(new Map(), "TestBrowser/1.0", { figure: limit, refused: [], empties: [] }, 0),
    0,
  );
}

/** The bundle the base store was made with. */
const BASE_BUNDLE = [{ path: "lua\\given.lua", kind: "file" as const, data: bytes("given") }];

/**
 * A store of 120 files in folders, a database, a stream, a deleted bundle
 * file's mark, and the record of default files that the mark made.
 */
async function base(): Promise<{ files: OriginFiles; expected: Map<string, string> }> {
  const o = fakeOrigin();
  const s = await Store.open(await openOpfsBackend(o.env), BASE_BUNDLE, { poolTarget: 8 });
  ok(await s.prepare(140));
  const expected = new Map<string, string>();
  for (let i = 0; i < 120; i++) {
    const path = `${L}worlds\\d${i % 7}\\f${String(i).padStart(3, "0")}.txt`;
    if (i < 7) ok(s.mkdir(`${L}worlds\\d${i}`));
    const text = `file ${i} `.repeat(1 + (i % 9));
    write(s, path, text);
    expected.set(path, text);
  }
  write(s, `${L}worlds\\plugins.db`, "SQLite format 3\0...");
  expected.set(`${L}worlds\\plugins.db`, "SQLite format 3\0...");
  ok(s.remove(`${L}lua\\given.lua`));
  const record = `${L}${DEFAULTS_RECORD}`;
  expected.set(record, str(ok(s.readFile(record))));
  await s.shutdown();
  return { files: originFiles(o.root), expected };
}

/** Starts on `env` and expects export only. */
async function exportOnlyOn(env: OpfsEnvironment): Promise<ExportOnlyStorage> {
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
  assert.equal(r.kind, "exportOnly", JSON.stringify(r).slice(0, 300));
  if (r.kind !== "exportOnly") throw new Error("not export only");
  return r.storage;
}

/** Places that come and go: read at each call, in a cycle. */
function wavering(): () => number {
  const cycle = [0, 35, 55, 20, 58, 10, 59];
  let i = 0;
  return () => cycle[i++ % cycle.length]!;
}

const UNKIND: Array<[string, Unkind]> = [
  ["kind answers", {}],
  ["getFile gives an old copy", { getFile: "stale" }],
  ["getFile gives half", { getFile: "partial" }],
  ["a held file can be removed", { removeHeld: "works" }],
  ["every call lets other work run first", { yields: true }],
  ["all of them", { getFile: "stale", removeHeld: "works", yields: true }],
];

const LIMITS: Array<[string, ImposedLimit]> = [
  ["places at once", {}],
  ["a closed place freed 20 ms late", { releaseMs: 20 }],
  ["a refused file handle stays refused", { sticky: true }],
  ["places appear and disappear between batches", { taken: wavering() }],
  ["getFile counts", { getFile: "counts" }],
  ["removal refused at the limit", { removeAtLimit: "refused" }],
  [
    "all of them",
    {
      releaseMs: 20,
      sticky: true,
      taken: wavering(),
      getFile: "refused",
      removeAtLimit: "refused",
    },
  ],
];

/**
 * Checks an export against the files the store was made with: every file
 * in it has its bytes, and every file not in it is named (never left out
 * silently); `complete`: every file in it, nothing named. The deleted
 * bundle file's mark is counted, never carried.
 */
function checkExport(
  x: Awaited<ReturnType<ExportOnlyStorage["exportAll"]>>,
  expected: Map<string, string>,
  complete = true,
): void {
  assert.ok(!isError(x), isError(x) ? x.detail : "");
  if (isError(x)) return;
  const got = new Map(
    x.entries.filter((e) => e.kind === "file").map((e) => [`C:\\${e.path}`, str(e.data!)]),
  );
  for (const [path, text] of got) {
    // a file whose folder's header could not be read is shown at the root
    // under a name that says so, in the copy only
    const orphan = /^C:\\orphan-\d+-(.+)$/.exec(path);
    if (orphan === null) assert.equal(text, expected.get(path), path);
    else {
      assert.ok(
        [...expected].some(([p, t]) => p.endsWith(`\\${orphan[1]}`) && t === text),
        path,
      );
    }
  }
  assert.ok(got.size + x.notExported.length >= expected.size, "nothing left out silently");
  if (!complete) return;
  assert.equal(x.marks, 1);
  assert.deepEqual(x.notExported, []);
  assert.deepEqual(got, expected);
  assert.ok(x.entries.some((e) => e.kind === "folder" && e.path === "MUSHclient\\worlds\\d6"));
}

for (const [unkindName, unkind] of UNKIND) {
  for (const [limitName, how] of LIMITS) {
    test(`export only, ${unkindName}, ${limitName}: listed, exported twice, shut down: not one byte written`, async () => {
      const { files, expected } = await base();
      const o = copyOrigin(files, unkind);
      const before = folderOf(o);
      const log = o.record();
      // the first meeting, then sessions with the figure known
      for (let session = 0; session < 3; session++) {
        const eo = await exportOnlyOn(limitHandles(o.env, LIMIT, how));
        const listed = await eo.list();
        assert.ok(listed.length <= expected.size);
        checkExport(await eo.exportAll(), expected, false);
        checkExport(await eo.exportAll(), expected, false);
        assert.deepEqual(
          (await eo.list()).map((f) => f.path),
          listed.map((f) => f.path),
        );
        await eo.shutdown();
        await new Promise((r) => setTimeout(r, 30)); // places freed late come back
      }
      assert.deepEqual(inFolder(log), [], "no change logged in the store's folder");
      assert.deepEqual(folderOf(o), before, "every file as it was");
      assert.equal(o.counts.open, 0);
    });
  }
}

test("export only, a script running between every call of the browser: an export asked mid-export waits its turn, both complete, nothing written", async () => {
  const { files, expected } = await base();
  let eo: ExportOnlyStorage | null = null;
  let asked = 0;
  const late: Array<ReturnType<ExportOnlyStorage["exportAll"]>> = [];
  const o = copyOrigin(files, {
    pause: () => {
      if (eo !== null && asked++ === 5) late.push(eo.exportAll());
    },
  });
  confirm(o);
  const before = folderOf(o);
  const log = o.record();
  eo = await exportOnlyOn(limitHandles(o.env, LIMIT));
  asked = 0;
  const x = await eo.exportZip();
  assert.ok(!isError(x));
  assert.equal(late.length, 1);
  checkExport(await late[0]!, expected);
  await eo.shutdown();
  assert.deepEqual(inFolder(log), []);
  assert.deepEqual(folderOf(o), before);
});

test("export only, abandoned between calls as a killed page leaves it: started again, every byte the same", async () => {
  const { files, expected } = await base();
  const o = copyOrigin(files);
  const before = folderOf(o);
  const log = o.record();
  for (const work of ["nothing", "list", "export"] as const) {
    const eo = await exportOnlyOn(limitHandles(o.env, LIMIT, { releaseMs: 20 }));
    if (work === "list") await eo.list();
    if (work === "export") checkExport(await eo.exportAll(), expected, false);
    // no shut-down: the page is gone (the fake has no lock to let go)
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.deepEqual(inFolder(log), []);
  assert.deepEqual(folderOf(o), before);
});

/**
 * `env` where file `name` cannot be opened (while `now` says so): refused as
 * Safari refuses at its limit; with `noGetFile`, it cannot be read without a
 * handle either.
 */
function neverOpens(
  env: OpfsEnvironment,
  name: string,
  now = () => true,
  noGetFile = false,
): OpfsEnvironment {
  const wrap = (d: DirectoryLike): DirectoryLike => ({
    getFileHandle: async (n, o) => {
      const fh = await d.getFileHandle(n, o);
      if (n !== name || !now()) return fh;
      const getFile = fh.getFile?.bind(fh);
      return {
        createSyncAccessHandle: () =>
          Promise.reject(named("InvalidStateError", "The object is in an invalid state.")),
        ...(noGetFile || getFile === undefined ? {} : { getFile }),
      };
    },
    getDirectoryHandle: async (n, o) => wrap(await d.getDirectoryHandle(n, o)),
    removeEntry: (n) => d.removeEntry(n),
    keys: () => d.keys(),
  });
  return { ...env, root: async () => wrap(await env.root()) };
}

for (const noGetFile of [false, true]) {
  test(`a file the browser refuses during an export: ${noGetFile ? "where it cannot be read without a handle either, named as left out with why, everything else in the export" : "read without a handle, checked against its header, exported and named as perhaps not the latest"}`, async () => {
    const { files, expected } = await base();
    const o = copyOrigin(files);
    confirm(o);
    const before = folderOf(o);
    // the backend file holding the last of the 120 files
    const dir = await storeFolder(o.root);
    let victim = "";
    for (const n of [...dir.files.keys()]
      .filter((x) => /^s\d+$/.test(x))
      .sort()
      .reverse()) {
      const b = dir.files.get(n)!.bytes();
      if (b.length > HEADER && str(b.subarray(HEADER)).startsWith("file ")) {
        victim = n;
        break;
      }
    }
    const text = str(dir.files.get(victim)!.bytes().subarray(HEADER));
    const path = [...expected].find(([, v]) => v === text)![0];
    // its header is read at start; then the browser refuses it a handle
    let refuse = false;
    const flaky = neverOpens(limitHandles(o.env, LIMIT), victim, () => refuse, noGetFile);
    const eo = await exportOnlyOn(flaky);
    refuse = true;
    const x = await eo.exportZip();
    assert.ok(!isError(x));
    if (isError(x)) return;
    if (noGetFile) {
      assert.deepEqual(
        x.notExported.map((n) => n.path),
        [path],
      );
      assert.match(x.notExported[0]!.reason, /^the browser refused to open it in this session/);
      assert.equal(x.files, expected.size - 1);
      assert.deepEqual(x.notLatest, []);
    } else {
      // in the zip, and named: read without a handle, it may not be the latest
      assert.deepEqual(x.notExported, []);
      assert.equal(x.files, expected.size);
      assert.deepEqual(
        x.notLatest.map((n) => n.path),
        [path],
      );
      assert.equal(
        x.notLatest[0]!.reason,
        "read without a handle: it may not hold the latest changes",
      );
    }
    await eo.shutdown();
    assert.deepEqual(folderOf(o), before);
  });
}

test("a header that cannot be read at all at start: named by the browser's file name", async () => {
  const { files } = await base();
  const o = copyOrigin(files);
  const before = folderOf(o);
  const eo = await exportOnlyOn(
    neverOpens(limitHandles(o.env, LIMIT), "s000003", () => true, true),
  );
  const x = await eo.exportAll();
  assert.ok(!isError(x));
  if (isError(x)) return;
  const named3 = x.notExported.filter((n) => n.path === "s000003");
  assert.equal(named3.length, 1);
  assert.match(named3[0]!.reason, /^WebMUSH could not read even its name/);
  await eo.shutdown();
  assert.deepEqual(folderOf(o), before);
});

/** A header of version 2, as a newer WebMUSH might write: magic right, version unknown. */
function newerHeader(): Uint8Array {
  const raw = new Uint8Array(HEADER);
  raw.set(
    encodeHeader({
      seq: 7,
      type: 1,
      opaque: false,
      uid: 99,
      parent: 0,
      ctime: 0,
      mtime: 0,
      name: "future.dat",
    }),
  );
  new DataView(raw.buffer).setUint32(4, 2, true);
  raw.set(raw.subarray(0, COPY), COPY);
  return raw;
}

test("a file of a newer version: the store does not open at all, on either backend, and nothing is touched", async () => {
  // the browser backend, every file held
  const { files } = await base();
  const o = copyOrigin(files);
  (await storeFolder(o.root)).file("s000002")!.data.write(newerHeader(), 0);
  const before = folderOf(o);
  const log = o.record();
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: o.env });
  assert.deepEqual(r, { kind: "failed", message: NEWER_STORE_SENTENCE });
  assert.deepEqual(
    log.filter((op) => !op.path.startsWith("webmush-store.probe-")),
    [],
    "not even the figure; only the first meeting's probe, made and removed beside the folder",
  );
  // where the browser limits handles too: refused before export only
  const r2 = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: limitHandles(o.env, LIMIT),
    },
  );
  assert.deepEqual(r2, { kind: "failed", message: NEWER_STORE_SENTENCE });
  assert.deepEqual(inFolder(log), []);
  assert.deepEqual(folderOf(o), before);
  assert.equal(o.counts.open, 0);
  // the memory backend: a newer file and a free spare both kept
  const mem = new MemoryBackend();
  const s = await Store.open(mem, [], { poolTarget: 2 });
  await s.shutdown();
  mem.files.get(1)!.truncate(0);
  mem.files.get(1)!.write(newerHeader(), 0);
  const snap = mem.snapshot();
  await assert.rejects(Store.open(mem, [], { poolTarget: 0 }), /newer than this WebMUSH reads/);
  assert.deepEqual(mem.snapshot(), snap);
  await assert.rejects(mem.delete(1), /holds an entry/);
});

test("the folder of a session that only reads throws on every write, and the backend after a shortage makes and removes nothing", async () => {
  const o = fakeOrigin();
  const dir = await storeFolder(o.root);
  dir.file("s000000")!.data.write(bytes("x"), 0);
  const log = o.record();
  const ro = readOnlyFolder(dir);
  await assert.rejects(ro.getFileHandle("new", { create: true }), ReadOnlySession);
  await assert.rejects(ro.getDirectoryHandle("sub", { create: true }), ReadOnlySession);
  await assert.rejects(ro.removeEntry("s000000"), ReadOnlySession);
  const h = await (await ro.getFileHandle("s000000", { create: false })).createSyncAccessHandle();
  assert.throws(() => h.write(bytes("y"), { at: 0 }), ReadOnlySession);
  assert.throws(() => h.truncate(0), ReadOnlySession);
  assert.throws(() => h.flush(), ReadOnlySession);
  const got = new Uint8Array(1);
  h.read(got, { at: 0 });
  assert.equal(str(got), "x");
  h.close();
  assert.deepEqual(log, []);
  // a backend that met a shortage at start
  const { files } = await base();
  const o2 = copyOrigin(files);
  const before = folderOf(o2);
  const backend = await openOpfsBackend(limitHandles(o2.env, LIMIT));
  await assert.rejects(backend.openAll(), /the browser refused a handle with \d+ held/);
  await assert.rejects(backend.create(9999), ReadOnlySession);
  await assert.rejects(backend.delete(0), /not held/);
  await backend.close();
  assert.deepEqual(folderOf(o2), before);
});
