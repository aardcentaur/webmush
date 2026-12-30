// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A session through the file worker, cut off at every change it made to the
// private file system: whatever start comes next finds every file as it was
// before the step that was cut or as it is after it, whether that start
// opens the files itself or goes through a file worker again.
//
// The session runs in two threads (remote-support.test.ts) with the
// stand-in logging every change. For each cut, the files are rebuilt from
// the first k changes (and with change k half applied, for a write).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "../api/storage.ts";
import { type FakeOp, type OriginFiles, replayOrigin } from "./fake-opfs.ts";
import { fileWorker } from "./remote-support.test.ts";
import { FREE_KEPT, startStorage } from "./start.ts";
import { bytes, ok, snapshot, write } from "./support.test.ts";

const D = "C:\\MUSHclient\\logs\\";
const EMPTY: OriginFiles = { files: new Map(), dirs: new Set() };
const REMOTE = {
  opfsOptions: { unlimited: true },
  store: { poolTarget: 0, maxSpare: FREE_KEPT },
} as const;

interface Step {
  readonly name: string;
  readonly run: (s: Storage) => void;
  /** A move: for a cut inside the step, the content is at the first path or at the second. */
  readonly keeps?: ReadonlyArray<readonly [string, string]>;
  /** Files written in place: not compared for a cut inside the step. */
  readonly opens?: readonly string[];
}

const STEPS: readonly Step[] = [
  {
    name: "ten new files",
    run: (s) => {
      for (let i = 0; i < 10; i++) write(s, `${D}f${i}.txt`, `file ${i} `.repeat(1 + (i % 4)));
    },
  },
  {
    name: "five whole-file saves",
    run: (s) => {
      for (let i = 0; i < 5; i++) write(s, `${D}f${i}.txt`, `saved ${i} `.repeat(6 - i));
    },
  },
  {
    name: "an append in place",
    opens: [`${D}f5.txt`],
    run: (s) => {
      const f = ok(s.open(`${D}f5.txt`, "ab"));
      ok(s.write(f, bytes("and more")));
      ok(s.close(f));
    },
  },
  {
    name: "a folder and two renames",
    keeps: [
      [`${D}f6.txt`, `${D}sub\\g6.txt`],
      [`${D}f7.txt`, `${D}f7b.txt`],
    ],
    run: (s) => {
      ok(s.mkdir(`${D}sub`));
      ok(s.rename(`${D}f6.txt`, `${D}sub\\g6.txt`));
      ok(s.rename(`${D}f7.txt`, `${D}f7b.txt`));
    },
  },
  {
    name: "two removals, then new files in the room they left",
    run: (s) => {
      ok(s.remove(`${D}f8.txt`));
      ok(s.remove(`${D}f9.txt`));
      for (let i = 0; i < 4; i++) write(s, `${D}n${i}.txt`, `new ${i}`);
    },
  },
  {
    name: "a file cut short in place",
    opens: [`${D}f1.txt`],
    run: (s) => {
      const f = ok(s.open(`${D}f1.txt`, "r+b"));
      ok(s.truncate(f, 3));
      ok(s.close(f));
    },
  },
  {
    name: "forty new files in one run",
    run: (s) => {
      for (let i = 0; i < 40; i++) write(s, `${D}burst${i}.txt`, `burst ${i}`);
    },
  },
];

interface Mark {
  /** Changes logged when the step had finished. */
  readonly end: number;
  readonly snap: Map<string, string>;
  readonly keeps: ReadonlyArray<readonly [string, string]>;
  readonly opens: ReadonlySet<string>;
}

/** What a start that opens the files itself finds, or the reason it did not start. */
async function plainStart(
  base: OriginFiles,
  log: readonly FakeOp[],
  k: number,
  torn: boolean,
): Promise<Map<string, string> | string> {
  const o = replayOrigin(base, log, k, torn);
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: o.env });
  if (r.kind !== "started") return r.kind;
  const snap = snapshot(r.storage);
  await r.storage.shutdown();
  return snap;
}

