// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// SQLite's write-ahead log on the store, through the VM host, on the memory
// backend: several connections to one file (Lua's sqlite3 library and the
// host's SQLite interface), changes of journal mode both ways, databases
// made elsewhere in write-ahead mode (with and without their log), the
// read-only bundle, a large transaction, checkpoints in each mode and the
// space a long run takes, the limits and the stop control, a store that
// fails at every write, and a module that dies with a transaction open.
// Kills at every point of the backend's log are in sqlite-wal-replay.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleEntry, Storage, StorageError } from "../api/storage.ts";
import type { VmHost } from "../api/vm.ts";
import { loadVmHost, loadVmHostWith } from "../vm-host/host.ts";
import { PROBE_FACTORY } from "../vm-host/testing.test.ts";
import { MemoryBackend } from "./memory-backend.ts";
import {
  Db,
  OPEN_READONLY,
  SQLITE_BUSY,
  SQLITE_OK,
  stopFromAnotherThread,
} from "./sqlite-support.test.ts";
import { startStorage } from "./start.ts";
import { bytes, err, ok, str } from "./support.test.ts";

const W = "C:\\MUSHclient\\worlds\\";

async function store(backend = new MemoryBackend(), bundle: BundleEntry[] = []): Promise<Storage> {
  const r = await startStorage({ backend: "memory", bundle }, { memory: backend });
  if (r.kind !== "started") throw new Error(r.kind);
  return r.storage;
}

async function rig(
  backend = new MemoryBackend(),
  bundle: BundleEntry[] = [],
): Promise<{ s: Storage; host: VmHost; backend: MemoryBackend }> {
  const s = await store(backend, bundle);
  const host = await loadVmHost({ storage: s });
  return { s, host, backend };
}

/** Runs Lua on `host` in its own state; the results with byte strings as strings. */
function lua(host: VmHost, code: string, state = host.createState("t")): unknown[] {
  const r = host.run(state, bytes(code), bytes("=t"));
  if (r.kind !== "ok") {
    throw new Error(`Lua: ${r.kind} ${"message" in r ? str(r.message) : ""}`);
  }
  return r.values.map((v) => (v instanceof Uint8Array ? str(v) : v));
}

function size(s: Storage, path: string): number | null {
  const st = s.stat(path);
  return "kind" in st && st.kind === "error" ? null : (st as { size: number }).size;
}

/** The two header bytes that name the journal mode (1 rollback, 2 write-ahead). */
function headerMode(s: Storage, path: string): string {
  const b = ok(s.readFile(path));
  return `${b[18]},${b[19]}`;
}

/** A database in write-ahead mode with `rows` rows, made by SQLite here and
 * closed (so no log is left): its bytes. */
