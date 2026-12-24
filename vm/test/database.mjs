// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/database.mjs -- MUSHclient's Database* functions (engine/storage's
// table of databases, unchanged) on the host's SQLite interface, on the
// store over its memory backend: the scenarios the storage folder checks on
// a scripted stand-in for SQLite, run on real SQLite, with every place where
// real SQLite answers differently from the stand-in stated in the row.
// Also the interface itself on the store: a file that persists, a missing
// folder, a read-only open, two databases, a stop.
//
// Imports the engine's TypeScript (Node strips the types).
import assert from 'node:assert/strict';
import { pass } from './lib.mjs';

const ENGINE = new URL('../../engine/', import.meta.url);
const imp = (rel) => import(new URL(rel, ENGINE).href);

const OK = 0, ERROR = 1, READONLY = 8, INTERRUPT = 9, CANTOPEN = 14, CONSTRAINT = 19, MISUSE = 21, ROW = 100, DONE = 101;
const BLOB = 4, NULL = 5, TEXT = 3;
const RW_CREATE = 6;

const bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const str = (u) => (u === null || u === undefined ? u : String.fromCharCode(...u));

export async function run() {
  const { loadVmHost } = await imp('vm-host/host.ts');
  const { startStorage } = await imp('storage/start.ts');
  const { MemoryBackend } = await imp('storage/memory-backend.ts');
  const D = await imp('storage/database.ts');
  const { createDatabaseRegistry, DATABASE_FUNCTIONS } = await imp('storage/registry.ts');

  async function fresh(backend = new MemoryBackend()) {
    const r = await startStorage({ backend: 'memory', bundle: [] }, { memory: backend });
    if (r.kind !== 'started') throw new Error(r.kind);
    const host = await loadVmHost({ storage: r.storage });
    return { host, storage: r.storage, backend, d: new D.Databases(host.sqlite) };
  }

  const rows = [];
  async function check(id, detail, fn) {
    let ok = false, value = '';
    try { value = (await fn()) ?? 'as expected'; ok = true; } catch (e) { value = String(e && e.message || e).split('\n').slice(0, 6).join(' / '); }
    rows.push(pass(id, ok, value, detail));
  }

  // ---- the storage folder's scenarios, on real SQLite
  await check('database.open', 'DatabaseOpen: a name is added only when the open succeeds; the same file again is OK, another file -6; a failed open keeps no connection; flags reach SQLite as a C long', async () => {
    const { host, d } = await fresh();
    assert.equal(d.open('db', 'mapper.db', 6), D.SQLITE_OK);
    assert.equal(d.open('db', 'mapper.db', 1), D.SQLITE_OK);
    assert.equal(d.open('db', 'MAPPER.db', 6), D.DATABASE_ERROR_DATABASE_ALREADY_EXISTS);
    assert.equal(d.open('bad', 'nowhere\\x.db', 2), CANTOPEN);
    assert.equal(d.info('bad', 1), null);
    assert.equal(str(d.error('bad')), 'database id not found');
    assert.deepEqual(host.sqliteService.held, { connections: 1, statements: 0 });
    // 1.9 is truncated to 1, SQLITE_OPEN_READONLY: real SQLite will not
    // create a missing file read-only (the stand-in answered OK)
    assert.equal(d.open('f', 'f.db', 1.9), CANTOPEN);
    assert.equal(d.open('f', 'f.db', 6), D.SQLITE_OK);
    assert.equal(d.open('f2', 'f.db', 1.9), D.SQLITE_OK);
    // 1e12 becomes -2147483648: no access bits, so SQLite refuses the flags
    // with SQLITE_MISUSE (the stand-in answered OK)
    assert.equal(d.open('g', 'g.db', 1e12), MISUSE);
    assert.deepEqual(host.sqliteService.held, { connections: 3, statements: 0 });
    return 'differs from the stand-in: flags 1.9 on a missing file give 14 (not 0); flags 1e12 give 21 (not 0)';
  });

  await check('database.unknown-name', 'every function on an unknown name: -1, or its empty answer (no SQLite call)', async () => {
    const { d } = await fresh();
    const x = 'nope';
    for (const r of [d.close(x), d.prepare(x, bytes('select 1')), d.finalize(x), d.columns(x), d.step(x), d.reset(x),
      d.columnType(x, 1), d.totalChanges(x), d.changes(x), d.exec(x, bytes('select 1'))]) assert.equal(r, D.DATABASE_ERROR_ID_NOT_FOUND);
    assert.equal(str(d.error(x)), 'database id not found');
    assert.equal(str(d.columnName(x, 1)), '');
    assert.equal(d.columnText(x, 1), null);
    assert.equal(d.columnValue(x, 1), null);
    assert.equal(d.columnValues(x), null);
    assert.equal(d.columnNames(x), null);
    assert.equal(str(d.lastInsertRowid(x)), '');
    assert.equal(d.info(x, 1), null);
    assert.equal(d.getField(x, bytes('select 1')), null);
    assert.equal(d.list(), null);
  });

  await check('database.statement', 'a statement: prepare, columns, step through rows, values (a blob read as text keeps its zero bytes), finalize', async () => {
    const { d } = await fresh();
    d.open('db', 'a.db', 6);
    assert.equal(d.columns('db'), D.DATABASE_ERROR_NO_PREPARED_STATEMENT);
    assert.equal(d.step('db'), D.DATABASE_ERROR_NO_PREPARED_STATEMENT);
    assert.equal(d.exec('db', bytes("CREATE TABLE t (k INTEGER PRIMARY KEY, name, n, x, b, z); " +
      "INSERT INTO t VALUES (1, 'one', 1, 2.5, X'6162006364', NULL); " +
      "INSERT INTO t VALUES (2, 'two' || char(0) || 'hidden', -7, NULL, '', 0)")), OK);
    assert.equal(d.prepare('db', bytes('SELECT name, n, x, b, z FROM t ORDER BY k')), OK);
    assert.equal(d.prepare('db', bytes('SELECT 1')), D.DATABASE_ERROR_HAVE_PREPARED_STATEMENT);
    assert.equal(d.exec('db', bytes('DELETE FROM t')), D.DATABASE_ERROR_HAVE_PREPARED_STATEMENT);
    assert.equal(d.columns('db'), 5);
    assert.deepEqual([d.info('db', 2), d.info('db', 3), d.info('db', 4)], [true, false, 5]);
    assert.deepEqual([1, 2, 3, 4, 5, 0, 6].map((c) => str(d.columnName('db', c))), ['name', 'n', 'x', 'b', 'z', '', '']);
    assert.deepEqual(d.columnNames('db').items.map(str), ['name', 'n', 'x', 'b', 'z']);
    assert.equal(d.columnValue('db', 1), null);
    assert.equal(d.columnType('db', 1), D.DATABASE_ERROR_NO_VALID_ROW);
    assert.equal(d.step('db'), ROW);
    assert.deepEqual([1, 2, 3, 4, 5].map((c) => d.columnType('db', c)), [TEXT, 1, 2, BLOB, NULL]);
    assert.equal(str(d.columnText('db', 1)), 'one');
    assert.equal(d.columnValue('db', 2), 1);
    assert.equal(d.columnValue('db', 3), 2.5);
    assert.equal(str(d.columnValue('db', 4)), 'ab\x00cd');
    assert.equal(d.columnValue('db', 5), null);
    assert.equal(d.columnText('db', 5), null);
    // once a blob has been read as text, SQLite reports the column as text
    // (sqlite3_column_type after a conversion), as it does for MUSHclient
    assert.deepEqual([1, 2, 3, 4, 5].map((c) => d.columnType('db', c)), [TEXT, 1, 2, TEXT, NULL]);
    assert.equal(d.columnType('db', 0), D.DATABASE_ERROR_COLUMN_OUT_OF_RANGE);
    assert.equal(d.columnType('db', 6), D.DATABASE_ERROR_COLUMN_OUT_OF_RANGE);
    assert.equal(d.columnValue('db', 2.9), 1);
    assert.equal(d.columnValue('db', 0.5), null);
    const row = d.columnValues('db');
    assert.equal(row.items.length, 5);
    assert.equal(row.items[4], null);
    assert.equal(d.step('db'), ROW);
    assert.equal(str(d.columnValue('db', 1)), 'two\x00hidden');
    assert.equal(d.columnValue('db', 2), -7);
    assert.equal(str(d.columnValue('db', 4)), '');
    assert.equal(d.step('db'), DONE);
    assert.equal(d.info('db', 3), false);
    assert.equal(d.reset('db'), OK);
    assert.equal(d.step('db'), ROW);
    assert.equal(d.finalize('db'), OK);
    assert.deepEqual([d.info('db', 2), d.info('db', 4), d.columnNames('db'), d.info('db', 9)], [false, 0, null, null]);
    assert.equal(str(d.info('db', 1)), 'a.db');
    return 'differs from the stand-in: DatabaseColumnType of a blob column is 4 until its value is read, then 3 (SQLite converted it to text)';
  });

  await check('database.failed-prepare', 'a failed prepare keeps no statement; SQL with no statement is OK with none; a constraint failure comes from step with its real code', async () => {
    const { d } = await fresh();
    d.open('db', 'a.db', 6);
    assert.equal(d.prepare('db', bytes('selec')), ERROR);
    assert.equal(d.info('db', 2), false);
    assert.equal(d.prepare('db', bytes('-- nothing')), OK);
    assert.equal(d.info('db', 2), false);
    assert.equal(d.finalize('db'), D.DATABASE_ERROR_NO_PREPARED_STATEMENT);
    d.exec('db', bytes('CREATE TABLE t (k UNIQUE); INSERT INTO t VALUES (1)'));
    assert.equal(d.prepare('db', bytes('INSERT INTO t VALUES (1)')), OK);
    assert.equal(d.step('db'), CONSTRAINT);
    assert.equal(d.info('db', 3), false);
    assert.equal(str(d.error('db')), 'UNIQUE constraint failed: t.k');
    // finalizing a statement whose last step failed gives that code again
    assert.equal(d.finalize('db'), CONSTRAINT);
    return 'differs from the stand-in: DatabaseFinalize after a failed step returns 19 (the stand-in: 0)';
  });

  await check('database.error-text', "DatabaseError: MUSHclient's English for row and done, else SQLite's message", async () => {
    const { d } = await fresh();
    d.open('db', 'a.db', 6);
    assert.equal(str(d.error('db')), 'not an error');
    d.prepare('db', bytes('SELECT 1 UNION ALL SELECT 2'));
    d.step('db');
    const afterRow = str(d.error('db'));
    d.step('db');
    d.step('db');
    const afterDone = str(d.error('db'));
    d.finalize('db');
    assert.equal(afterRow, 'row ready');
    assert.equal(afterDone, 'finished');
    return 'sqlite3_errcode reports 100 after a row and 101 at the end, as the stand-in scripted it';
  });

  await check('database.get-field', 'DatabaseGetField: column 1 of the first row, finalized; nil when nothing comes back; a prepared statement is left alone', async () => {
    const { d, host } = await fresh();
    d.open('db', 'a.db', 6);
    d.exec('db', bytes('CREATE TABLE t (c); INSERT INTO t VALUES (42), (43)'));
    assert.equal(d.getField('db', bytes('select c from t order by c')), 42);
    assert.equal(d.info('db', 2), false);
    assert.equal(d.getField('db', bytes('select c from t where 0')), null);
    assert.equal(d.getField('db', bytes('bad')), null);
    d.prepare('db', bytes('select 1'));
    assert.equal(d.getField('db', bytes('select 2')), null);
    assert.equal(d.info('db', 2), true);
    assert.deepEqual(host.sqliteService.held, { connections: 1, statements: 1 });
  });

  await check('database.exec-changes-rowid-list-close', 'DatabaseExec, changes, the last row id beyond 2^53, the list in byte order, close finalizing first', async () => {
    const { d, host } = await fresh();
    d.open('zeta', 'z.db', 6);
    d.open('Alpha', 'a.db', 6);
    d.open('alpha', ':memory:', 6);
    assert.equal(d.exec('zeta', bytes('create table t (k integer primary key, v); insert into t values (1, 1); insert into t values (2, 2); insert into t values (9007199254740993, 3)')), OK);
    assert.equal(d.changes('zeta'), 1);
    assert.equal(d.totalChanges('zeta'), 3);
    assert.equal(str(d.lastInsertRowid('zeta')), '9007199254740993');
    assert.equal(d.exec('zeta', bytes('update t set v = 0')), OK);
    assert.equal(d.changes('zeta'), 3);
    assert.deepEqual(d.list().items.map(str), ['Alpha', 'alpha', 'zeta']);
    d.prepare('zeta', bytes('select k from t'));
    assert.equal(d.close('zeta'), OK);
    assert.equal(d.close('zeta'), D.DATABASE_ERROR_ID_NOT_FOUND);
    d.closeAll();
    assert.equal(d.list(), null);
    assert.deepEqual(host.sqliteService.held, { connections: 0, statements: 0 });
  });

  await check('database.registry', 'the registry: every Database* function, with tables in Lua\'s form', async () => {
    const { d } = await fresh();
    const reg = createDatabaseRegistry(d);
    assert.equal(DATABASE_FUNCTIONS.length, 21);
    const call = (name, ...args) => reg.functions[`world.${name}`].implementation({}, args);
    assert.equal(call('DatabaseOpen', bytes('db'), bytes('a.db'), 6), 0);
    call('DatabaseExec', bytes('db'), bytes("create table t (a, b, c); insert into t values (1, null, 'x')"));
    assert.equal(call('DatabasePrepare', bytes('db'), bytes('select a, b, c from t')), 0);
    assert.equal(call('DatabaseStep', bytes('db')), ROW);
    const row = call('DatabaseColumnValues', bytes('db'));
    assert.equal(row.array.length, 3);
    assert.deepEqual([row.array[0], row.array[1], str(row.array[2])], [1, null, 'x']);
    assert.deepEqual(call('DatabaseColumnNames', bytes('db')).array.map(str), ['a', 'b', 'c']);
    assert.equal(call('DatabaseColumnType', bytes('db'), 2), NULL);
    assert.equal(call('DatabaseFinalize', bytes('db')), 0);
    assert.equal(call('DatabaseClose', bytes('db')), 0);
  });

  // ---- the interface itself, on the store
  await check('store.persists', 'a database written through the interface is a file in the store, read again by a new host on the same backend after the first is gone; Lua\'s sqlite3 library reads the same file', async () => {
    const backend = new MemoryBackend();
    {
      const { host, storage } = await fresh(backend);
      const q = host.sqlite;
      const o = q.open(bytes('kept\\kept.db'), RW_CREATE);
      assert.equal(o.rc, CANTOPEN, 'the folder does not exist yet');
      q.close(o.db);
      assert.equal(storage.mkdir('kept'), undefined);
      const { rc, db } = q.open(bytes('kept\\kept.db'), RW_CREATE);
      assert.equal(rc, OK);
      assert.equal(q.exec(db, bytes("CREATE TABLE t (v); INSERT INTO t VALUES ('kept')")), OK);
      assert.equal(q.close(db), OK);
      const s = host.createState('world');
      const r = host.run(s, bytes(`local db = sqlite3.open("kept\\\\kept.db") for v in db:urows("SELECT v FROM t") do return v end`), bytes('=lua'));
      assert.equal(r.kind, 'ok');
      assert.equal(str(r.values[0]), 'kept');
      await storage.shutdown();
    }
    const { host } = await fresh(backend);
    const q = host.sqlite;
    const { rc, db } = q.open(bytes('C:\\MUSHclient\\kept\\kept.db'), 1);
    assert.equal(rc, OK);
    const p = q.prepare(db, bytes('SELECT v FROM t'));
    assert.equal(q.step(p.stmt), ROW);
    assert.equal(str(q.columnText(p.stmt, 0)), 'kept');
    assert.equal(q.exec(db, bytes("INSERT INTO t VALUES ('no')")), READONLY);
    q.finalize(p.stmt);
    q.close(db);
  });

  await check('store.two-databases-and-missing', 'two databases on the store at once; a missing file without the create flag', async () => {
    const { host, storage } = await fresh();
    const q = host.sqlite;
    const m = q.open(bytes('missing.db'), 2);
    assert.equal(m.rc, CANTOPEN);
    q.close(m.db);
    const a = q.open(bytes('a.db'), RW_CREATE).db, b = q.open(bytes('b.db'), RW_CREATE).db;
    q.exec(a, bytes('CREATE TABLE t (v); BEGIN; INSERT INTO t VALUES (1)'));
    q.exec(b, bytes('CREATE TABLE t (v); INSERT INTO t VALUES (2)'));
    assert.equal(q.exec(a, bytes('COMMIT')), OK);
    const sa = q.prepare(a, bytes('SELECT v FROM t')).stmt, sb = q.prepare(b, bytes('SELECT v FROM t')).stmt;
    assert.deepEqual([q.step(sa), q.step(sb), q.columnInt(sa, 0), q.columnInt(sb, 0)], [ROW, ROW, 1, 2]);
    q.finalize(sa); q.finalize(sb); q.close(a); q.close(b);
    assert.equal(host.openFiles, 0);
    assert.equal(typeof storage.stat('a.db'), 'object');
  });

  await check('store.dead-module-closes-files', "a module that dies with a database open: the store's files are closed, and a new host opens the database again", async () => {
    const backend = new MemoryBackend();
    const { loadVmHostWith } = await imp('vm-host/host.ts');
    const probe = (await import(new URL('../build/probe/webmush-vm.js', import.meta.url).href)).default;
    const r = await startStorage({ backend: 'memory', bundle: [] }, { memory: backend });
    const host = await loadVmHostWith(probe, { storage: r.storage }, { limitsOverride: { luaNesting: 50000 } });
    const q = host.sqlite;
    const { db } = q.open(bytes('dead.db'), RW_CREATE);
    q.exec(db, bytes('CREATE TABLE t (v); BEGIN; INSERT INTO t VALUES (1)'));
    assert.ok(host.openFiles > 0);
    const s = host.createState('world');
    assert.throws(() => host.run(s, bytes('local function g() return (string.gsub("x", "x", g)) end return g()'), bytes('=deep')));
    assert.equal(host.openFiles, 0);
    assert.throws(() => q.exec(db, bytes('COMMIT')), /dead/i);
    const next = await loadVmHost({ storage: r.storage });
    const n = next.sqlite;
    assert.equal(n.exec(db, bytes('SELECT 1')), MISUSE);
    const o = n.open(bytes('dead.db'), RW_CREATE);
    assert.equal(o.rc, OK);
    const p = n.prepare(o.db, bytes('SELECT count(*) FROM t'));
    assert.equal(n.step(p.stmt), ROW);
    const count = n.columnInt(p.stmt, 0);
    n.finalize(p.stmt); n.close(o.db);
    assert.equal(count, 0, 'the uncommitted row is rolled back from the journal');
    return 'the transaction left open by the dead module is rolled back when the database is next opened';
  });

  return rows;
}
