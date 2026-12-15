// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// SQLite's C interface on the host (`VmHost.sqlite`), on the production
// module: every call, the error paths, 64-bit row ids, column types, text as
// stored bytes, two databases at once, the expression depth of each column
// of the limits table, a stop during a long statement (from a world function
// inside a Lua run, and from another thread while no Lua runs), handles that
// the host does not hold, and a dead module.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import type { SqliteCalls, VmEngineColumn } from "../api/vm.ts";
import { loadVmHost, loadVmHostWith, VmDeadError } from "./host.ts";
import { LIMITS } from "./limits.ts";
import { b, bindStandIns, PROBE_FACTORY, show, t, UA, values } from "./testing.test.ts";

const OK = 0,
  ERROR = 1,
  BUSY = 5,
  READONLY = 8,
  INTERRUPT = 9,
  CANTOPEN = 14;
const CONSTRAINT = 19,
  MISUSE = 21,
  ROW = 100,
  DONE = 101;
const INTEGER = 1,
  FLOAT = 2,
  TEXT = 3,
  BLOB = 4,
  NULL = 5;
const RO = 1,
  RW = 2,
  CREATE = 4;
const ENDLESS =
  "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";

const hex = (u: Uint8Array | null): string =>
  u === null ? "null" : Array.from(u, (x) => x.toString(16).padStart(2, "0")).join(" ");

function openDb(sql: SqliteCalls, name = ":memory:", flags = RW | CREATE): number {
  const o = sql.open(b(name), flags);
  assert.equal(o.rc, OK, t(sql.errmsg(o.db)));
  return o.db;
}

test("every call: open, exec, prepare, step, the column readers, reset, finalize, close", async () => {
  const h = await loadVmHost();
  const q = h.sqlite;
  const db = openDb(q);
  assert.equal(
    q.exec(
      db,
      b(
        "CREATE TABLE t (k INTEGER PRIMARY KEY, i, r, s, x, n); INSERT INTO t VALUES (1, 42, 2.5, 'x', X'00ff', NULL); INSERT INTO t (i) VALUES (-7)",
      ),
    ),
    OK,
  );
  assert.equal(q.changes(db), 1);
  assert.equal(q.totalChanges(db), 2);
  assert.equal(q.lastInsertRowid(db), 2n);
  const p = q.prepare(db, b("SELECT i, r, s, x, n, 1.0 AS one, 1 AS uno FROM t ORDER BY k"));
  assert.equal(p.rc, OK);
  assert.notEqual(p.stmt, 0);
  const s = p.stmt;
  assert.equal(q.columnCount(s), 7);
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6].map((i) => t(q.columnName(s, i)!)),
    ["i", "r", "s", "x", "n", "one", "uno"],
  );
  assert.equal(q.columnName(s, 7), null);
  assert.equal(q.step(s), ROW);
  // an integer and a real are told apart, also when the real is whole
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6].map((i) => q.columnType(s, i)),
    [INTEGER, FLOAT, TEXT, BLOB, NULL, FLOAT, INTEGER],
  );
  assert.equal(q.columnInt(s, 0), 42);
  assert.equal(q.columnDouble(s, 1), 2.5);
  assert.equal(q.columnInt(s, 1), 2);
  assert.equal(t(q.columnText(s, 2)!), "x");
  assert.equal(hex(q.columnText(s, 3)), "00 ff");
  assert.equal(q.columnText(s, 4), null);
  assert.equal(q.step(s), ROW);
  assert.equal(q.columnInt(s, 0), -7);
  assert.equal(q.step(s), DONE);
  assert.equal(q.reset(s), OK);
  assert.equal(q.step(s), ROW);
  assert.equal(q.finalize(s), OK);
  assert.equal(q.errcode(db), OK);
  assert.equal(t(q.errmsg(db)), "not an error");
  // SQL holding no statement: OK and no statement
  assert.deepEqual(q.prepare(db, b("  -- nothing")), { rc: OK, stmt: 0 });
  // only the first statement is prepared; SQL ends at its first zero byte
  const two = q.prepare(db, b("SELECT 1; SELECT 2"));
  assert.equal(q.step(two.stmt), ROW);
  assert.equal(q.columnInt(two.stmt, 0), 1);
  assert.equal(q.finalize(two.stmt), OK);
  assert.equal(q.exec(db, b("CREATE TABLE z (v)\0 this is never read")), OK);
  assert.equal(q.close(db), OK);
  assert.deepEqual(h.sqliteService.held, { connections: 0, statements: 0 });
});