async function walDatabase(rows: number): Promise<Uint8Array> {
  const { s, host } = await rig();
  const d = Db.open(host.sqlite, W + "made.db");
  assert.equal(d.one("PRAGMA journal_mode=WAL"), "wal");
  d.run("CREATE TABLE t (k INTEGER PRIMARY KEY, v)");
  d.run(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${rows})
         INSERT INTO t (v) SELECT 'row ' || i FROM c`);
  assert.equal(d.close(), SQLITE_OK);
  assert.equal(size(s, W + "made.db-wal"), null, "the log is gone after the last close");
  return ok(s.readFile(W + "made.db"));
}

test("two connections to one file: a reader keeps its snapshot while a writer commits; a second writer gets SQLITE_BUSY", async () => {
  const { s, host } = await rig();
  const a = Db.open(host.sqlite, W + "w.db");
  assert.equal(a.one("PRAGMA journal_mode=WAL"), "wal");
  a.run("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
  // another spelling of the same path: the same file, so the same shared memory
  const b = Db.open(host.sqlite, "C:\\MUSHclient\\WORLDS\\.\\W.DB");
  assert.equal(b.one("PRAGMA journal_mode"), "wal");
  b.run("BEGIN");
  assert.equal(b.one("SELECT count(*) FROM t"), "1");
  a.run("INSERT INTO t VALUES (2)");
  assert.equal(b.one("SELECT count(*) FROM t"), "1", "the reader keeps its snapshot");
  assert.ok(size(s, W + "w.db-wal")! > 0, "the commit is in the log");
  b.run("COMMIT");
  assert.equal(b.one("SELECT count(*) FROM t"), "2", "a new read sees the commit");

  // one writer at a time
  a.run("BEGIN IMMEDIATE");
  assert.equal(b.exec("BEGIN IMMEDIATE"), SQLITE_BUSY);
  assert.equal(b.exec("INSERT INTO t VALUES (9)"), SQLITE_BUSY);
  assert.equal(b.error(), "database is locked");
  a.run("INSERT INTO t VALUES (3); COMMIT");
  b.run("INSERT INTO t VALUES (4)");
  // a reader whose snapshot is older than the last commit cannot write
  b.run("BEGIN");
  assert.equal(b.one("SELECT count(*) FROM t"), "4");
  a.run("INSERT INTO t VALUES (5)");
  assert.equal(b.exec("INSERT INTO t VALUES (6)"), SQLITE_BUSY);
  b.run("ROLLBACK");

  // Lua's sqlite3 library on the same file shares it with the host's connections
  const state = host.createState("lua");
  const count = () =>
    lua(host, `local n for r in held:urows("SELECT count(*) FROM t") do n = r end return n`, state);
  lua(host, `held = assert(sqlite3.open("worlds\\\\w.db"))`, state);
  assert.deepEqual(count(), [5]);
  a.run("INSERT INTO t VALUES (7)");
  assert.deepEqual(count(), [6]);
  assert.deepEqual(lua(host, `return held:exec("BEGIN IMMEDIATE")`, state), [0]);
  assert.equal(a.exec("INSERT INTO t VALUES (8)"), SQLITE_BUSY, "Lua's writer holds the lock");
  assert.deepEqual(
    lua(host, `return held:exec("INSERT INTO t VALUES (8); COMMIT"), held:close()`, state),
    [0, 0],
  );

  assert.equal(a.close(), SQLITE_OK);
  assert.ok(size(s, W + "w.db-wal")! > 0, "b still open: the log stays");
  assert.equal(b.close(), SQLITE_OK);
  assert.equal(size(s, W + "w.db-wal"), null, "the last close checkpoints and removes the log");
  assert.equal(size(s, W + "w.db-shm"), null, "the shared memory never reaches the store");
  assert.equal(host.openFiles, 0);

  // a new module (fresh shared memory) reads the database file alone
  const next = await loadVmHost({ storage: s });
  const c = Db.open(next.sqlite, W + "w.db");
  assert.equal(c.one("SELECT group_concat(x) FROM t"), "1,2,3,4,5,7,8");
  assert.equal(c.one("PRAGMA integrity_check"), "ok");
  c.close();
});

test("journal mode changes both ways, and the mode is kept in the file", async () => {
  const { s, host } = await rig();
  const p = W + "modes.db";
  const a = Db.open(host.sqlite, p);
  a.run("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
  assert.equal(headerMode(s, p), "1,1");
  assert.equal(a.one("PRAGMA journal_mode=WAL"), "wal");
  assert.equal(headerMode(s, p), "2,2");
  a.run("INSERT INTO t VALUES (2)");
  assert.ok(size(s, p + "-wal")! > 0);
  // leaving write-ahead mode needs the only connection
  const b = Db.open(host.sqlite, p);
  assert.equal(b.one("SELECT count(*) FROM t"), "2");
  assert.throws(() => a.one("PRAGMA journal_mode=DELETE"), /database is locked/);
  b.close();
  assert.equal(a.one("PRAGMA journal_mode=DELETE"), "delete");
  assert.equal(headerMode(s, p), "1,1");
  assert.equal(size(s, p + "-wal"), null, "the log is checkpointed and removed");
  a.run("INSERT INTO t VALUES (3)");
  assert.equal(a.one("PRAGMA journal_mode=WAL"), "wal");
  a.run("INSERT INTO t VALUES (4)");
  a.close();
  assert.equal(headerMode(s, p), "2,2");
  // the next connection, in a new module, finds write-ahead mode in the file
  const next = await loadVmHost({ storage: s });
  const c = Db.open(next.sqlite, p);
  assert.equal(c.one("PRAGMA journal_mode"), "wal");
  assert.equal(c.one("SELECT group_concat(x) FROM t"), "1,2,3,4");
  // exclusive locking mode with write-ahead logging, as before
  c.run("PRAGMA locking_mode=EXCLUSIVE; INSERT INTO t VALUES (5)");
  const d = Db.open(next.sqlite, p);
  assert.equal(
    d.exec("SELECT count(*) FROM t"),
    SQLITE_BUSY,
    "the exclusive connection holds the file",
  );
  d.close();
  c.close();
  const e = Db.open(next.sqlite, p);
  assert.equal(e.one("SELECT count(*) FROM t"), "5");
  assert.equal(e.one("PRAGMA integrity_check"), "ok");
  e.close();
});

test("a database made elsewhere in write-ahead mode opens: made by SQLite in exclusive mode, or marked by its header bytes", async () => {
  // (1) SQLite in exclusive locking mode, which needs no shared memory
  const { s: s1, host: h1 } = await rig();
  const x = Db.open(h1.sqlite, W + "x.db");
  x.run("PRAGMA locking_mode=EXCLUSIVE");
  assert.equal(x.one("PRAGMA journal_mode=WAL"), "wal");
  x.run("CREATE TABLE t (v); INSERT INTO t VALUES ('exclusive')");
  x.close();
  const made = ok(s1.readFile(W + "x.db"));
  assert.equal(`${made[18]},${made[19]}`, "2,2");
  // (2) a rollback-mode database with bytes 18 and 19 of its header set to 2,
  // as SQLite marks a database in write-ahead mode
  const y = Db.open(h1.sqlite, W + "y.db");
  y.run("CREATE TABLE t (v); INSERT INTO t VALUES ('header')");
  y.close();
  const marked = ok(s1.readFile(W + "y.db")).slice();
  marked[18] = 2;
  marked[19] = 2;

  const { s, host } = await rig();
  ok(s.writeFile(W + "made.db", made));
  ok(s.writeFile(W + "marked.db", marked));
  for (const [name, v] of [
    ["made.db", "exclusive"],
    ["marked.db", "header"],
  ] as const) {
    const a = Db.open(host.sqlite, W + name);
    assert.equal(a.one("PRAGMA journal_mode"), "wal", name);
    assert.equal(a.one("SELECT v FROM t"), v);
    const b = Db.open(host.sqlite, W + name);
    a.run("INSERT INTO t VALUES ('more')");
    assert.equal(b.one("SELECT count(*) FROM t"), "2");
    assert.equal(b.one("PRAGMA integrity_check"), "ok");
    a.close();
    b.close();
  }
  // the same through Lua's sqlite3 library, as a plugin opens a mapper database
  assert.deepEqual(
    lua(
      host,
      `local db = assert(sqlite3.open("worlds\\\\marked.db"))
       local m for r in db:urows("PRAGMA journal_mode") do m = r end
       local n for r in db:urows("SELECT count(*) FROM t") do n = r end
       return m, n, db:close()`,
    ),
    ["wal", 2, 0],
  );
});

test("a database that arrives with its log beside it is recovered from the log, also with a torn last commit", async () => {
  const { s, host } = await rig();
  const src = Db.open(host.sqlite, W + "src.db");
  src.run("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (v)");
  const commit = (n: number) =>
    src.run(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${n})
             INSERT INTO t SELECT printf('%0200d', i) FROM c`);
  commit(10);
  commit(20);
  commit(70);
  // copied while open, as a player's MUSHclient folder would hold them
  const db = ok(s.readFile(W + "src.db"));
  const wal = ok(s.readFile(W + "src.db-wal"));
  assert.ok(wal.length > 0);

  const entries = (log: Uint8Array): BundleEntry[] => [
    { path: "m.db", kind: "file", data: db },
    { path: "m.db-wal", kind: "file", data: log },
  ];
  // imported mid-session, while another database is open in write-ahead mode,
  // with a stale "-shm" file from another system beside them, which is never read
  ok(
    await s.importEntries(W + "whole", [
      ...entries(wal),
      { path: "m.db-shm", kind: "file", data: new Uint8Array(32768).fill(0x5a) },
    ]),
  );
  ok(await s.importEntries(W + "torn", entries(wal.subarray(0, wal.length - 100))));
  ok(s.writeFile(W + "alone.db", db));

  const whole = Db.open(host.sqlite, W + "whole\\m.db");
  assert.equal(whole.one("SELECT count(*) FROM t"), "100");
  assert.equal(whole.one("PRAGMA integrity_check"), "ok");
  whole.close();
  assert.equal(size(s, W + "whole\\m.db-wal"), null, "checkpointed and removed at close");
  ok(s.writeFile(W + "after.db", ok(s.readFile(W + "whole\\m.db"))));
  const after = Db.open(host.sqlite, W + "after.db");
  assert.equal(after.one("SELECT count(*) FROM t"), "100", "the file alone now holds every row");
  after.close();

  const torn = Db.open(host.sqlite, W + "torn\\m.db");
  assert.equal(torn.one("SELECT count(*) FROM t"), "30", "the torn last commit is not replayed");
  assert.equal(torn.one("PRAGMA integrity_check"), "ok");
  torn.close();

  // without its log the file has not even the table (it was only in the log)
  const alone = Db.open(host.sqlite, W + "alone.db");
  assert.equal(alone.one("SELECT count(*) FROM sqlite_master"), "0");
  alone.close();
  src.close();
  assert.equal(host.openFiles, 0);
});

