// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A killed page at every change the browser backend makes, where the
// browser limits the files open at once (40 here, the way Safari limits
// them), and a write torn in half at every write.
//
// Two sessions are recorded on the private file system in memory, every
// change to its files logged:
//
// - a normal session at the budget: the limit met while preparing room
//   (spare files let go of, the browser refusing their removal), files made
//   until the budget refuses one, a creation the browser refuses for want
//   of places, an import and one past the budget, SQLite's journals within
//   their own places and beyond them in the player's budget, bundle files
//   deleted until the marks' share is taken, a rename, a rewrite and a
//   deletion, the shut-down. For every prefix of the log the files are
//   rebuilt as the killed page left them; the store must open on them under
//   the same limit and, opened where nothing limits handles, hold every file
//   wholly as before or wholly as after the step the cut fell in.
//
// And the starts that probe: those that meet the browser's refusal (the
// first meeting with the limit, and a later one with the figure known,
// refused on a probe beside the folder) change nothing in the store's
// folder, so there is no write of the store's to cut; the record and the
// probe files beside it are cut at every change, and the next start opens
// every file whatever the cut left. A start whose figure is too low opens
// every file past it after probes and raises the figure: cut at every
// change, every file is whole, the record holds the old figure or the new
// one and never less, and the next start is normal.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleEntry } from "../api/storage.ts";
import { EMFILE, isError } from "./errors.ts";
import {
  copyOrigin,
  type FakeOp,
  fakeOrigin,
  type OriginFiles,
  originFiles,
  replayOrigin,
} from "./fake-opfs.ts";
import {
  decodeRecords,
  encodeRecord,
  limitFileName,
  limitHandles,
  SAFARI_MEASURED,
} from "./handle-limit.ts";
import { openOpfsBackend } from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, err, ok, snapshot, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";
const LIMIT = 40;
// Every file keeps a slot of its own, so that the session runs at the budget.
const OPTIONS = { poolTarget: 8, packs: false };
/** A closed handle's place comes back this late in the recorded session. */
const RELEASE_MS = 5;
/** Places another page holds in the recorded session. */
let taken = 0;
const BUNDLE: BundleEntry[] = Array.from({ length: 6 }, (_, i) => ({
  path: `lua\\b${i}.lua`,
  kind: "file" as const,
  data: bytes(`-- bundle ${i}`),
}));

// Each pause outlasts RELEASE_MS, so the session is the same however fast the machine runs.
async function betweenRuns(store: Store): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, RELEASE_MS + 1));
    await store.prepare(0);
  }
}

/** What a browser without the limit finds in `files`: every path and its bytes. */
async function contents(
  files: OriginFiles,
  bundle: readonly BundleEntry[] = BUNDLE,
): Promise<Map<string, string>> {
  const o = copyOrigin(files, {}, "AnotherBrowser/1.0");
  const s = await Store.open(await openOpfsBackend(o.env), bundle, OPTIONS);
  const snap = snapshot(s);
  await s.shutdown();
  return snap;
}

const JOURNAL = { readWrite: true, create: true, exclusive: false, deleteOnClose: false };

interface Step {
  readonly name: string;
  readonly run: (s: Store) => Promise<void>;
  /** A move: for a cut inside the step, the content is at the first path or at the second. */
  readonly keeps?: Array<[string, string]>;
  /**
   * Files the step opens for writing and closes itself: not compared for a
   * cut inside the step (only what was closed is promised whole).
   */
  readonly opens?: string[];
}