test("text comes back as the bytes SQLite holds: zero bytes and invalid UTF-8 included", async () => {
  const q = (await loadVmHost()).sqlite;
  const db = openDb(q);
  const s = q.prepare(
    db,
    b(
      "SELECT 'a' || char(0) || 'b', CAST(X'ff41c3' AS TEXT), CAST(X'e282ac' AS TEXT), CAST(X'' AS TEXT)",
    ),
  ).stmt;
  assert.equal(q.step(s), ROW);
  assert.equal(hex(q.columnText(s, 0)), "61 00 62");
  assert.equal(hex(q.columnText(s, 1)), "ff 41 c3");
  assert.equal(hex(q.columnText(s, 2)), "e2 82 ac");
  assert.equal(hex(q.columnText(s, 3)), "");
  q.finalize(s);
  q.close(db);
});

test("row ids beyond 2^53 come back exactly, as bigint; columnInt is the low 32 bits", async () => {
  const q = (await loadVmHost()).sqlite;
  const db = openDb(q);
  q.exec(db, b("CREATE TABLE t (k INTEGER PRIMARY KEY, v)"));
  for (const k of [9007199254740993n, 9223372036854775807n, -9223372036854775808n]) {
    assert.equal(q.exec(db, b(`INSERT INTO t VALUES (${k}, 1)`)), OK);
    assert.equal(q.lastInsertRowid(db), k);
  }
  const s = q.prepare(db, b("SELECT k FROM t WHERE k = 9007199254740993")).stmt;
  assert.equal(q.step(s), ROW);
  assert.equal(q.columnType(s, 0), INTEGER);
  assert.equal(t(q.columnText(s, 0)!), "9007199254740993");
  assert.equal(q.columnInt(s, 0), 1);
  assert.equal(q.columnDouble(s, 0), 9007199254740992);
  q.finalize(s);
  q.close(db);
});

test("error paths: a constraint from step, a missing file without create, a read-only open", async () => {
  const q = (await loadVmHost()).sqlite;
  const db = openDb(q);
  q.exec(db, b("CREATE TABLE t (k UNIQUE); INSERT INTO t VALUES (1)"));
  const s = q.prepare(db, b("INSERT INTO t VALUES (1)")).stmt;
  assert.equal(q.step(s), CONSTRAINT);
  assert.equal(q.errcode(db), CONSTRAINT);
  assert.equal(t(q.errmsg(db)), "UNIQUE constraint failed: t.k");
  assert.equal(q.finalize(s), CONSTRAINT);
  assert.equal(q.exec(db, b("INSERT INTO t VALUES (1)")), CONSTRAINT);
  const bad = q.prepare(db, b("SELEC 1"));
  assert.deepEqual(bad, { rc: ERROR, stmt: 0 });
  assert.equal(t(q.errmsg(db)), 'near "SELEC": syntax error');
  q.close(db);

  const missing = q.open(b("missing.db"), RW);
  assert.equal(missing.rc, CANTOPEN);
  assert.notEqual(missing.db, 0, "a connection to close, as in C");
  assert.equal(t(q.errmsg(missing.db)), "unable to open database file");
  assert.equal(q.close(missing.db), OK);

  const w = openDb(q, "ro.db");
  q.exec(w, b("CREATE TABLE t (v); INSERT INTO t VALUES (1)"));
  q.close(w);
  const r = openDb(q, "ro.db", RO);
  assert.equal(q.exec(r, b("INSERT INTO t VALUES (2)")), READONLY);
  assert.equal(t(q.errmsg(r)), "attempt to write a readonly database");
  const c = q.prepare(r, b("SELECT count(*) FROM t")).stmt;
  assert.equal(q.step(c), ROW);
  assert.equal(q.columnInt(c, 0), 1);
  // close refuses while a statement is open, and the handle stays good
  assert.equal(q.close(r), BUSY);
  assert.equal(q.finalize(c), OK);
  assert.equal(q.close(r), OK);
});

test("two databases at once", async () => {
  const q = (await loadVmHost()).sqlite;
  const a = openDb(q, "a.db"),
    c = openDb(q, "c.db");
  q.exec(a, b("CREATE TABLE t (v); INSERT INTO t VALUES (1), (2), (3)"));
  q.exec(c, b("CREATE TABLE t (v); INSERT INTO t VALUES ('x'), ('y')"));
  const sa = q.prepare(a, b("SELECT v FROM t ORDER BY v")).stmt;
  const sc = q.prepare(c, b("SELECT v FROM t ORDER BY v")).stmt;
  const seen: string[] = [];
  for (let i = 0; i < 3; i++) {
    const ra = q.step(sa),
      rc = q.step(sc);
    seen.push(
      `${ra === ROW ? q.columnInt(sa, 0) : ra}/${rc === ROW ? t(q.columnText(sc, 0)!) : rc}`,
    );
  }
  assert.deepEqual(seen, ["1/x", "2/y", `3/${DONE}`]);
  assert.equal(q.exec(a, b("INSERT INTO t VALUES (4)")), OK);
  assert.equal(q.totalChanges(a), 4);
  assert.equal(q.totalChanges(c), 2);
  q.finalize(sa);
  q.finalize(sc);
  assert.equal(q.close(a), OK);
  assert.equal(q.close(c), OK);
});