test("a bundled database in write-ahead mode is read without writing to the bundle; a read-write open works on the player's copy", async () => {
  const data = await walDatabase(50);
  const pristine = data.slice();
  const path = "worlds\\plugins\\bundled.db";
  const { s, host } = await rig(new MemoryBackend(), [{ path, kind: "file", data }]);
  const full = "C:\\MUSHclient\\" + path;

  const r = Db.open(host.sqlite, full, OPEN_READONLY);
  assert.equal(r.one("PRAGMA journal_mode"), "wal");
  assert.equal(r.one("SELECT count(*) FROM t"), "50");
  assert.equal(r.one("PRAGMA integrity_check"), "ok");
  assert.equal(r.exec("INSERT INTO t (v) VALUES ('x')"), 8, "SQLITE_READONLY");
  const r2 = Db.open(host.sqlite, full, OPEN_READONLY);
  assert.equal(r2.one("SELECT max(k) FROM t"), "50");
  r2.close();
  r.close();
  assert.equal(ok(s.stat(full)).layer, "bundle", "no copy in the player's layer");
  assert.equal(err(s.stat(full + "-wal")).errno, 2, "no log left behind");
  assert.deepEqual(data, pristine);

  // Lua's sqlite3.open is read-write: the player's copy takes the writes
  assert.deepEqual(
    lua(
      host,
      `local db = assert(sqlite3.open("${full.replaceAll("\\", "\\\\")}"))
       db:exec("INSERT INTO t (v) VALUES ('mine')")
       local n for r in db:urows("SELECT count(*) FROM t") do n = r end
       return n, db:close()`,
    ),
    [51, 0],
  );
  assert.equal(ok(s.stat(full)).layer, "player");
  assert.deepEqual(data, pristine, "the bundle's bytes are unchanged");
  const again = Db.open(host.sqlite, full, OPEN_READONLY);
  assert.equal(again.one("SELECT count(*) FROM t"), "51");
  again.close();
});

