// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The replay harness.
//
// A scenario of file operations runs on a memory backend that logs every
// change it makes (create, write, truncate, delete of a backend file). Then,
// for every prefix of that log (every point where a killed tab could have
// stopped the worker), the backend's files are rebuilt as they would be, a
// new store is opened on them, and its whole visible tree is compared with
// what the scenario's operations had made:
//
//   - the store opens, and its repairs are only of the kinds it can prove;
//   - a cut between two operations gives exactly the tree after the first;
//   - a cut inside an operation gives, for every path, either its state
//     before or its state after that operation (a kill never
//     damages what was closed);
//   - paths open for writing at the cut are not compared (only what was
//     closed or committed is promised safe);
//   - a file that came with the client, moved, is at its old path or its
//     new one or both (the copy at the new path is made before the old path
//     is marked deleted), never at neither, and whole wherever it is;
//   - the record of default files names exactly the bundle's files the
//     reopened store does not serve from the bundle, with their hashes;
//   - the reopened store still works (a file written and read back).
//
// The same is done with the next write torn in half at each point, which a
// killed tab cannot do but a power loss could (nothing is promised for that).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleEntry, Storage } from "../api/storage.ts";
import { DEFAULTS_RECORD, hash64 } from "./defaults.ts";
import { isError } from "./errors.ts";
import { MemoryBackend, replay } from "./memory-backend.ts";
import { Store } from "./store.ts";
import { bytes, ok, read, snapshot, str, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";
const RECORD = L + DEFAULTS_RECORD;

const BUNDLE: BundleEntry[] = [
  { path: "lua\\a.lua", kind: "file", data: bytes("return 'a'") },
  { path: "lua\\b.lua", kind: "file", data: bytes("return 'b'") },
  { path: "lua\\sub\\c.lua", kind: "file", data: bytes("return 'c'") },
  { path: "lua\\sub\\deeper\\d.lua", kind: "file", data: bytes("return 'd'") },
  { path: "worlds\\plugins\\x.xml", kind: "file", data: bytes("<x/>") },
  { path: "docs\\readme.txt", kind: "file", data: bytes("read me") },
  { path: "fonts\\pack\\f1.ttf", kind: "file", data: bytes("font one") },
  { path: "fonts\\pack\\f2.ttf", kind: "file", data: bytes("font two") },
];

const OPTIONS = { poolTarget: 48 };

type Step = {
  name: string;
  run: (s: Storage, open: Set<string>) => void | Promise<void>;
  /** Paths the step opens and closes itself: not compared for a cut inside the step. */
  opens?: string[];
  /** A move: for a cut inside the step, the content is at the first path or at the second. */
  keeps?: Array<[string, string]>;
  /**
   * A move of a file that came with the client: for a cut inside the step,
   * its content is at the first path, the second, or both, never at
   * neither, and whole wherever it is.
   */
  copies?: Array<[string, string]>;
};

function scenario(): Step[] {
  const fds = new Map<string, number>();
  const openFor = (path: string, mode: string) => ({
    name: `open ${path} ${mode}`,
    run: (s: Storage, open: Set<string>) => {
      fds.set(path, ok(s.open(path, mode)));
      open.add(path.toUpperCase());
    },
  });
  const writeTo = (path: string, data: string) => ({
    name: `write ${path}`,
    run: (s: Storage) => {
      ok(s.write(fds.get(path)!, bytes(data)));
    },
  });
  const closeIt = (path: string) => ({
    name: `close ${path}`,
    run: (s: Storage, open: Set<string>) => {
      ok(s.close(fds.get(path)!));
      open.delete(path.toUpperCase());
    },
  });
  return [
    {
      name: "move a bundle folder inside folders only the bundle has",
      run: (s) => ok(s.rename(L + "fonts\\pack", L + "fonts\\pack2")),
      keeps: [
        [L + "fonts\\pack\\f1.ttf", L + "fonts\\pack2\\f1.ttf"],
        [L + "fonts\\pack\\f2.ttf", L + "fonts\\pack2\\f2.ttf"],
      ],
    },
    {
      name: "write one.txt",
      run: (s) => write(s, L + "logs\\one.txt", "first"),
      opens: [L + "logs\\one.txt"],
    },
    { name: "mkdir deep", run: (s) => ok(s.mkdir(L + "worlds\\plugins\\state\\deep")) },
    {
      name: "write s.lua",
      run: (s) => write(s, L + "worlds\\plugins\\state\\deep\\s.lua", "state"),
      opens: [L + "worlds\\plugins\\state\\deep\\s.lua"],
    },
    openFor(L + "logs\\big.txt", "wb"),
    writeTo(L + "logs\\big.txt", "B".repeat(5000)),
    writeTo(L + "logs\\big.txt", "C".repeat(3000)),
    closeIt(L + "logs\\big.txt"),
    {
      name: "rename one->uno",
      run: (s) => ok(s.rename(L + "logs\\one.txt", L + "logs\\uno.txt")),
      keeps: [[L + "logs\\one.txt", L + "logs\\uno.txt"]],
    },
    {
      name: "move folder deep",
      run: (s) => ok(s.rename(L + "worlds\\plugins\\state\\deep", L + "logs\\deep")),
      keeps: [[L + "worlds\\plugins\\state\\deep\\s.lua", L + "logs\\deep\\s.lua"]],
    },
    openFor(L + "lua\\a.lua", "r+b"),
    writeTo(L + "lua\\a.lua", "X"),
    closeIt(L + "lua\\a.lua"),
    { name: "remove bundle b.lua", run: (s) => ok(s.remove(L + "lua\\b.lua")) },
    { name: "remove copied a.lua", run: (s) => ok(s.remove(L + "lua\\a.lua")) },
    {
      name: "recreate a.lua",
      run: (s) => write(s, L + "lua\\a.lua", "again"),
      opens: [L + "lua\\a.lua"],
    },
    {
      name: "move bundle folder sub",
      run: (s) => ok(s.rename(L + "lua\\sub", L + "lua\\sub2")),
      keeps: [
        [L + "lua\\sub\\c.lua", L + "lua\\sub2\\c.lua"],
        [L + "lua\\sub\\deeper\\d.lua", L + "lua\\sub2\\deeper\\d.lua"],
      ],
    },
    { name: "remove sub2\\c.lua", run: (s) => ok(s.remove(L + "lua\\sub2\\c.lua")) },
    { name: "remove d.lua", run: (s) => ok(s.remove(L + "lua\\sub2\\deeper\\d.lua")) },
    { name: "rmdir deeper", run: (s) => ok(s.rmdir(L + "lua\\sub2\\deeper")) },
    { name: "rmdir sub2", run: (s) => ok(s.rmdir(L + "lua\\sub2")) },
    { name: "mkdir sub over its whiteout", run: (s) => ok(s.mkdir(L + "lua\\sub")) },
    openFor(L + "logs\\uno.txt:meta", "w"),
    writeTo(L + "logs\\uno.txt:meta", "stream data"),
    closeIt(L + "logs\\uno.txt:meta"),
    { name: "remove uno.txt and its stream", run: (s) => ok(s.remove(L + "logs\\uno.txt")) },
    {
      name: "sqlite pages",
      opens: [L + "worlds\\map.db"],
      run: (s) => {
        const db = ok(
          s.sqlite.open(L + "worlds\\map.db", {
            readWrite: true,
            create: true,
            exclusive: false,
            deleteOnClose: false,
          }),
        );
        ok(s.sqlite.lock(db, 1));
        ok(s.sqlite.lock(db, 2));
        ok(s.sqlite.write(db, new Uint8Array(4096).fill(1), 0));
        ok(s.sqlite.write(db, new Uint8Array(4096).fill(2), 4096));
        ok(s.sqlite.sync(db));
        ok(s.sqlite.lock(db, 4));
        ok(s.sqlite.truncate(db, 4096));
        ok(s.sqlite.unlock(db, 0));
        ok(s.sqlite.close(db));
      },
    },
    openFor(L + "logs\\deep\\s.lua", "w"),
    writeTo(L + "logs\\deep\\s.lua", "rewritten\n"),
    closeIt(L + "logs\\deep\\s.lua"),
    { name: "remove x.xml", run: (s) => ok(s.remove(L + "worlds\\plugins\\x.xml")) },
    {
      name: "case-only rename",
      run: (s) => ok(s.rename(L + "logs\\big.txt", L + "logs\\BIG.txt")),
      keeps: [[L + "logs\\big.txt", L + "logs\\BIG.txt"]],
    },
    {
      name: "move a bundle file",
      run: (s) => ok(s.rename(L + "docs\\readme.txt", L + "logs\\readme.txt")),
      copies: [[L + "docs\\readme.txt", L + "logs\\readme.txt"]],
    },
    { name: "rmdir bundle folder docs", run: (s) => ok(s.rmdir(L + "docs")) },
    {
      name: "move a bundle folder between folders only the bundle has",
      run: (s) => ok(s.rename(L + "fonts\\pack2", L + "names\\pack")),
      keeps: [
        [L + "fonts\\pack2\\f1.ttf", L + "names\\pack\\f1.ttf"],
        [L + "fonts\\pack2\\f2.ttf", L + "names\\pack\\f2.ttf"],
      ],
    },
    {
      name: "import two files",
      opens: [L + "worlds\\imp\\one.mcl", L + "worlds\\imp\\two.mcl"],
      run: async (s) => {
        const r = ok(
          await s.importEntries(L + "worlds", [
            { path: "imp\\one.mcl", kind: "file", data: bytes("<world/>") },
            { path: "imp\\two.mcl", kind: "file", data: bytes("<world2/>") },
          ]),
        );
        assert.equal(r.files, 2);
      },
    },
    {
      name: "delete-on-close temp",
      opens: [L + "logs\\tmp.bin"],
      run: (s) => {
        const f = ok(s.open(L + "logs\\tmp.bin", "wbD"));
        ok(s.write(f, bytes("gone")));
        ok(s.close(f));
      },
    },
  ];
}

interface Mark {
  readonly end: number;
  readonly snap: Map<string, string>;
  readonly open: Set<string>;
  /** Paths the step leading to this mark opened and closed within itself. */
  readonly inside: Set<string>;
  readonly keeps: Array<[string, string]>;
  readonly copies: Array<[string, string]>;
}

const PROVABLE = [
  "first header was never completed",
  "data left in a free slot",
  "was left under a deleted entry",
  "whiteout beside",
  // a whole-file save cut between its copy's header and freeing the old slot
  "left by a save that was cut short",
];

async function record(): Promise<{
  backend: MemoryBackend;
  base: ReturnType<MemoryBackend["snapshot"]>;
  marks: Mark[];
}> {
  const backend = new MemoryBackend();
  const store = await Store.open(backend, BUNDLE, OPTIONS);
  const base = backend.snapshot();
  backend.log = [];
  const open = new Set<string>();
  const marks: Mark[] = [
    { end: 0, snap: snapshot(store), open: new Set(), inside: new Set(), keeps: [], copies: [] },
  ];
  for (const step of scenario()) {
    await step.run(store, open);
    marks.push({
      end: backend.log.length,
      snap: snapshot(store),
      open: new Set(open),
      inside: new Set((step.opens ?? []).map((p) => p.toUpperCase())),
      keeps: step.keeps ?? [],
      copies: step.copies ?? [],
    });
  }
  return { backend, base, marks };
}

async function check(torn: boolean): Promise<{ points: number; failures: string[]; both: number }> {
  const { backend, base, marks } = await record();
  const log = backend.log!;
  const failures: string[] = [];
  let points = 0;
  let both = 0;
  for (let k = 0; k <= log.length; k++) {
    if (torn && (k === log.length || log[k]!.kind !== "write")) continue;
    points++;
    // the operation the cut falls in: marks[i - 1].end < k <= marks[i].end (or k + torn inside the next)
    let i = marks.findIndex((m) => m.end >= k + (torn ? 1 : 0));
    if (i < 0) i = marks.length - 1;
    const exact = !torn && marks[i]!.end === k;
    const after = marks[i]!;
    const before = exact ? after : marks[Math.max(0, i - 1)]!;
    let store: Store;
    try {
      store = await Store.open(replay(base, log, k, torn), BUNDLE, OPTIONS);
    } catch (e) {
      failures.push(`cut ${k}: the store did not open: ${String(e)}`);
      continue;
    }
    for (const r of store.repairs) {
      if (!PROVABLE.some((p) => r.includes(p))) failures.push(`cut ${k}: unexpected repair: ${r}`);
    }
    const got = snapshot(store);
    // The record of default files is checked against the tree below, not
    // against the scenario's own copies: the start's sweep rewrites it.
    const skip = new Set([
      ...before.open,
      ...after.open,
      ...(exact ? [] : after.inside),
      RECORD.toUpperCase(),
    ]);
    const hidden = BUNDLE.filter((e) => {
      const st = store.stat(L + e.path);
      return isError(st) || st.layer !== "bundle";
    })
      .map((e) => (L + e.path).toUpperCase())
      .sort();
    const recorded = [...store.defaultsRecord().keys()].sort();
    if (JSON.stringify(recorded) !== JSON.stringify(hidden)) {
      failures.push(
        `cut ${k}${torn ? " (torn)" : ""}: the record names ${JSON.stringify(
          recorded,
        )}, the hidden defaults are ${JSON.stringify(hidden)}`,
      );
    }
    const onDisk = store.readFile(RECORD);
    if (hidden.length > 0 && isError(onDisk)) failures.push(`cut ${k}: no record after the start`);
    if (!isError(onDisk) && onDisk.length > 0) {
      const files = (JSON.parse(str(onDisk)) as { files: Record<string, { hash: string }> }).files;
      if (JSON.stringify(Object.keys(files).sort()) !== JSON.stringify(recorded)) {
        failures.push(`cut ${k}: the record's file differs from the store's record`);
      }
      for (const e of BUNDLE) {
        const want = files[(L + e.path).toUpperCase()];
        if (want !== undefined && want.hash !== hash64(e.data!)) {
          failures.push(`cut ${k}: ${e.path} recorded with another default's hash`);
        }
      }
    }
    const paths = new Set([...before.snap.keys(), ...after.snap.keys(), ...got.keys()]);
    for (const p of paths) {
      if ([...skip].some((o) => p.toUpperCase() === o || p.toUpperCase().startsWith(o + ":"))) {
        continue;
      }
      const g = got.get(p);
      const ok1 = g === before.snap.get(p) || g === after.snap.get(p);
      if (!ok1) {
        failures.push(
          `cut ${k}${torn ? " (torn)" : ""} in step ${i}: ${p} is ${JSON.stringify(
            g?.slice(0, 40),
          )}, ` +
            `before ${JSON.stringify(before.snap.get(p)?.slice(0, 40))}, after ${JSON.stringify(
              after.snap.get(p)?.slice(0, 40),
            )}`,
        );
      }
    }
    // a move never loses its content: it is at the old path or the new one
    const find = (p: string) => [...got].find(([q]) => q.toUpperCase() === p.toUpperCase())?.[1];
    for (const [from, to] of exact ? [] : after.keeps) {
      const content = [...before.snap].find(([q]) => q.toUpperCase() === from.toUpperCase())?.[1];
      if (content === undefined) {
        failures.push(`cut ${k}: the harness found no ${from} before the move`);
      } else if (find(from) !== content && find(to) !== content) {
        failures.push(
          `cut ${k}${torn ? " (torn)" : ""} in step ${i}: ${from} moved to ${to} is in neither`,
        );
      }
    }
    // a moved file that came with the client: at one path or both, never
    // neither, whole wherever it is
    for (const [from, to] of exact ? [] : after.copies) {
      const content = [...before.snap].find(([q]) => q.toUpperCase() === from.toUpperCase())?.[1];
      const atFrom = find(from);
      const atTo = find(to);
      const where = `cut ${k}${torn ? " (torn)" : ""} in step ${i}: ${from} moved to ${to}`;
      if (content === undefined) {
        failures.push(`cut ${k}: the harness found no ${from} before the move`);
      } else if (atFrom === undefined && atTo === undefined) {
        failures.push(`${where} is at neither path`);
      } else if (atFrom !== undefined && atFrom !== content) {
        failures.push(`${where} is not whole at the old path`);
      } else if (atTo !== undefined && atTo !== content) {
        failures.push(`${where} is not whole at the new path`);
      } else if (atFrom !== undefined && atTo !== undefined) both++;
    }
    // the reopened store still works
    write(store, "C:\\MUSHclient\\logs\\after-reopen.txt", "works");
    if (read(store, "C:\\MUSHclient\\logs\\after-reopen.txt") !== "works") {
      failures.push(`cut ${k}: the reopened store cannot write`);
    }
    await store.shutdown();
  }
  return { points, failures, both };
}

test("replay: a killed tab at every point of the log leaves every closed file intact", async () => {
  const { points, failures, both } = await check(false);
  console.log(
    `replay: ${points} stopping points tried, ${failures.length} failures, ` +
      `${both} with a moved file of the client's at both paths`,
  );
  assert.deepEqual(failures.slice(0, 10), []);
  assert.ok(points > 100, `only ${points} points`);
});

test("replay: a write torn in half at every point (power loss; nothing is promised)", async () => {
  const { points, failures } = await check(true);
  console.log(`replay (torn writes): ${points} stopping points tried, ${failures.length} failures`);
  assert.deepEqual(failures.slice(0, 10), []);
});