function steps(): Step[] {
  return [
    {
      name: "the limit met while preparing room",
      run: async (s) => {
        assert.equal(err(await s.prepare(100)).errno, EMFILE);
        await betweenRuns(s);
      },
    },
    {
      name: "files made until the budget refuses one",
      opens: Array.from({ length: 30 }, (_, i) => `${L}new${i}.txt`),
      run: async (s) => {
        for (let i = 0; i < 30; i++) {
          const r = s.writeFile(`${L}new${i}.txt`, bytes(`new ${i}`));
          if (r !== undefined && r.errno === EMFILE) break;
          if (r !== undefined) await betweenRuns(s);
        }
      },
    },
    {
      name: "deletions, and a creation the browser refuses for want of places",
      opens: [`${L}more.txt`],
      run: async (s) => {
        for (const i of [0, 1, 2, 3, 4, 5]) s.remove(`${L}f${i}.txt`);
        await betweenRuns(s);
        taken = LIMIT;
        s.writeFile(`${L}more.txt`, bytes("more"));
        await betweenRuns(s);
        taken = 0;
        await betweenRuns(s);
      },
    },
    {
      name: "an import, and one past the budget",
      run: async (s) => {
        ok(
          await s.importEntries(`${L}imp`, [
            { path: "one.txt", kind: "file", data: bytes("one") },
            { path: "two.txt", kind: "file", data: bytes("two") },
          ]),
        );
        const many = Array.from({ length: 60 }, (_, i) => ({
          path: `m${i}.txt`,
          kind: "file" as const,
          data: bytes("m"),
        }));
        assert.ok(isError(await s.importEntries(`${L}many`, many)));
        await betweenRuns(s);
      },
    },
    {
      name: "SQLite's journals in their places and beyond them",
      opens: Array.from({ length: 6 }, (_, i) => `${L}db${i}.db-journal`),
      run: async (s) => {
        // databases' journals kept on disk (a persistent journal mode)
        for (let i = 0; i < 6; i++) {
          const j = s.sqlite.open(`${L}db${i}.db-journal`, JOURNAL);
          if (isError(j)) break;
          ok(s.sqlite.write(j, bytes(`journal ${i}`), 0));
          ok(s.sqlite.close(j));
          await betweenRuns(s);
        }
      },
    },
    {
      name: "bundle files deleted until the marks' share is taken",
      run: async (s) => {
        for (let i = 0; i < BUNDLE.length; i++) {
          s.remove(`${L}lua\\b${i}.lua`);
          await betweenRuns(s);
        }
      },
    },
    {
      name: "rename and rewrite",
      keeps: [[`${L}imp\\one.txt`, `${L}imp\\uno.txt`]],
      opens: [`${L}imp\\two.txt`],
      run: async (s) => {
        ok(s.rename(`${L}imp\\one.txt`, `${L}imp\\uno.txt`));
        write(s, `${L}imp\\two.txt`, "two, rewritten");
        await betweenRuns(s);
      },
    },
    { name: "shut down", run: (s) => s.shutdown() },
  ];
}

let logged = false;

interface Mark {
  readonly end: number;
  readonly snap: Map<string, string>;
  readonly keeps: Array<[string, string]>;
  readonly opens: Set<string>;
}

async function record(): Promise<{ base: OriginFiles; log: FakeOp[]; marks: Mark[] }> {
  // a store of 10 files and 6 databases made where nothing limits handles
  const o = fakeOrigin();
  const s0 = await Store.open(await openOpfsBackend(o.env), BUNDLE, OPTIONS);
  ok(await s0.prepare(32));
  for (let i = 0; i < 10; i++) write(s0, `${L}f${i}.txt`, `file ${i} `.repeat(1 + (i % 5)));
  for (let i = 0; i < 6; i++) write(s0, `${L}db${i}.db`, `database ${i}`);
  await s0.shutdown();
  const base = originFiles(o.root);
  const log = o.record();
  const marks: Mark[] = [{ end: 0, snap: await contents(base), keeps: [], opens: new Set() }];
  const s = await Store.open(
    await openOpfsBackend(
      limitHandles(o.env, LIMIT, {
        removeAtLimit: "refused",
        releaseMs: RELEASE_MS,
        taken: () => taken,
      }),
    ),
    BUNDLE,
    OPTIONS,
  );
  await betweenRuns(s);
  marks.push({
    end: log.length,
    snap: await contents(originFiles(o.root)),
    keeps: [],
    opens: new Set(),
  });
  for (const step of steps()) {
    await step.run(s);
    marks.push({
      end: log.length,
      snap: await contents(originFiles(o.root)),
      keeps: step.keeps ?? [],
      opens: new Set((step.opens ?? []).map((p) => p.toUpperCase())),
    });
  }
  o.stopRecording();
  const names = ["open", ...steps().map((x) => x.name)];
  const per = marks.slice(1).map((m, i) => {
    const ops = log.slice(marks[i]!.end, m.end);
    const n = (kind: FakeOp["kind"]) => ops.filter((op) => op.kind === kind).length;
    const limitFile = ops.filter((op) => op.path.endsWith("handle-limit.json")).length;
    return (
      `${names[i]}: ${n("create")} made, ${n("remove")} removed, ${n("write")} writes, ` +
      `${n("truncate")} truncations, ${limitFile} on the remembered figure`
    );
  });
  if (!logged) console.log(`limit replay steps:\n  ${per.join("\n  ")}`);
  logged = true;
  return { base, log, marks };
}