test("a large transaction spills to the log before it commits; rolled back, then committed", async () => {
  const { s, host } = await rig();
  const p = W + "large.db";
  const a = Db.open(host.sqlite, p);
  a.run("PRAGMA journal_mode=WAL; PRAGMA cache_size=50; CREATE TABLE t (k INTEGER PRIMARY KEY, v)");
  const fill = `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 3000)
                INSERT INTO t (v) SELECT randomblob(2000) FROM c`;
  a.run("BEGIN");
  a.run(fill);
  const spilled = size(s, p + "-wal")!;
  assert.ok(spilled > 1_000_000, `uncommitted pages in the log: ${spilled}`);
  const b = Db.open(host.sqlite, p);
  assert.equal(b.one("SELECT count(*) FROM t"), "0", "another connection sees none of it");
  a.run("ROLLBACK");
  assert.equal(a.one("SELECT count(*) FROM t"), "0");
  a.run("BEGIN");
  a.run(fill);
  a.run("COMMIT");
  assert.equal(b.one("SELECT count(*) FROM t"), "3000");
  assert.equal(b.one("PRAGMA integrity_check"), "ok");
  const log = size(s, p + "-wal")!;
  b.close();
  a.close();
  assert.equal(size(s, p + "-wal"), null);
  const dbSize = size(s, p)!;
  console.log(
    `large transaction: 6 MB of rows; log ${spilled} B while uncommitted, ${log} B after the commit; database ${dbSize} B after the last close`,
  );
});

