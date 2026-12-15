// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A killed page at every point of SQLite's work in write-ahead mode.
//
// Real SQLite, through the VM host, works on a database in write-ahead mode
// on a memory backend that logs every change it makes: the switch into the
// mode, small and large transactions (one larger than the page cache, so it
// spills into the log before it commits), automatic checkpoints every 16
// pages and the log started over after them, a checkpoint that truncates
// the log, a second connection writing, and the last close (a checkpoint
// and the log removed). Then, for every prefix of the backend's log (every
// point where a killed page could have stopped the worker), the backend's
// files are rebuilt as they would be, a new store is opened on them and a
// connection with fresh shared memory opens the database:
//
//   - the store opens, with only the repairs it can prove;
//   - SQLite opens the database, and its integrity check says "ok";
//   - the rows are exactly those of the last transaction that had returned
//     before the cut, or of the one in progress at the cut (it may have
//     reached its commit point);
//   - the database can still be written.
//
// The same with the next write torn in half, which a killed page cannot do
// but a power loss could (nothing is promised for that; it is reported).

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadVmHost } from "../vm-host/host.ts";
import { MemoryBackend, replay } from "./memory-backend.ts";
import { Db, swappableStore } from "./sqlite-support.test.ts";
import { Store } from "./store.ts";

const OPTIONS = { poolTarget: 48 };
const P = "C:\\MUSHclient\\worlds\\plugins\\state\\map.db";
const PROVABLE = [
  "first header was never completed",
  "data left in a free slot",
  "was left under a deleted entry",
  "whiteout beside",
];

/** The rows, summarised: key, length and the first bytes of every value. */
function content(d: Db): string {
  if (d.one("SELECT count(*) FROM sqlite_master WHERE name = 't'") !== "1") return "no table";
  return d.one(
    "SELECT count(*) || ';' || ifnull(group_concat(k || ':' || length(v) || ':' || hex(substr(v, 1, 3)), ','), '') FROM (SELECT * FROM t ORDER BY k)",
  )!;
}

interface Mark {
  readonly end: number;
  readonly state: string;
  readonly step: string;
}

async function record() {
  const backend = new MemoryBackend();
  const store = await Store.open(backend, [], OPTIONS);
  const swap = swappableStore(store);
  const host = await loadVmHost({ storage: swap.storage });
  const base = backend.snapshot();
  backend.log = [];
  const marks: Mark[] = [{ end: 0, state: "no table", step: "start" }];
  const a = Db.open(host.sqlite, P);
  const step = (d: Db, sql: string) => {
    d.run(sql);
    marks.push({ end: backend.log!.length, state: content(a), step: sql.slice(0, 60) });
  };
  step(a, "PRAGMA journal_mode=WAL");
  a.run("PRAGMA wal_autocheckpoint=16; PRAGMA cache_size=30");
  step(a, "CREATE TABLE t (k INTEGER PRIMARY KEY, v)");
  for (let i = 1; i <= 40; i++) {
    if (i === 12) {
      step(
        a,
        `BEGIN; WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 300)
         INSERT INTO t (v) SELECT printf('big%04d', n) || zeroblob(1000) FROM c; COMMIT`,
      );
    } else if (i % 7 === 0) {
      step(a, `DELETE FROM t WHERE k % 9 = ${i % 9}`);
    } else if (i % 5 === 0) {
      step(a, `UPDATE t SET v = printf('upd%02d', ${i}) || zeroblob(${i * 37}) WHERE k % 5 = 0`);
    } else {
      step(
        a,
        `INSERT INTO t (v) VALUES (printf('row%02d', ${i}) || zeroblob(${(i * 131) % 3000}))`,
      );
    }
  }
  step(a, "PRAGMA wal_checkpoint(TRUNCATE)");
  const b = Db.open(host.sqlite, P);
  step(b, "INSERT INTO t (v) VALUES ('second connection')");
  step(a, "INSERT INTO t (v) VALUES ('first again')");
  assert.equal(b.close(), 0);
  assert.equal(a.close(), 0);
  marks.push({ end: backend.log.length, state: marks.at(-1)!.state, step: "close" });
  assert.equal(host.openFiles, 0);
  return { backend, base, marks, host, swap };
}

async function check(torn: boolean) {
  const { backend, base, marks, host, swap } = await record();
  const log = backend.log!;
  const failures: string[] = [];
  let points = 0;
  let recovered = 0;
  const writes = log.filter((o) => o.kind === "write").length;
  for (let k = 0; k <= log.length; k++) {
    if (torn && (k === log.length || log[k]!.kind !== "write")) continue;
    points++;
    // the last step that had returned at the cut, and the one in progress
    let i = 0;
    while (i + 1 < marks.length && marks[i + 1]!.end <= k) i++;
    const allowed = new Set([marks[i]!.state, marks[Math.min(i + 1, marks.length - 1)]!.state]);
    let store: Store;
    try {
      store = await Store.open(replay(base, log, k, torn), [], OPTIONS);
    } catch (e) {
      failures.push(`cut ${k}: the store did not open: ${String(e)}`);
      continue;
    }
    for (const r of store.repairs) {
      if (!PROVABLE.some((p) => r.includes(p))) failures.push(`cut ${k}: unexpected repair: ${r}`);
    }
    swap.set(store);
    const wal = store.stat(P + "-wal");
    if (!("errno" in wal) && wal.size > 0) recovered++;
    try {
      const d = Db.open(host.sqlite, P);
      try {
        const integrity = d.one("PRAGMA integrity_check");
        const got = content(d);
        if (integrity !== "ok") failures.push(`cut ${k}: integrity ${integrity}`);
        if (!allowed.has(got)) {
          failures.push(
            `cut ${k} during "${marks[i + 1]?.step}": rows ${got.slice(0, 60)}, expected ${[
              ...allowed,
            ]
              .map((s) => s.slice(0, 60))
              .join(" or ")}`,
          );
        }
        if (got !== "no table") d.run("INSERT INTO t (v) VALUES ('after the cut')");
      } finally {
        d.close();
      }
    } catch (e) {
      failures.push(`cut ${k}${torn ? " (torn)" : ""}: ${String(e)}`);
    }
    if (host.openFiles !== 0) failures.push(`cut ${k}: ${host.openFiles} files left open`);
    await store.shutdown();
  }
  return { points, recovered, writes, ops: log.length, failures };
}

test("write-ahead mode: a killed page at every point of the backend's log leaves a sound database with every returned commit", async () => {
  const { points, recovered, writes, ops, failures } = await check(false);
  console.log(
    `write-ahead replay: ${points} stopping points tried (${ops} backend changes, ${writes} writes; ` +
      `${recovered} with a log to recover from), ${failures.length} failures`,
  );
  assert.ok(recovered > points / 2, `a log to recover from at only ${recovered} points`);
  assert.deepEqual(failures.slice(0, 10), []);
  assert.ok(points > 500, `only ${points} points`);
});

test("write-ahead mode: a write torn in half at every point (power loss; nothing is promised)", async () => {
  const { points, failures } = await check(true);
  console.log(
    `write-ahead replay (torn writes): ${points} stopping points tried, ${failures.length} failures`,
  );
  for (const f of failures.slice(0, 5)) console.log(`  ${f}`);
  assert.deepEqual(failures.slice(0, 10), []);
});
