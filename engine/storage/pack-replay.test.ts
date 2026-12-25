// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The replay harness over a store that keeps a pack (pack.ts).
//
// A session runs on a private file system in memory, under a limit on
// handles, that logs every change it makes to the browser's files: a store
// whose files are all in slots is opened and packs them, files of the pack
// are deleted, written over, renamed and moved, an import goes into the
// pack, and more files are written until the store repacks between runs.
// Then, for every prefix of that log (every point where a killed page could
// have stopped), the files are rebuilt as they would be and a store is
// started on them:
//
//   - it starts normally, and holds one pack file at most beside the one in
//     use;
//   - a cut between two steps gives exactly the tree after the first;
//   - a cut inside a step gives, for every path, its state before the step
//     or after it, so no file is ever lost;
//   - the small files an import brings are all there or none is;
//   - the store started there starts again to the same tree.
//
// The same is done with the next write torn in half at each point, which a
// killed page cannot do but a power loss could.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleEntry } from "../api/storage.ts";
import {
  type FakeOp,
  type FakeOrigin,
  fakeOrigin,
  type OriginFiles,
  originFiles,
  replayOrigin,
} from "./fake-opfs.ts";
import { encodeRecord, limitFileName, limitHandles } from "./handle-limit.ts";
import { HEADER, newestHeader, T_POINTER } from "./header.ts";
import { openOpfsBackend } from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, ok, read, snapshot, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";
const UA = "TestBrowser/1.0";
const LIMIT = 40;
/** The record of default files changes with the session: it is not compared. */
const SKIP = new Set([(L + "webmush\\defaults.json").toUpperCase(), (L + "webmush").toUpperCase()]);

const BUNDLE: BundleEntry[] = [
  { path: "lua\\a.lua", kind: "file", data: bytes("return 'a'") },
  { path: "lua\\b.lua", kind: "file", data: bytes("return 'b'") },
  { path: "worlds\\plugins\\x.xml", kind: "file", data: bytes("<x/>") },
];

/** The files the import brings: 40 small ones, a database, and one over a packed file. */
function imported(): BundleEntry[] {
  return [
    { path: "MUSHclient\\pack\\new", kind: "folder", modifiedMs: 700 },
    ...Array.from({ length: 40 }, (_, i) => ({
      path: `MUSHclient\\pack\\new\\n${i}.txt`,
      kind: "file" as const,
      data: bytes(`new ${i} `.repeat(1 + (i % 7))),
      modifiedMs: 700 + i,
    })),
    { path: "MUSHclient\\pack\\new\\data.db", kind: "file", data: bytes("SQLite format 3\0 db") },
    { path: "MUSHclient\\own\\f5.txt", kind: "file", data: bytes("f5, imported"), modifiedMs: 800 },
    { path: "MUSHclient\\own\\f0.txt", kind: "file", data: bytes("f0, back"), modifiedMs: 800 },
  ];
}

async function betweenRuns(store: Store): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await store.prepare(0);
  }
}

interface Step {
  readonly name: string;
  readonly run: (s: Store) => void | Promise<void>;
}

function steps(): Step[] {
  return [
    { name: "delete a packed file", run: (s) => ok(s.remove(L + "own\\f0.txt")) },
    { name: "write over a packed file", run: (s) => write(s, L + "own\\f1.txt", "f1, changed") },
    {
      name: "rename a packed file",
      run: (s) => ok(s.rename(L + "own\\f2.txt", L + "own\\renamed.txt")),
    },
    { name: "move a packed folder", run: (s) => ok(s.rename(L + "own\\sub", L + "moved")) },
    { name: "remove an empty packed folder", run: (s) => ok(s.rmdir(L + "own\\empty")) },
    { name: "make it again", run: (s) => ok(s.mkdir(L + "own\\empty")) },
    {
      name: "import",
      run: async (s) => {
        const r = ok(await s.importEntries("C:\\", imported(), { replace: true }));
        assert.deepEqual([r.files, r.folders, r.failed], [43, 1, []]);
      },
    },
    {
      name: "write twenty files, a few at a time",
      run: async (s) => {
        for (let i = 0; i < 20; i++) {
          const r = s.writeFile(`${L}logs\\late${i}.txt`, bytes(`late ${i}`));
          if (r === undefined) continue;
          assert.equal(r.errno, 28, r.detail);
          await betweenRuns(s);
          i--;
        }
      },
    },
    { name: "delete an imported file", run: (s) => ok(s.remove(L + "pack\\new\\n3.txt")) },
    {
      name: "write ten more files",
      run: async (s) => {
        for (let i = 0; i < 10; i++) {
          const r = s.writeFile(`${L}logs\\last${i}.txt`, bytes(`last ${i}`));
          if (r === undefined) continue;
          assert.equal(r.errno, 28, r.detail);
          await betweenRuns(s);
          i--;
        }
      },
    },
  ];
}