test("PRAGMA wal_checkpoint in each mode, with and without a reader in the way", async () => {
  const { s, host } = await rig();
  const p = W + "ckpt.db";
  const a = Db.open(host.sqlite, p);
  a.run("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (v)");
  const commits = (n: number) => {
    for (let i = 0; i < n; i++) a.run(`INSERT INTO t VALUES (${i})`);
  };
  const ckpt = (mode: string) => a.rows(`PRAGMA wal_checkpoint(${mode})`)[0]!.map(Number);
  commits(20);
  // busy, frames in the log, frames checkpointed
  const [busy0, n0, done0] = ckpt("PASSIVE");
  assert.deepEqual([busy0, done0], [0, n0], "with no reader, everything is checkpointed");

  const b = Db.open(host.sqlite, p);
  b.run("BEGIN");
  assert.equal(b.one("SELECT count(*) FROM t"), "20");
  commits(10);
  // The log was wholly checkpointed and the reader reads the database file
  // itself, so the next writer started the log over: 10 frames, none of
  // which can be copied into the file while the reader reads it.
  const n1 = 10;
  assert.deepEqual(ckpt("PASSIVE"), [0, n1, 0]);
  assert.deepEqual(
    ckpt("FULL"),
    [1, n1, 0],
    "FULL cannot finish while the reader holds its snapshot",
  );
  assert.deepEqual(ckpt("RESTART"), [1, n1, 0]);
  b.run("COMMIT");
  assert.deepEqual(ckpt("FULL"), [0, n1, n1]);
  assert.equal(b.one("SELECT count(*) FROM t"), "30");
  // RESTART waits for readers to finish with the log, so the next writer starts it over
  assert.deepEqual(ckpt("RESTART"), [0, n1, n1]);
  const before = size(s, p + "-wal")!;
  commits(5);
  assert.equal(size(s, p + "-wal"), before, "the log is reused from its start, not grown");
  assert.deepEqual(ckpt("PASSIVE"), [0, 5, 5]);
  assert.deepEqual(ckpt("TRUNCATE"), [0, 0, 0]);
  assert.equal(size(s, p + "-wal"), 0, "TRUNCATE leaves an empty log");
  commits(1);
  assert.ok(size(s, p + "-wal")! > 0);
  b.close();
  a.close();
  assert.equal(size(s, p + "-wal"), null);
  const c = Db.open(host.sqlite, p);
  assert.equal(c.one("SELECT count(*) FROM t"), "36");
  c.close();
});

test("space: a long run of small transactions with SQLite's automatic checkpoint", async () => {
  const measure = async (mode: string) => {
    const backend = new MemoryBackend();
    const { s, host } = await rig(backend);
    const p = W + "space.db";
    const a = Db.open(host.sqlite, p);
    assert.equal(a.one(`PRAGMA journal_mode=${mode}`), mode);
    a.run("CREATE TABLE t (k INTEGER PRIMARY KEY, v)");
    const base = backend.bytes();
    let peak = 0;
    let peakLog = 0;
    for (let i = 0; i < 3000; i++) {
      a.run(`INSERT INTO t (v) VALUES (printf('%0100d', ${i}))`);
      peak = Math.max(peak, backend.bytes() - base);
      peakLog = Math.max(peakLog, size(s, p + "-wal") ?? 0);
    }
    const open = { db: size(s, p)!, log: size(s, p + "-wal") ?? 0, stored: backend.bytes() - base };
    assert.equal(a.close(), SQLITE_OK);
    const closed = { db: size(s, p)!, log: size(s, p + "-wal"), stored: backend.bytes() - base };
    const c = Db.open(host.sqlite, p);
    assert.equal(c.one("SELECT count(*) FROM t"), "3000");
    c.close();
    return { peak, peakLog, open, closed };
  };
  const wal = await measure("wal");
  const rollback = await measure("delete");
  console.log(
    `space, 3,000 transactions of one 100-byte row: write-ahead: peak ${wal.peak} B more in the backend, ` +
      `log at most ${wal.peakLog} B; open at the end: database ${wal.open.db} B, log ${wal.open.log} B; ` +
      `after close: database ${wal.closed.db} B, log ${
        wal.closed.log ?? "removed"
      }, backend ${wal.closed.stored} B more. ` +
      `Rollback journal: peak ${rollback.peak} B, after close database ${rollback.closed.db} B`,
  );
  // SQLite checkpoints when the log passes 1,000 pages and then starts it over,
  // so the log stays near 1,000 frames of 4 KiB plus their headers
  assert.ok(wal.peakLog <= 1010 * (4096 + 24) + 32, `log at most ${wal.peakLog} B`);
  assert.equal(wal.closed.log, null, "the last close removes the log");
  assert.equal(wal.closed.db, rollback.closed.db, "the same database either way");
});