async function check(torn: boolean): Promise<{ points: number; failures: string[] }> {
  const { base, log, marks } = await record();
  const failures: string[] = [];
  let points = 0;
  for (let k = 0; k <= log.length; k++) {
    if (torn && (k === log.length || log[k]!.kind !== "write")) continue;
    points++;
    let i = marks.findIndex((m) => m.end >= k + (torn ? 1 : 0));
    if (i < 0) i = marks.length - 1;
    const exact = !torn && marks[i]!.end === k;
    const after = marks[i]!;
    const before = exact ? after : marks[Math.max(0, i - 1)]!;
    const o = replayOrigin(base, log, k, torn);
    // under the same limit: it opens normally
    const r = await startStorage(
      { backend: "browser", bundle: BUNDLE },
      {
        opfs: limitHandles(o.env, LIMIT),
        store: OPTIONS,
      },
    );
    // Spare files whose removal the browser refused at its limit (an unkind
    // answer: Safari removed a file with no handle at its limit) stay on
    // disk; where they leave more backend files than the limit, nothing at
    // start removes them, and the store is open only to be copied out.
    const slots = [...(o.root.dirs.get("webmush-store")?.files.keys() ?? [])].filter((n) =>
      /^s\d{6,}$/.test(n),
    ).length;
    if (r.kind === "exportOnly" && slots > LIMIT) {
      await r.storage.shutdown();
    } else if (r.kind !== "started") {
      failures.push(`cut ${k}: the store did not open normally under the limit: ${r.kind}`);
      continue;
    } else {
      await r.storage.shutdown();
    }
    // where nothing limits handles: every file as before or as after
    let got: Map<string, string>;
    try {
      got = await contents(originFiles(o.root));
    } catch (e) {
      failures.push(`cut ${k}: the store did not open: ${String(e)}`);
      continue;
    }
    const paths = new Set([...before.snap.keys(), ...after.snap.keys(), ...got.keys()]);
    for (const p of paths) {
      if (!exact && after.opens.has(p.toUpperCase())) continue;
      const g = got.get(p);
      if (g !== before.snap.get(p) && g !== after.snap.get(p)) {
        failures.push(
          `cut ${k}${torn ? " (torn)" : ""} in step ${i}: ${p} is ${JSON.stringify(
            g?.slice(0, 30),
          )}, before ${JSON.stringify(before.snap.get(p)?.slice(0, 30))}, after ${JSON.stringify(
            after.snap.get(p)?.slice(0, 30),
          )}`,
        );
      }
    }
    for (const [from, to] of exact ? [] : after.keeps) {
      const content = before.snap.get(from);
      if (content !== undefined && got.get(from) !== content && got.get(to) !== content) {
        failures.push(`cut ${k}: ${from} moved to ${to} is in neither`);
      }
    }
  }
  return { points, failures };
}

test("replay at the budget under a limit of 40: a killed page at every change of the browser's files leaves every file whole", async () => {
  const { points, failures } = await check(false);
  console.log(`limit replay: ${points} stopping points tried, ${failures.length} failures`);
  assert.deepEqual(failures.slice(0, 10), []);
  assert.ok(points > 90, `only ${points} points`);
});

test("replay at the budget under a limit of 40: a write torn in half at every write", async () => {
  const { points, failures } = await check(true);
  console.log(
    `limit replay (torn writes): ${points} stopping points tried, ${failures.length} failures`,
  );
  assert.deepEqual(failures.slice(0, 10), []);
});

/** Whether a logged change is in the store's folder (not the figure's file or a probe beside it). */
const inFolder = (op: FakeOp) => op.path.startsWith("webmush-store/");

/** A store of 60 files made where nothing limits handles. */
async function tooLarge(): Promise<ReturnType<typeof fakeOrigin>> {
  const o = fakeOrigin();
  const s0 = await Store.open(await openOpfsBackend(o.env), [], OPTIONS);
  ok(await s0.prepare(64));
  for (let i = 0; i < 60; i++) write(s0, `${L}f${i}.txt`, `file ${i} `.repeat(1 + (i % 5)));
  await s0.shutdown();
  return o;
}