interface Mark {
  readonly name: string;
  readonly end: number;
  readonly snap: Map<string, string>;
}

interface Recorded {
  readonly base: OriginFiles;
  readonly log: FakeOp[];
  readonly marks: Mark[];
  /** The backend file that holds the pointer. */
  readonly pointer: string;
}

function remember(o: FakeOrigin): void {
  const f = o.root.file(limitFileName("webmush-store"))!;
  f.data.truncate(0);
  f.data.write(encodeRecord(new Map(), UA, { figure: LIMIT, refused: [], empties: [] }, 0), 0);
}

let recorded: Promise<Recorded> | null = null;

/** The recorded session. */
function record(): Promise<Recorded> {
  recorded ??= (async () => {
    // a store whose files are all in slots: 18 small files, a folder moved
    // over a deleted one, a file of the client's changed and one deleted
    const o = fakeOrigin();
    remember(o);
    const s0 = await Store.open(await openOpfsBackend(limitHandles(o.env, LIMIT)), BUNDLE, {
      poolTarget: 8,
      packs: false,
    });
    ok(await s0.prepare(8));
    ok(s0.mkdir(L + "own"));
    ok(s0.mkdir(L + "own\\sub"));
    ok(s0.mkdir(L + "own\\empty"));
    for (let i = 0; i < 18; i++) {
      const path = i < 12 ? `${L}own\\f${i}.txt` : `${L}own\\sub\\g${i}.txt`;
      const r = s0.writeFile(path, bytes(`file ${i} `.repeat(1 + (i % 5))));
      if (r === undefined) continue;
      await betweenRuns(s0);
      i--;
    }
    await betweenRuns(s0);
    write(s0, L + "lua\\a.lua", "return 'a, changed'");
    ok(s0.remove(L + "lua\\b.lua"));
    const start = snapshot(s0, SKIP);
    await s0.shutdown();
    const base = originFiles(o.root);
    const log = o.record();
    const marks: Mark[] = [{ name: "before", end: 0, snap: start }];
    const s = await Store.open(await openOpfsBackend(limitHandles(o.env, LIMIT)), BUNDLE, {
      poolTarget: 8,
    });
    await betweenRuns(s);
    marks.push({ name: "open", end: log.length, snap: snapshot(s, SKIP) });
    assert.deepEqual(marks[1]!.snap, start, "packing changes nothing a script can see");
    for (const step of steps()) {
      await step.run(s);
      await betweenRuns(s);
      marks.push({ name: step.name, end: log.length, snap: snapshot(s, SKIP) });
    }
    const u = await s.usage();
    assert.ok(u.ownFiles <= 15, `${u.ownFiles} entries in slots at the end`);
    await s.shutdown();
    o.stopRecording();
    let pointer = "";
    for (const [path, raw] of originFiles(o.root).files) {
      const h = raw.length >= HEADER ? newestHeader(raw) : null;
      if (h !== null && h.type === T_POINTER) pointer = path;
    }
    assert.notEqual(pointer, "");
    const packs = log.filter((op) => op.kind === "create" && /\/p\d+$/.test(op.path)).length;
    console.log(
      `pack replay: ${log.length} changes, ${packs} packs written, pointer in ${pointer}`,
    );
    return { base, log, marks, pointer };
  })();
  return recorded;
}

/** Starts a store on `o` under the limit. */
async function started(o: FakeOrigin, bundle: readonly BundleEntry[] = BUNDLE) {
  const r = await startStorage(
    { backend: "browser", bundle },
    { opfs: limitHandles(o.env, LIMIT), store: { poolTarget: 8 } },
  );
  assert.equal(r.kind, "started", JSON.stringify(r).slice(0, 300));
  if (r.kind !== "started") throw new Error("not started");
  return r;
}