test("the depth limits and the LIKE limit apply on connections in write-ahead mode", async () => {
  const { host } = await rig();
  const a = Db.open(host.sqlite, W + "limits.db");
  assert.equal(a.one("PRAGMA journal_mode=WAL"), "wal");
  const depth = host.limits.sqliteExpressionDepth;
  assert.throws(
    () => a.one(`SELECT 'a' LIKE '${"%".repeat(2 * depth + 1)}'`),
    /LIKE or GLOB pattern too complex/,
  );
  assert.equal(a.one(`SELECT 'a' LIKE '${"%".repeat(2 * depth)}'`), "1");
  assert.throws(
    () => a.one(`SELECT ${"abs(".repeat(depth + 5)}1${")".repeat(depth + 5)}`),
    /Expression tree is too large/,
  );
  a.close();
  // and on Lua's connections
  const [msg] = lua(
    host,
    `local db = assert(sqlite3.open("worlds\\\\limits.db"))
     local m for r in db:urows("PRAGMA journal_mode") do m = r end
     local ok = db:exec("SELECT 'a' LIKE '${"%".repeat(2 * depth + 1)}'")
     local e = db:errmsg() db:close() return m .. "|" .. ok .. "|" .. e`,
  );
  assert.equal(msg, "wal|1|LIKE or GLOB pattern too complex");
});

test("a stop during a long write in write-ahead mode ends the run and leaves a sound database", async () => {
  const signal = new SharedArrayBuffer(16);
  const s = await store();
  const host = await loadVmHost({ storage: s, stopSignal: signal });
  const state = host.createState("w");
  lua(
    host,
    `db = assert(sqlite3.open("worlds\\\\stop.db"))
     db:exec("PRAGMA journal_mode=WAL; PRAGMA cache_size=20; CREATE TABLE t (v); INSERT INTO t VALUES ('kept')")`,
    state,
  );
  const stopping = stopFromAnotherThread(signal, 300);
  const t0 = performance.now();
  const r = host.run(
    state,
    bytes(
      `db:exec("INSERT INTO t SELECT randomblob(500) FROM (WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT i FROM c)")
           reached = true`,
    ),
    bytes("=long"),
  );
  await stopping;
  assert.equal(r.kind, "stopped");
  assert.ok(performance.now() - t0 < 20_000);
  const log = size(s, W + "stop.db-wal")!;
  assert.ok(log > 100_000, `the write had spilled to the log (${log} B) before the stop`);
  assert.deepEqual(
    lua(
      host,
      `local n for r in db:urows("SELECT count(*) FROM t") do n = r end
       local c for r in db:urows("PRAGMA integrity_check") do c = r end
       db:exec("INSERT INTO t VALUES ('after')")
       local m for r in db:urows("SELECT count(*) FROM t") do m = r end
       return tostring(reached), n, c, m`,
      state,
    ),
    ["nil", 1, "ok", 2],
  );
  // a new module, reading the files alone, finds the same
  const next = await loadVmHost({ storage: s });
  const c = Db.open(next.sqlite, W + "stop.db");
  assert.equal(c.one("SELECT group_concat(v) FROM t"), "kept,after");
  assert.equal(c.one("PRAGMA integrity_check"), "ok");
  c.close();
});

/**
 * The store with SQLite's writes, syncs and truncations failing (I/O error,
 * or no space) from the write after the first `allow` onwards, until
 * `heal`.
 */