const COLUMNS: VmEngineColumn[] = ["chromium", "firefox", "other"];
for (const column of COLUMNS) {
  test(`${column} column: the expression depth of the limits table applies`, async () => {
    const h = await loadVmHost({ userAgent: UA[column] });
    const d = LIMITS[column].sqliteExpressionDepth;
    assert.equal(h.limits.sqliteExpressionDepth, d);
    const q = h.sqlite;
    const db = openDb(q);
    const nest = (n: number) => b(`SELECT ${"abs(".repeat(n)}1${")".repeat(n)}`);
    assert.equal(q.exec(db, nest(d - 1)), OK);
    assert.equal(q.exec(db, nest(d)), ERROR);
    assert.equal(t(q.errmsg(db)), `Expression tree is too large (maximum depth ${d})`);
    q.close(db);
  });
}

test("handles: 0 as SQLite takes NULL; handles not held are refused without reaching the module", async () => {
  const h = await loadVmHost();
  const q = h.sqlite;
  assert.equal(q.close(0), OK);
  assert.equal(q.finalize(0), OK);
  assert.equal(q.reset(0), OK);
  assert.equal(q.columnCount(0), 0);
  assert.equal(q.step(0), MISUSE);
  assert.deepEqual(q.prepare(0, b("SELECT 1")), { rc: MISUSE, stmt: 0 });
  const db = openDb(q);
  const s = q.prepare(db, b("SELECT 1")).stmt;
  assert.equal(q.finalize(s), OK);
  // a finalized statement
  assert.equal(q.step(s), MISUSE);
  assert.equal(q.finalize(s), MISUSE);
  assert.equal(q.columnType(s, 0), NULL);
  assert.equal(q.columnText(s, 0), null);
  assert.equal(q.close(db), OK);
  // a closed connection
  assert.equal(q.close(db), MISUSE);
  assert.equal(q.exec(db, b("SELECT 1")), MISUSE);
  assert.equal(q.errcode(db), MISUSE);
  assert.equal(t(q.errmsg(db)), "bad parameter or other API misuse");
  assert.equal(q.changes(db), 0);
  assert.equal(q.lastInsertRowid(db), 0n);
  // another host's handles mean nothing here, and are never reissued
  const other = (await loadVmHost()).sqlite;
  const o = openDb(other);
  assert.equal(q.exec(o, b("SELECT 1")), MISUSE);
  const mine = openDb(q);
  assert.notEqual(mine, o);
  assert.equal(other.exec(mine, b("SELECT 1")), MISUSE);
});

test("a dead module: every call throws; its handles mean nothing to the next host", async () => {
  const h = await loadVmHostWith(PROBE_FACTORY, {}, { limitsOverride: { luaNesting: 50000 } });
  const q = h.sqlite;
  const db = openDb(q);
  q.exec(db, b("CREATE TABLE t (v); INSERT INTO t VALUES (1)"));
  const s = q.prepare(db, b("SELECT v FROM t")).stmt;
  const L = h.createState("world");
  assert.throws(
    () =>
      h.run(
        L,
        b(`local function g() return (string.gsub("x", "x", g)) end return g()`),
        b("=deep"),
      ),
    VmDeadError,
  );
  assert.throws(() => q.step(s), VmDeadError);
  assert.throws(() => q.close(db), VmDeadError);
  assert.throws(() => q.open(b(":memory:"), RW | CREATE), VmDeadError);
  assert.throws(() => q.errmsg(12345), VmDeadError);
  const next = (await loadVmHost()).sqlite;
  assert.equal(next.step(s), MISUSE);
  assert.equal(next.close(db), MISUSE);
  const fresh = openDb(next);
  assert.equal(next.exec(fresh, b("SELECT 1")), OK);
  next.close(fresh);
});