async function check(torn: boolean): Promise<{ points: number; failures: string[] }> {
  const { base, log, marks } = await record();
  const failures: string[] = [];
  const news = imported()
    .filter((e) => e.kind === "file" && /\\n\d+\.txt$/.test(e.path))
    .map((e) => "C:\\" + e.path);
  let points = 0;
  for (let k = 0; k <= log.length; k++) {
    if (torn && (k === log.length || log[k]!.kind !== "write")) continue;
    points++;
    let i = marks.findIndex((m) => m.end >= k + (torn ? 1 : 0));
    if (i < 0) i = marks.length - 1;
    const exact = !torn && marks[i]!.end === k;
    const after = marks[i]!;
    const before = exact ? after : marks[Math.max(0, i - 1)]!;
    const where = `${torn ? "torn at" : "cut at"} ${k} (${after.name})`;
    const o = replayOrigin(base, log, k, torn);
    let snap: Map<string, string>;
    try {
      const r = await started(o);
      snap = snapshot(r.storage, SKIP);
      // the store works on
      write(r.storage, L + "logs\\probe.txt", "probe");
      assert.equal(read(r.storage, L + "logs\\probe.txt"), "probe");
      ok(r.storage.remove(L + "logs\\probe.txt"));
      await r.storage.shutdown();
    } catch (e) {
      failures.push(`${where}: ${String(e).slice(0, 200)}`);
      continue;
    }
    for (const path of new Set([...before.snap.keys(), ...after.snap.keys(), ...snap.keys()])) {
      const got = snap.get(path);
      if (got !== before.snap.get(path) && got !== after.snap.get(path)) {
        failures.push(
          `${where}: ${path} is ${JSON.stringify(got)?.slice(0, 40)}, was ` +
            `${JSON.stringify(before.snap.get(path))?.slice(0, 40)}, to be ` +
            `${JSON.stringify(after.snap.get(path))?.slice(0, 40)}`,
        );
      }
    }
    if (after.name === "import" && !exact) {
      const there = news.filter((p) => snap.has(p)).length;
      if (there !== 0 && there !== news.length) {
        failures.push(`${where}: ${there} of the import's ${news.length} small files are there`);
      }
    }
    const packs = [...o.root.dir("webmush-store").files.keys()].filter((n) => /^p\d+$/.test(n));
    if (packs.length > 1) failures.push(`${where}: pack files ${packs.join(", ")} after the start`);
    // a second start gives the same tree
    try {
      const again = await started(o);
      const second = snapshot(again.storage, SKIP);
      await again.storage.shutdown();
      assert.deepEqual(second, snap);
    } catch (e) {
      failures.push(`${where}: the second start: ${String(e).slice(0, 200)}`);
    }
  }
  return { points, failures };
}

test("replay with a pack: a killed page at every change of the browser's files leaves every file whole", async () => {
  const { points, failures } = await check(false);
  assert.ok(points > 200, `${points} points`);
  assert.deepEqual(failures.slice(0, 10), [], `${failures.length} failures`);
});

test("replay with a pack: a write torn in half at every write", async () => {
  const { points, failures } = await check(true);
  assert.ok(points > 100, `${points} points`);
  assert.deepEqual(failures.slice(0, 10), [], `${failures.length} failures`);
});

test("a kill straight after a pack is put in use: the deletion mark it made unnecessary is freed at the next start, so a file a newer client brings there shows", async () => {
  const { base, log, marks, pointer } = await record();
  // the import's pack leaves out the marks over packed files: the pointer's write puts it in use
  const from = marks.find((m) => m.name === "make it again")!.end;
  const to = marks.find((m) => m.name === "import")!.end;
  let k = -1;
  for (let i = from; i < to; i++) {
    const op = log[i]!;
    if (op.kind === "write" && op.path === pointer) k = i + 1;
  }
  assert.ok(k > 0, "the import wrote the pointer");
  const newer: BundleEntry[] = [
    ...BUNDLE,
    { path: "own\\f2.txt", kind: "file", data: bytes("the client's f2") },
  ];
  const o = replayOrigin(base, log, k);
  const r = await started(o, newer);
  // own\f2.txt was renamed away: its mark hid the packed file, and must not hide the client's
  assert.equal(read(r.storage, L + "own\\f2.txt"), "the client's f2");
  assert.equal(ok(r.storage.stat(L + "own\\f2.txt")).origin, "default");
  assert.equal(read(r.storage, L + "own\\renamed.txt"), "file 2 file 2 file 2 ");
  await r.storage.shutdown();
  // without the newer client nothing is there
  const plain = await started(replayOrigin(base, log, k));
  assert.equal(snapshot(plain.storage, SKIP).has(L + "own\\f2.txt"), false);
  await plain.storage.shutdown();
});
