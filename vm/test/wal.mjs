// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/wal.mjs -- SQLite's write-ahead log on the module's file layer
// (src/sqlite_vfs.c): the log's index in the module's memory, shared by
// every connection to one file, its locks between connections, its growth
// past one region and its release, through engine/vm-host's SQLite
// interface on the store's memory backend. The storage folder's tests cover
// the same mode from the store's side (kills, faults, the bundle, space).
//
// Imports the engine's TypeScript (Node strips the types).
import assert from 'node:assert/strict';
import { pass } from './lib.mjs';

const ENGINE = new URL('../../engine/', import.meta.url);
const imp = (rel) => import(new URL(rel, ENGINE).href);

const OK = 0, BUSY = 5, READONLY = 8, ROW = 100, DONE = 101;
const RO = 1, RW_CREATE = 6;
const W = 'C:\\MUSHclient\\worlds\\';

const bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const str = (u) => (u === null || u === undefined ? u : String.fromCharCode(...u));

export async function run() {
  const { loadVmHost } = await imp('vm-host/host.ts');
  const { startStorage } = await imp('storage/start.ts');

  async function fresh() {
    const r = await startStorage({ backend: 'memory', bundle: [] }, {});
    if (r.kind !== 'started') throw new Error(r.kind);
    const host = await loadVmHost({ storage: r.storage });
    return { host, storage: r.storage, q: host.sqlite };
  }
  // a connection: exec, the first column of the first row, close
  const conn = (q, path, flags = RW_CREATE) => {
    const o = q.open(bytes(path), flags);
    assert.equal(o.rc, OK, `open ${path}: ${o.rc}`);
    const db = o.db;
    return {
      exec: (sql) => q.exec(db, bytes(sql)),
      run(sql) { const rc = q.exec(db, bytes(sql)); assert.equal(rc, OK, `${sql.slice(0, 40)}: ${rc} ${str(q.errmsg(db))}`); },
      one(sql) {
        const p = q.prepare(db, bytes(sql));
        assert.equal(p.rc, OK, `${sql.slice(0, 40)}: ${str(q.errmsg(db))}`);
        const rc = q.step(p.stmt);
        const v = rc === ROW ? str(q.columnText(p.stmt, 0)) : null;
        q.finalize(p.stmt);
        assert.ok(rc === ROW || rc === DONE, `${sql.slice(0, 40)}: step ${rc}`);
        return v;
      },
      close: () => q.close(db),
      db,
    };
  };
  const size = (storage, path) => { const s = storage.stat(path); return s.kind === 'error' ? null : s.size; };

  const rows = [];
  async function check(id, detail, fn) {
    let ok = false, value = '';
    try { value = (await fn()) ?? 'as expected'; ok = true; } catch (e) { value = String(e && e.message || e).split('\n').slice(0, 6).join(' / '); }
    rows.push(pass(id, ok, value, detail));
  }

  await check('wal.normal-locking', 'journal_mode=WAL takes effect on a file in the store without exclusive locking mode; a second connection reads the log; no -shm file ever reaches the store', async () => {
    const { storage, q } = await fresh();
    const a = conn(q, W + 'n.db');
    assert.equal(a.one('PRAGMA journal_mode=WAL'), 'wal');
    assert.equal(a.one('PRAGMA locking_mode'), 'normal');
    a.run('CREATE TABLE t (v); INSERT INTO t VALUES (1)');
    const b = conn(q, W + 'n.db');
    assert.equal(b.one('SELECT count(*) FROM t'), '1');
    const names = storage.readdir(W + '*').map((e) => e.name);
    assert.deepEqual(names.filter((n) => n.startsWith('n.')).sort(), ['n.db', 'n.db-wal']);
    b.close(); a.close();
    assert.deepEqual(storage.readdir(W + 'n.*').map((e) => e.name), ['n.db']);
    return names.filter((n) => n.startsWith('n.')).join(', ') + ' while open; n.db after';
  });

  await check('wal.index-regions', 'one transaction of more than 4,062 frames grows the index past its first 32 KiB region; connections opened before and after it read every row', async () => {
    const { storage, q } = await fresh();
    const a = conn(q, W + 'r.db');
    a.run('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (v)');
    const before = conn(q, W + 'r.db');
    assert.equal(before.one('SELECT count(*) FROM t'), '0');
    a.run('WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 9000) INSERT INTO t SELECT zeroblob(3000) FROM c');
    const frames = (size(storage, W + 'r.db-wal') - 32) / (4096 + 24);
    assert.ok(frames > 4062 * 2, `${frames} frames`);
    const after = conn(q, W + 'r.db');
    assert.equal(after.one('SELECT count(*) FROM t'), '9000');
    assert.equal(before.one('SELECT count(*) FROM t'), '9000');
    assert.equal(after.one('PRAGMA integrity_check'), 'ok');
    after.close(); before.close(); a.close();
    const again = conn(q, W + 'r.db');
    assert.equal(again.one('SELECT count(*) FROM t'), '9000');
    again.close();
    return `${frames} frames in the log (three regions of the index)`;
  });

  await check('wal.many-readers', 'eight readers, each holding a different snapshot (more snapshots than the five read slots), see their own rows while a writer commits; a checkpoint stops at the oldest; after they end it completes', async () => {
    const { q } = await fresh();
    const w = conn(q, W + 'm.db');
    w.run('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (v)');
    const readers = [];
    for (let i = 1; i <= 8; i++) {
      w.run(`INSERT INTO t VALUES (${i})`);
      const r = conn(q, W + 'm.db');
      r.run('BEGIN');
      assert.equal(r.one('SELECT count(*) FROM t'), String(i));
      readers.push(r);
    }
    w.run('INSERT INTO t VALUES (9)');
    readers.forEach((r, i) => assert.equal(r.one('SELECT count(*) FROM t'), String(i + 1), `reader ${i + 1}`));
    // busy, frames in the log, frames checkpointed
    const ckpt = (mode) => {
      const p = q.prepare(w.db, bytes(`PRAGMA wal_checkpoint(${mode})`));
      assert.equal(q.step(p.stmt), ROW);
      const v = [0, 1, 2].map((i) => q.columnInt(p.stmt, i));
      q.finalize(p.stmt);
      return v;
    };
    const [busy, log, done] = ckpt('PASSIVE');
    assert.equal(busy, 0);
    assert.ok(done > 0 && done < log, `${done} of ${log} frames: up to the oldest reader's snapshot`);
    assert.equal(ckpt('FULL')[0], 1, 'FULL is busy while readers hold their snapshots');
    readers.forEach((r) => r.run('COMMIT'));
    readers.forEach((r) => assert.equal(r.one('SELECT count(*) FROM t'), '9'));
    readers.forEach((r) => assert.equal(r.close(), OK));
    const [busy2, log2, done2] = ckpt('FULL');
    assert.deepEqual([busy2, done2], [0, log2], 'complete once the readers have ended');
    assert.equal(w.one('PRAGMA integrity_check'), 'ok');
    w.close();
    return 'eight snapshots held at once';
  });

  await check('wal.read-only-connection', 'a connection opened read-only reads frames another connection committed to the log, cannot write, and its close leaves the writer and the file sound', async () => {
    const { storage, q } = await fresh();
    const w = conn(q, W + 'o.db');
    w.run('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (v); INSERT INTO t VALUES (1), (2)');
    const r = conn(q, W + 'o.db', RO);
    assert.equal(r.one('SELECT count(*) FROM t'), '2');
    assert.equal(r.exec('INSERT INTO t VALUES (3)'), READONLY);
    w.run('INSERT INTO t VALUES (3)');
    assert.equal(r.one('SELECT count(*) FROM t'), '3');
    assert.equal(r.close(), OK);
    assert.ok(size(storage, W + 'o.db-wal') > 0, 'the log stays for the writer');
    w.run('INSERT INTO t VALUES (4)');
    assert.equal(w.close(), OK);
    const c = conn(q, W + 'o.db', RO);
    assert.equal(c.one('SELECT count(*) FROM t'), '4');
    assert.equal(c.one('PRAGMA integrity_check'), 'ok');
    c.close();
  });

  await check('wal.busy-locks', "the index's locks between connections: one writer; a checkpoint waits for nobody and reports busy; a connection in exclusive locking mode keeps the others out until it closes", async () => {
    const { q } = await fresh();
    const a = conn(q, W + 'b.db'), b = conn(q, W + 'b.db');
    a.run('PRAGMA journal_mode=WAL; CREATE TABLE t (v)');
    a.run('BEGIN; INSERT INTO t VALUES (1)');
    assert.equal(b.exec('INSERT INTO t VALUES (2)'), BUSY);
    assert.equal(b.one('SELECT count(*) FROM t'), '0', 'a reader is never blocked by the writer');
    a.run('COMMIT');
    b.run('INSERT INTO t VALUES (2)');
    b.close();
    a.run('PRAGMA locking_mode=EXCLUSIVE; INSERT INTO t VALUES (3)');
    const c = conn(q, W + 'b.db');
    assert.equal(c.exec('SELECT count(*) FROM t'), BUSY);
    a.close();
    assert.equal(c.one('SELECT count(*) FROM t'), '3');
    c.close();
  });

  await check('wal.index-freed', "the index is freed when the last connection to its file closes: 1,000 open, write, close cycles grow the module's memory by less than 4 MB (a leak would hold 32 KiB or more per cycle)", async () => {
    const { host, q } = await fresh();
    const cycle = (i) => {
      const a = conn(q, W + `f${i % 50}.db`);
      a.run('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS t (v)');
      a.run(`INSERT INTO t VALUES (${i})`);
      assert.equal(a.close(), OK);
    };
    for (let i = 0; i < 100; i++) cycle(i);
    const before = host.memory().moduleBytes;
    for (let i = 100; i < 1100; i++) cycle(i);
    const grown = host.memory().moduleBytes - before;
    assert.ok(grown < 4 << 20, `grew ${grown} bytes`);
    assert.equal(host.openFiles, 0);
    return `module memory grew ${grown} bytes over 1,000 cycles`;
  });

  return rows;
}