test("stop: a long statement called from a world function ends INTERRUPT, and the Lua run ends stopped", async () => {
  const h = await loadVmHost();
  const q = h.sqlite;
  const seen: string[] = [];
  bindStandIns(h, {
    SqlOpen: () => openDb(q),
    SqlEndless: (_s, args) => {
      const db = args[0] as number;
      h.requestStop(true);
      const t0 = performance.now();
      const rc = q.exec(db, b(ENDLESS));
      seen.push(`${rc} ${t(q.errmsg(db))} ${performance.now() - t0 < 5000}`);
      return rc;
    },
  });
  const s = h.createState("world");
  const r = h.run(
    s,
    b(`local db = SqlOpen()
local ok, rc = pcall(SqlEndless, db)
reached = true
while true do end`),
    b("=stop"),
  );
  assert.deepEqual(show(r), { kind: "stopped" });
  assert.deepEqual(seen, [`${INTERRUPT} interrupted true`]);
  assert.equal(h.stopDetail(), "stop-and-disable");
  // the stop seen inside SQLite stops the script at its next check, before
  // anything after the call runs; the next run, and the next statement, are
  // not stopped
  assert.deepEqual(values(h.run(s, b("return reached"), b("=after"))), [null]);
  const db = openDb(q);
  assert.equal(q.exec(db, b("SELECT 1")), OK);
});

test("stop: a statement made while no Lua runs is stopped by another thread", async () => {
  const h = await loadVmHost();
  const q = h.sqlite;
  const db = openDb(q);
  const page = new Worker(
    `const { workerData } = require("node:worker_threads");
     const i32 = new Int32Array(workerData.signal);
     const nap = new Int32Array(new SharedArrayBuffer(4));
     while (Atomics.load(i32, 0) === 0) Atomics.wait(nap, 0, 0, 1);
     Atomics.wait(nap, 0, 0, 50);
     Atomics.store(i32, 1, Atomics.load(i32, 0));`,
    { eval: true, workerData: { signal: h.stopSignal } },
  );
  const t0 = performance.now();
  const rc = q.exec(db, b(ENDLESS));
  const ms = performance.now() - t0;
  await page.terminate();
  assert.equal(rc, INTERRUPT);
  assert.equal(t(q.errmsg(db)), "interrupted");
  assert.ok(ms < 10_000, `stopped after ${ms} ms`);
  assert.equal(h.stopDetail(), "stop");
  assert.equal(q.exec(db, b("SELECT 1")), OK);
  q.close(db);
});

test("no Lua is involved: the interface works on a host that has never made a Lua state", async () => {
  // With no state in the instance there is no Lua that could run; with a
  // state, the statements below run nothing of it (print is never called).
  let printed = 0;
  const h = await loadVmHost({ onOutput: () => printed++ });
  const q = h.sqlite;
  const db = openDb(q);
  assert.equal(q.exec(db, b("CREATE TABLE t (v); INSERT INTO t VALUES (1)")), OK);
  // functions that only Lua's sqlite3 library could have registered do not exist here
  assert.equal(q.exec(db, b("SELECT print('x')")), ERROR);
  assert.equal(t(q.errmsg(db)), "no such function: print");
  const s = h.createState("world");
  assert.equal(h.run(s, b("print('a')"), b("=p")).kind, "ok");
  assert.equal(q.exec(db, b("SELECT count(*) FROM t")), OK);
  assert.equal(printed, 1);
  q.close(db);
});

test("stop: a long statement in Lua's sqlite3 library is stopped the same way", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  const page = new Worker(
    `const { workerData } = require("node:worker_threads");
     const i32 = new Int32Array(workerData.signal);
     const nap = new Int32Array(new SharedArrayBuffer(4));
     while (Atomics.load(i32, 0) === 0) Atomics.wait(nap, 0, 0, 1);
     Atomics.wait(nap, 0, 0, 50);
     Atomics.store(i32, 1, Atomics.load(i32, 0));`,
    { eval: true, workerData: { signal: h.stopSignal } },
  );
  const t0 = performance.now();
  // the statement returns at once when stopped; the script would then end
  // normally, so without the poll inside SQLite the stop would be lost
  const r = h.run(
    s,
    b(`local db = sqlite3.open_memory()
rc = db:exec("${ENDLESS}")
return rc`),
    b("=lsqlite"),
  );
  const ms = performance.now() - t0;
  await page.terminate();
  assert.deepEqual(show(r), { kind: "stopped" });
  assert.ok(ms < 10_000, `stopped after ${ms} ms`);
  assert.deepEqual(values(h.run(s, b("return rc"), b("=after"))), [null]);
  // a script's own progress handler replaces the poll on its connection,
  // and runs as before
  assert.deepEqual(
    values(
      h.run(
        s,
        b(`local db = sqlite3.open_memory() local n = 0
db:progress_handler(10, function() n = n + 1 return false end)
db:exec("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000) SELECT count(*) FROM c")
return n > 0`),
        b("=own"),
      ),
    ),
    [true],
  );
});