/** The same through a file worker that holds those files. */
async function remoteStart(
  base: OriginFiles,
  log: readonly FakeOp[],
  k: number,
): Promise<Map<string, string> | string> {
  const w = fileWorker({ origin: { base, log, k, torn: false } });
  try {
    const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: w.env, ...REMOTE });
    if (r.kind !== "started") return r.kind;
    const snap = snapshot(r.storage);
    await r.storage.shutdown();
    return snap;
  } finally {
    await w.end();
  }
}

async function record(): Promise<{ log: FakeOp[]; marks: Mark[] }> {
  const w = fileWorker({ record: true });
  try {
    // an empty file system shows the folders every store has
    const empty = await plainStart(EMPTY, [], 0, false);
    assert.ok(typeof empty !== "string", String(empty));
    const marks: Mark[] = [{ end: 0, snap: empty, keeps: [], opens: new Set() }];
    const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: w.env, ...REMOTE });
    if (r.kind !== "started") throw new Error(`the store did not start: ${r.kind}`);
    let log: FakeOp[] = [];
    const mark = async (step: Step | null) => {
      const report = await w.report();
      log = report.log;
      const snap = await plainStart(report.files, [], 0, false);
      assert.ok(typeof snap !== "string", `after ${step?.name ?? "the start"}: ${String(snap)}`);
      marks.push({
        end: log.length,
        snap,
        keeps: step?.keeps ?? [],
        opens: new Set((step?.opens ?? []).map((p) => p.toUpperCase())),
      });
    };
    await mark(null);
    for (const step of STEPS) {
      step.run(r.storage);
      await mark(step);
    }
    await r.storage.shutdown();
    return { log, marks };
  } finally {
    await w.end();
  }
}

function compare(
  k: number,
  got: Map<string, string>,
  before: Mark,
  after: Mark,
  exact: boolean,
): string[] {
  const failures: string[] = [];
  for (const p of new Set([...before.snap.keys(), ...after.snap.keys(), ...got.keys()])) {
    if (!exact && after.opens.has(p.toUpperCase())) continue;
    const g = got.get(p);
    if (g !== after.snap.get(p) && (exact || g !== before.snap.get(p))) {
      failures.push(`cut ${k}: ${p} is neither as before nor as after`);
    }
  }
  for (const [from, to] of exact ? [] : after.keeps) {
    const content = before.snap.get(from);
    if (got.get(from) !== content && got.get(to) !== content) {
      failures.push(`cut ${k}: the content of ${from} is at neither of its names`);
    }
  }
  return failures;
}

async function check(torn: boolean): Promise<{ points: number; failures: string[] }> {
  const { log, marks } = await record();
  const failures: string[] = [];
  let points = 0;
  for (let k = 0; k <= log.length; k++) {
    if (torn && (k === log.length || log[k]!.kind !== "write")) continue;
    points++;
    let i = marks.findIndex((m) => m.end >= k + (torn ? 1 : 0));
    if (i < 0) i = marks.length - 1;
    const after = marks[i]!;
    const exact = !torn && after.end === k;
    const before = exact ? after : marks[Math.max(0, i - 1)]!;
    const got = await plainStart(EMPTY, log, k, torn);
    if (typeof got === "string") {
      failures.push(`cut ${k}: the store did not start: ${got}`);
      continue;
    }
    failures.push(...compare(k, got, before, after, exact));
    // every ninth cut also through a file worker: it finds what the plain start found
    if (!torn && k % 9 === 0) {
      const remote = await remoteStart(EMPTY, log, k);
      if (typeof remote === "string") {
        failures.push(`cut ${k}: the store did not start through a file worker: ${remote}`);
      } else if (JSON.stringify([...remote]) !== JSON.stringify([...got])) {
        failures.push(`cut ${k}: a start through a file worker found other files`);
      }
    }
  }
  return { points, failures };
}

test("a session through the file worker, cut at every change: every file as before or as after", async () => {
  const { points, failures } = await check(false);
  assert.ok(points > 200, `only ${points} cuts`);
  assert.deepEqual(failures.slice(0, 10), []);
});

test("the same with the change at the cut half applied", async () => {
  const { points, failures } = await check(true);
  assert.ok(points > 100, `only ${points} cuts`);
  assert.deepEqual(failures.slice(0, 10), []);
});