for (const [what, sessions] of [
  ["the first meeting with the limit", 0],
  ["a later start, the figure known", 1],
] as const) {
  test(`a start that meets the browser's refusal (${what}): no change in the store's folder to cut at; the figure's file cut at every change; the next start opens every file`, async () => {
    const o = await tooLarge();
    for (let i = 0; i < sessions; i++) {
      const r = await startStorage(
        { backend: "browser", bundle: [] },
        {
          opfs: limitHandles(o.env, LIMIT, SAFARI_MEASURED),
        },
      );
      if (r.kind === "exportOnly") await r.storage.shutdown();
    }
    const base = originFiles(o.root);
    const old = await contents(base, []);
    const log = o.record();
    const env = limitHandles(o.env, LIMIT, SAFARI_MEASURED);
    const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
    assert.equal(r.kind, "exportOnly");
    if (r.kind === "exportOnly") {
      ok(await r.storage.exportAll());
      await r.storage.shutdown();
    }
    o.stopRecording();
    assert.ok(env.refusals() > 0);
    if (sessions > 0) {
      const own = env.refusedPaths().filter((p) => p.startsWith("webmush-store/"));
      assert.deepEqual(own, [], "only probes refused once the figure is known");
    }
    assert.deepEqual(log.filter(inFolder), [], "the start wrote nothing in the store's folder");
    assert.ok(log.length > 0, "the figure was written beside the folder");
    const failures: string[] = [];
    for (let k = 0; k <= log.length; k++) {
      for (const torn of [false, true]) {
        if (torn && (k === log.length || log[k]!.kind !== "write")) continue;
        const replayed = replayOrigin(base, log, k, torn);
        // every file where it was, whatever the cut left of the figure
        const got = await contents(originFiles(replayed.root), []);
        if (got.size !== old.size || [...old].some(([p, v]) => got.get(p) !== v)) {
          failures.push(`cut ${k}${torn ? " (torn)" : ""}: the store is not as it was`);
        }
        // and the next start under the limit is open only to be copied out, never failed
        const next = await startStorage(
          { backend: "browser", bundle: [] },
          {
            opfs: limitHandles(replayed.env, LIMIT, SAFARI_MEASURED),
          },
        );
        if (next.kind !== "exportOnly") failures.push(`cut ${k}: the next start was ${next.kind}`);
        else await next.storage.shutdown();
      }
    }
    console.log(
      `refusing start (${what}): ${log.length} changes, all beside the folder; ${failures.length} failures`,
    );
    assert.deepEqual(failures.slice(0, 10), []);
  });
}

test("a start whose figure is too low: past it each file after a probe, then the figure tested and raised; a killed page at every change and a torn write at every write leave every file whole, the figure never lower, and the next start normal", async () => {
  const o = await tooLarge();
  const recordFile = () => o.root.files.get(limitFileName("webmush-store"));
  o.root
    .file(limitFileName("webmush-store"))!
    .data.write(
      encodeRecord(new Map(), "TestBrowser/1.0", { figure: 30, refused: [], empties: [] }, 0),
      0,
    );
  const base = originFiles(o.root);
  const old = await contents(base, []);
  const log = o.record();
  const env = limitHandles(o.env, 100, SAFARI_MEASURED);
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
  assert.equal(r.kind, "started");
  if (r.kind === "started") await r.storage.shutdown();
  o.stopRecording();
  const figureOf = (bytes: Uint8Array | undefined) =>
    bytes === undefined ? null : (decodeRecords(bytes).get("TestBrowser/1.0")?.figure ?? null);
  assert.equal(figureOf(recordFile()!.bytes()), 100, "raised to what the browser allowed");
  assert.deepEqual(
    env.refusedPaths().filter((p) => p.startsWith("webmush-store/")),
    [],
  );
  const probes = log.filter((op) => op.path.includes(".probe-"));
  assert.ok(probes.length > 0, "probes beside the folder");
  const failures: string[] = [];
  let points = 0;
  for (let k = 0; k <= log.length; k++) {
    for (const torn of [false, true]) {
      if (torn && (k === log.length || log[k]!.kind !== "write")) continue;
      points++;
      const replayed = replayOrigin(base, log, k, torn);
      const f = figureOf(replayed.root.files.get(limitFileName("webmush-store"))?.bytes());
      // a record cut short reads as nothing remembered: the start meets the
      // limit afresh (a first meeting); otherwise the old figure or the new
      if (f !== null && f !== 30 && f !== 100) failures.push(`cut ${k}: figure ${f}`);
      const got = await contents(originFiles(replayed.root), []);
      if (got.size !== old.size || [...old].some(([p, v]) => got.get(p) !== v)) {
        failures.push(`cut ${k}${torn ? " (torn)" : ""}: the store is not as it was`);
      }
      const next = await startStorage(
        { backend: "browser", bundle: [] },
        {
          opfs: limitHandles(replayed.env, 100, SAFARI_MEASURED),
        },
      );
      if (next.kind !== "started") failures.push(`cut ${k}: the next start was ${next.kind}`);
      else await next.storage.shutdown();
    }
  }
  const inside = log.filter(inFolder).length;
  console.log(
    `figure raised at start: ${log.length} changes (${probes.length} on probes, ${inside} in the ` +
      `store's folder by the normal session), ${points} cuts, ${failures.length} failures`,
  );
  assert.deepEqual(failures.slice(0, 10), []);
});