function failingStore(s: Storage, errno: 5 | 28, allow: number) {
  const state = { writes: 0, failing: false };
  const e: StorageError = {
    kind: "error",
    errno,
    message: errno === 5 ? "Input/output error" : "No space left on device",
    detail: "a failure injected by the test",
  };
  const sqlite = new Proxy(s.sqlite, {
    get(target, key) {
      const v = Reflect.get(target, key) as (...a: unknown[]) => unknown;
      if (key !== "write" && key !== "sync" && key !== "truncate") return v;
      return (...args: unknown[]) => {
        if (key === "write" && !state.failing && ++state.writes > allow) state.failing = true;
        return state.failing ? e : v(...args);
      };
    },
  });
  const storage = new Proxy(s, {
    get(target, key) {
      if (key === "sqlite") return sqlite;
      const v = Reflect.get(target, key, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return {
    storage,
    get failed() {
      return state.failing;
    },
    heal() {
      state.failing = false;
      state.writes = -Infinity;
    },
  };
}

test("a store that fails at any write (I/O error or full) leaves a sound database with every commit that succeeded", async () => {
  let failures = 0;
  let points = 0;
  for (const errno of [5, 28] as const) {
    for (let allow = 0; ; allow++) {
      const s = await store();
      const f = failingStore(s, errno, allow);
      const host = await loadVmHost({ storage: f.storage });
      const done: number[] = [];
      let a: Db | null = null;
      try {
        a = Db.open(host.sqlite, W + "f.db");
        a.run("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=8");
        a.run("CREATE TABLE t (k PRIMARY KEY, v)");
        for (let i = 0; i < 16; i++) {
          const v = i % 4 === 0 ? "randomblob(3000)" : "'small'";
          if (a.exec(`INSERT INTO t VALUES (${i}, ${v})`) !== SQLITE_OK) break;
          done.push(i);
        }
      } catch {
        // the failure came before the table was made
      }
      const reached = f.failed;
      f.heal();
      a?.close();
      assert.equal(host.openFiles, 0);
      if (!reached) break;
      points++;
      const next = await loadVmHost({ storage: s });
      const c = Db.open(next.sqlite, W + "f.db");
      const check = c.one("PRAGMA integrity_check");
      const hasTable = c.one("SELECT count(*) FROM sqlite_master WHERE name = 't'") === "1";
      const keys = hasTable ? c.rows("SELECT k FROM t ORDER BY k").map((r) => Number(r[0])) : [];
      c.close();
      // every commit that returned OK is there; the one that failed may be,
      // if it reached the log before the error; nothing after it
      const fine =
        check === "ok" &&
        done.every((k) => keys.includes(k)) &&
        keys.length <= done.length + 1 &&
        keys.every((k, i) => k === i);
      if (!fine) {
        failures++;
        console.log(
          `errno ${errno}, failing after ${allow} writes: ${check}; rows ${keys}; committed ${done}`,
        );
      }
    }
  }
  console.log(`failing store: ${points} points tried, ${failures} failures`);
  assert.equal(failures, 0);
  assert.ok(points > 20);
});

test("a module that dies with a write-ahead transaction open: the next module recovers the committed rows from the log", async () => {
  const s = await store();
  const host = await loadVmHostWith(
    PROBE_FACTORY,
    { storage: s },
    {
      limitsOverride: { luaNesting: 50000 },
    },
  );
  const a = Db.open(host.sqlite, W + "dead.db");
  a.run("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA cache_size=10");
  a.run("CREATE TABLE t (v); INSERT INTO t VALUES ('committed')");
  a.run(`BEGIN; WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 500)
         INSERT INTO t SELECT randomblob(1000) FROM c`);
  assert.ok(size(s, W + "dead.db-wal")! > 100_000, "uncommitted pages in the log");
  const state = host.createState("world");
  assert.throws(() =>
    host.run(
      state,
      bytes('local function g() return (string.gsub("x", "x", g)) end return g()'),
      bytes("=deep"),
    ),
  );
  assert.equal(host.openFiles, 0);
  const next = await loadVmHost({ storage: s });
  const c = Db.open(next.sqlite, W + "dead.db");
  assert.equal(c.one("SELECT group_concat(v) FROM t"), "committed");
  assert.equal(c.one("PRAGMA integrity_check"), "ok");
  c.run("INSERT INTO t VALUES ('again')");
  assert.equal(c.close(), SQLITE_OK);
  assert.equal(size(s, W + "dead.db-wal"), null);
});
