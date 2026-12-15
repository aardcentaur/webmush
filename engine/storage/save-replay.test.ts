// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Whole-file saves under a killed tab.
//
// Each case makes a store, saves one file with `writeFile` (or an import
// that replaces one), and logs every change the memory backend makes during
// the save. Then, for every prefix of that log (and with the next write torn
// in half), the files are rebuilt, a new store is opened on them and:
//
//   - the store opens, and repairs only what a kill can leave;
//   - the whole visible tree is exactly the tree before the save or exactly
//     the tree after it: the saved file holds its old bytes (or the file the
//     client shipped, or nothing) or its new bytes, never an empty or partial
//     file, and nothing else differs;
//   - once a cut shows the new file, no later cut shows the old one;
//   - a stream of the saved file is still there with its bytes;
//   - a file of the client's whose bytes are no longer the shipped ones is
//     never counted as the client's unchanged file (the record of default
//     files says it changed before its new bytes can show);
//   - a second start on what the first one left repairs nothing more.
//
// A last case cuts the start that repairs an interrupted save at every one
// of its own changes: the next start repairs it the same way.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleEntry } from "../api/storage.ts";
import { DEFAULTS_RECORD } from "./defaults.ts";
import { isError } from "./errors.ts";
import { MemoryBackend, type MemoryOp, replay } from "./memory-backend.ts";
import { Store, type StoreOptions } from "./store.ts";
import { bytes, ok, read, snapshot, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";
const RECORD = (L + DEFAULTS_RECORD).toUpperCase();

/** What a start may repair after a kill during a save. */
const ACCEPTED = [
  "first header was never completed",
  "data left in a free slot",
  "was left under a deleted entry",
  "whiteout beside",
  "left by a save that was cut short",
];

const SHIPPED: BundleEntry[] = [
  { path: "worlds\\given.mcl", kind: "file", data: bytes("<shipped world/>") },
  { path: "lua\\keep.lua", kind: "file", data: bytes("return 'keep'") },
];

/** A file of the client's copied into the player's files at start, as the client shipped it. */
const KEPT: BundleEntry[] = [
  { path: "worlds\\kept.mcl", kind: "file", data: bytes("<kept world/>"), keep: true },
];

interface Case {
  readonly name: string;
  readonly bundle?: readonly BundleEntry[];
  readonly options?: StoreOptions;
  readonly setup: (s: Store) => void | Promise<void>;
  readonly save: (s: Store) => void | Promise<void>;
  /** The saved file. */
  readonly target: string;
  /** A stream of the saved file, which must keep its bytes. */
  readonly stream?: string;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
}

/** The visible tree without the record of default files (the start's sweep rewrites it). */
function tree(s: Store): Map<string, string> {
  const out = new Map<string, string>();
  for (const [p, v] of snapshot(s)) if (p.toUpperCase() !== RECORD) out.set(p, v);
  return out;
}

function same(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

function show(m: Map<string, string>, path: string): string {
  const v = [...m].find(([k]) => k.toUpperCase() === path.toUpperCase())?.[1];
  return v === undefined ? "absent" : JSON.stringify(v.slice(0, 24)) + ` (${v.length} bytes)`;
}

interface Recorded {
  readonly base: Map<number, import("./memory-backend.ts").MemFile>;
  readonly log: MemoryOp[];
  readonly before: Map<string, string>;
  readonly after: Map<string, string>;
  readonly streamBytes: string | null;
}

async function recordSave(c: Case): Promise<Recorded> {
  const backend = new MemoryBackend();
  const store = await Store.open(backend, c.bundle ?? [], { poolTarget: 16, ...c.options });
  await c.setup(store);
  await settle();
  const before = tree(store);
  const streamBytes = c.stream === undefined ? null : read(store, c.stream);
  const base = backend.snapshot();
  backend.log = [];
  await c.save(store);
  const log = backend.log.slice();
  backend.log = null;
  const after = tree(store);
  await settle();
  await store.shutdown();
  return { base, log, before, after, streamBytes };
}

async function checkCase(
  c: Case,
  torn: boolean,
): Promise<{ points: number; failures: string[]; interrupted: number }> {
  const r = await recordSave(c);
  const failures: string[] = [];
  let points = 0;
  let interrupted = 0;
  let seenNew = false;
  assert.ok(!same(r.before, r.after), `${c.name}: the save changed nothing`);
  for (let k = 0; k <= r.log.length; k++) {
    if (torn && (k === r.log.length || r.log[k]!.kind !== "write")) continue;
    points++;
    const at = `${c.name}: cut ${k}${torn ? " (torn)" : ""} of ${r.log.length}`;
    const backend = replay(r.base, r.log, k, torn);
    let s: Store;
    try {
      s = await Store.open(backend, c.bundle ?? [], { poolTarget: 16, ...c.options });
    } catch (e) {
      failures.push(`${at}: the store did not open: ${String(e)}`);
      continue;
    }
    for (const line of s.repairs) {
      if (!ACCEPTED.some((p) => line.includes(p))) {
        failures.push(`${at}: unexpected repair: ${line}`);
      }
      if (line.includes("left by a save that was cut short")) interrupted++;
    }
    for (const b of c.bundle ?? []) {
      if (b.kind !== "file") continue;
      const now = s.readFile(L + b.path);
      const st = s.stat(L + b.path);
      if (!isError(now) && !isError(st)) {
        const shipped = String.fromCharCode(...b.data!);
        if (String.fromCharCode(...now) !== shipped && st.origin === "default") {
          failures.push(`${at}: ${b.path} has changed but counts as the client's unchanged file`);
        }
      }
    }
    const got = tree(s);
    const isOld = same(got, r.before);
    const isNew = same(got, r.after);
    if (!isOld && !isNew) {
      failures.push(
        `${at}: ${c.target} is ${show(got, c.target)}; before ${show(r.before, c.target)}, ` +
          `after ${show(r.after, c.target)}`,
      );
    }
    if (!torn) {
      if (isNew && !isOld) seenNew = true;
      else if (isOld && !isNew && seenNew) failures.push(`${at}: the old file came back`);
    }
    if (c.stream !== undefined) {
      const sb = s.readFile(c.stream);
      const got2 = sb instanceof Uint8Array ? String.fromCharCode(...sb) : "<missing>";
      if (got2 !== r.streamBytes) failures.push(`${at}: the stream ${c.stream} is ${got2}`);
    }
    write(s, L + "logs\\after.txt", "works");
    if (read(s, L + "logs\\after.txt") !== "works") failures.push(`${at}: cannot write after`);
    ok(s.remove(L + "logs\\after.txt"));
    await s.shutdown();
    const again = await Store.open(backend, c.bundle ?? [], { poolTarget: 16, ...c.options });
    if (again.repairs.length > 0) {
      failures.push(`${at}: a second start repaired again: ${again.repairs.join("; ")}`);
    }
    if (!same(tree(again), got)) failures.push(`${at}: a second start shows another tree`);
    await again.shutdown();
  }
  return { points, failures, interrupted };
}

const OLD = "o".repeat(3000);
const NEW = "n".repeat(5000);

let clockNow = 1_000_000_000_000;

const CASES: Case[] = [
  {
    name: "replacing one of the player's files",
    setup: (s) => {
      write(s, L + "worlds\\mine.mcl", OLD);
      write(s, L + "worlds\\other.mcl", "other");
    },
    save: (s) => ok(s.writeFile(L + "worlds\\mine.mcl", bytes(NEW))),
    target: L + "worlds\\mine.mcl",
  },
  {
    name: "replacing a file with fewer bytes",
    setup: (s) => write(s, L + "worlds\\mine.mcl", OLD),
    save: (s) => ok(s.writeFile(L + "worlds\\mine.mcl", bytes("short"))),
    target: L + "worlds\\mine.mcl",
  },
  {
    name: "replacing a file with nothing",
    setup: (s) => write(s, L + "worlds\\mine.mcl", OLD),
    save: (s) => ok(s.writeFile(L + "worlds\\mine.mcl", new Uint8Array(0))),
    target: L + "worlds\\mine.mcl",
  },
  {
    name: "a first save over a file that came with the client",
    bundle: SHIPPED,
    setup: () => {},
    save: (s) => ok(s.writeFile(L + "worlds\\given.mcl", bytes(NEW))),
    target: L + "worlds\\given.mcl",
  },
  {
    name: "a save over a deleted file that came with the client",
    bundle: SHIPPED,
    setup: (s) => ok(s.remove(L + "worlds\\given.mcl")),
    save: (s) => ok(s.writeFile(L + "worlds\\given.mcl", bytes(NEW))),
    target: L + "worlds\\given.mcl",
  },
  {
    name: "a save over the player's copy of a file the client keeps as the player's",
    bundle: KEPT,
    setup: () => {},
    save: (s) => ok(s.writeFile(L + "worlds\\kept.mcl", bytes(NEW))),
    target: L + "worlds\\kept.mcl",
  },
  {
    name: "an import over the player's copy of a file the client keeps as the player's",
    bundle: KEPT,
    setup: () => {},
    save: async (s) => {
      const r = ok(
        await s.importEntries(
          L + "worlds",
          [{ path: "kept.mcl", kind: "file", data: bytes(NEW) }],
          { replace: true },
        ),
      );
      assert.equal(r.files, 1);
    },
    target: L + "worlds\\kept.mcl",
  },
  {
    name: "a save of a new file",
    setup: (s) => write(s, L + "worlds\\other.mcl", "other"),
    save: (s) => ok(s.writeFile(L + "worlds\\new.mcl", bytes(NEW))),
    target: L + "worlds\\new.mcl",
  },
  {
    name: "an import that replaces a file",
    setup: (s) => {
      ok(s.mkdir(L + "worlds\\imp"));
      write(s, L + "worlds\\imp\\one.mcl", OLD);
    },
    save: async (s) => {
      const r = ok(
        await s.importEntries(
          L + "worlds",
          [{ path: "imp\\one.mcl", kind: "file", data: bytes(NEW), modifiedMs: 1000 }],
          { replace: true },
        ),
      );
      assert.equal(r.files, 1);
    },
    target: L + "worlds\\imp\\one.mcl",
  },
  {
    name: "replacing a file that has a stream",
    setup: (s) => {
      write(s, L + "worlds\\mine.mcl", OLD);
      write(s, L + "worlds\\mine.mcl:meta", "stream bytes");
    },
    save: (s) => ok(s.writeFile(L + "worlds\\mine.mcl", bytes(NEW))),
    target: L + "worlds\\mine.mcl",
    stream: L + "worlds\\mine.mcl:meta",
  },
  {
    name: "replacing a file after the clock went backwards",
    options: { now: () => (clockNow -= 1000) },
    setup: (s) => write(s, L + "worlds\\mine.mcl", OLD),
    save: (s) => ok(s.writeFile(L + "worlds\\mine.mcl", bytes(NEW))),
    target: L + "worlds\\mine.mcl",
  },
];

for (const torn of [false, true]) {
  for (const c of CASES) {
    const kind = torn ? "a write torn in half at every write" : "a killed tab at every change";
    test(`whole-file save, ${c.name}: ${kind} leaves the old file or the new one`, async () => {
      const { points, failures, interrupted } = await checkCase(c, torn);
      console.log(
        `${c.name}${torn ? " (torn)" : ""}: ${points} points, ${interrupted} interrupted ` +
          `saves repaired, ${failures.length} failures`,
      );
      assert.deepEqual(failures.slice(0, 8), []);
      assert.ok(points > 0);
    });
  }
}

test("whole-file save: a kill at every change of the start that repairs an interrupted save leaves the new file, repaired the same way", async () => {
  const c = CASES[0]!;
  const r = await recordSave(c);
  let found = 0;
  let points = 0;
  const failures: string[] = [];
  for (let k = 0; k <= r.log.length; k++) {
    for (const torn of [false, true]) {
      if (torn && (k === r.log.length || r.log[k]!.kind !== "write")) continue;
      // the files a kill left, and the start that repairs them, logged
      const left = replay(r.base, r.log, k, torn);
      const base2 = left.snapshot();
      left.log = [];
      const first = await Store.open(left, [], { poolTarget: 16 });
      const interrupted = first.repairs.some((l) =>
        l.includes("left by a save that was cut short"),
      );
      const rlog = left.log.slice();
      left.log = null;
      await first.shutdown();
      if (!interrupted) continue;
      found++;
      for (let j = 0; j <= rlog.length; j++) {
        for (const torn2 of [false, true]) {
          if (torn2 && (j === rlog.length || rlog[j]!.kind !== "write")) continue;
          points++;
          const at = `cut ${k}${torn ? " (torn)" : ""}, start cut ${j}${torn2 ? " (torn)" : ""}`;
          const s = await Store.open(replay(base2, rlog, j, torn2), [], { poolTarget: 16 });
          for (const line of s.repairs) {
            if (!ACCEPTED.some((p) => line.includes(p))) {
              failures.push(`${at}: unexpected repair: ${line}`);
            }
          }
          if (!same(tree(s), r.after)) {
            failures.push(`${at}: ${c.target} is ${show(tree(s), c.target)}, not the new file`);
          }
          await s.shutdown();
        }
      }
    }
  }
  console.log(`interrupted saves found: ${found}; start cut at ${points} points`);
  assert.ok(found > 0, "no cut of a save left an interrupted save for a start to repair");
  assert.deepEqual(failures.slice(0, 8), []);
});
