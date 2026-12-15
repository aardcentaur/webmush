// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/sqlite.mjs -- SQLite's C interface for the host (the vm_sqlite_*
// exports, src/sqlite_service.c), called directly on the production module.
//
// Every test but the last runs on an instance in which no Lua state is ever
// made: the calls work without Lua, and nothing they do can reach Lua. The
// last checks the limit on LIKE and GLOB patterns, which applies to Lua's
// sqlite3 library as well.
// The stop test has the MAIN thread ask for the stop through the shared
// buffer 200 ms after the statement starts, as the page does.
import { Instance, pass } from './lib.mjs';

const OK = 0, ERROR = 1, READONLY = 8, INTERRUPT = 9, CANTOPEN = 14, CONSTRAINT = 19, ROW = 100, DONE = 101;
const INTEGER = 1, FLOAT = 2, TEXT = 3, BLOB = 4, NULL = 5;
const RO = 1, RW = 2, CREATE = 4;
const I_RUNNING = 0, I_STOP_REQ = 1, F_STOP_T = 1;

const enc = (s) => new TextEncoder().encode(s);
const hex = (u8) => Array.from(u8, (x) => x.toString(16).padStart(2, '0')).join(' ');

// The exports, with strings as bytes and C's out-parameters as results.
class Sql {
  constructor(M) { this.M = M; this.out = M._malloc(16); }
  cstr(bytes) { const p = this.M._malloc(bytes.length + 1); this.M.HEAPU8.set(bytes, p); this.M.HEAPU8[p + bytes.length] = 0; return p; }
  word(p) { return new DataView(this.M.HEAPU8.buffer).getUint32(p, true); }
  bytesAt(p, n) { return this.M.HEAPU8.slice(p, p + n); }
  cstrAt(p) { if (p === 0) return null; let e = p; while (this.M.HEAPU8[e] !== 0) e++; return this.M.HEAPU8.slice(p, e); }
  open(name, flags) { const p = this.cstr(enc(name)); const rc = this.M._vm_sqlite_open(p, flags, this.out); this.M._free(p); return { rc, db: this.word(this.out) }; }
  close(db) { return this.M._vm_sqlite_close(db); }
  prepare(db, sql) { const p = this.cstr(typeof sql === 'string' ? enc(sql) : sql); const rc = this.M._vm_sqlite_prepare(db, p, this.out); this.M._free(p); return { rc, stmt: this.word(this.out) }; }
  exec(db, sql) { const p = this.cstr(enc(sql)); const rc = this.M._vm_sqlite_exec(db, p); this.M._free(p); return rc; }
  step(s) { return this.M._vm_sqlite_step(s); }
  text(s, i) { const p = this.M._vm_sqlite_column_text(s, i, this.out); return p === 0 ? null : this.bytesAt(p, this.word(this.out)); }
  name(s, i) { return this.cstrAt(this.M._vm_sqlite_column_name(s, i)); }
  errmsg(db) { return new TextDecoder().decode(this.cstrAt(this.M._vm_sqlite_errmsg(db))); }
  rowid(db) { this.M._vm_sqlite_last_insert_rowid(db, this.out); return new DataView(this.M.HEAPU8.buffer).getBigInt64(this.out, true); }
}

async function fresh(opts = {}, limits = null) {
  const inst = await Instance.create(undefined, opts);
  if (limits) inst.M._vm_set_depth_limits(...limits);
  return { inst, M: inst.M, q: new Sql(inst.M) };
}

export async function run(ctx) {
  const rows = [];
  const check = (id, fn, detail) => {
    let ok = false, value = '';
    try { [ok, value] = fn(); } catch (e) { value = `threw ${e && e.stack || e}`; }
    rows.push(pass(id, ok, value, detail));
  };

  // ---- every call, on one connection
  {
    const { M, q } = await fresh();
    check('sqlite.every-call', () => {
      const o = q.open(':memory:', RW | CREATE);
      const db = o.db;
      const got = [];
      got.push(o.rc, db !== 0);
      got.push(q.exec(db, 'CREATE TABLE t (k INTEGER PRIMARY KEY, i, r, s, b, n); INSERT INTO t VALUES (1, 42, 2.5, \'x\', X\'00ff\', NULL); INSERT INTO t (i) VALUES (-7)'));
      got.push(M._vm_sqlite_changes(db), M._vm_sqlite_total_changes(db), q.rowid(db));
      const p = q.prepare(db, 'SELECT i, r, s, b, n, 1.0 AS one, 1 AS uno FROM t ORDER BY k');
      const s = p.stmt;
      got.push(p.rc, M._vm_sqlite_column_count(s), [0, 1, 2, 3, 4, 5, 6].map((i) => new TextDecoder().decode(q.name(s, i))).join(','));
      got.push(q.step(s));
      got.push([0, 1, 2, 3, 4, 5, 6].map((i) => M._vm_sqlite_column_type(s, i)).join(','));
      got.push(M._vm_sqlite_column_int(s, 0), M._vm_sqlite_column_double(s, 1), new TextDecoder().decode(q.text(s, 2)), hex(q.text(s, 3)), q.text(s, 4));
      got.push(M._vm_sqlite_column_double(s, 5), M._vm_sqlite_column_int(s, 6));
      got.push(q.step(s), M._vm_sqlite_column_int(s, 0), q.step(s));
      got.push(M._vm_sqlite_reset(s), q.step(s), M._vm_sqlite_finalize(s));
      got.push(M._vm_sqlite_errcode(db), q.errmsg(db));
      const empty = q.prepare(db, '  -- only a comment');
      got.push(empty.rc, empty.stmt, M._vm_sqlite_column_count(0));
      got.push(q.close(db));
      const want = [OK, true, OK, 1, 2, 2n, OK, 7, 'i,r,s,b,n,one,uno', ROW, `${INTEGER},${FLOAT},${TEXT},${BLOB},${NULL},${FLOAT},${INTEGER}`,
        42, 2.5, 'x', '00 ff', null, 1, 1, ROW, -7, DONE, OK, ROW, OK, OK, 'not an error', OK, 0, 0, OK];
      const g = got.map(String).join('|'), w = want.map(String).join('|');
      return [g === w, g];
    }, 'open, exec, changes, total_changes, last_insert_rowid, prepare, column_count/name/type/int/double/text, step to DONE, reset, finalize, errcode, errmsg, a statement-less prepare (OK, no statement), column_count(NULL) = 0, close');
  }

  // ---- text comes back as stored bytes
  {
    const { q } = await fresh();
    check('sqlite.text-bytes', () => {
      const { db } = q.open(':memory:', RW | CREATE);
      const s = q.prepare(db, "SELECT 'a' || char(0) || 'b', CAST(X'ff41c3' AS TEXT), CAST(X'e282ac' AS TEXT)").stmt;
      q.step(s);
      const v = [hex(q.text(s, 0)), hex(q.text(s, 1)), hex(q.text(s, 2))];
      q.M._vm_sqlite_finalize(s); q.close(db);
      return [v.join('|') === '61 00 62|ff 41 c3|e2 82 ac', v.join(' | ')];
    }, 'column_text with column_bytes gives every byte: a zero byte and what follows it, and bytes that are not valid UTF-8, unchanged');
  }

  // ---- row ids beyond 2^53
  {
    const { q } = await fresh();
    check('sqlite.rowid-64-bit', () => {
      const { db } = q.open(':memory:', RW | CREATE);
      const got = [];
      q.exec(db, 'CREATE TABLE t (k INTEGER PRIMARY KEY, v)');
      for (const k of ['9007199254740993', '9223372036854775807', '-9223372036854775808']) {
        q.exec(db, `INSERT INTO t VALUES (${k}, 1)`);
        got.push(q.rowid(db).toString());
      }
      const s = q.prepare(db, 'SELECT k FROM t WHERE k = 9007199254740993').stmt;
      q.step(s);
      const t = new TextDecoder().decode(q.text(s, 0));
      const int32 = q.M._vm_sqlite_column_int(s, 0);
      q.M._vm_sqlite_finalize(s); q.close(db);
      const v = `${got.join(',')} text ${t} int ${int32}`;
      return [v === '9007199254740993,9223372036854775807,-9223372036854775808 text 9007199254740993 int 1', v];
    }, 'last_insert_rowid written as 64 bits: 2^53 + 1 and both ends of the range exactly; column_int is the low 32 bits, as in C');
  }

  // ---- error paths
  {
    const { M, q } = await fresh();
    check('sqlite.constraint-from-step', () => {
      const { db } = q.open(':memory:', RW | CREATE);
      q.exec(db, 'CREATE TABLE t (k UNIQUE)');
      const got = [q.exec(db, 'INSERT INTO t VALUES (1)')];
      const s = q.prepare(db, 'INSERT INTO t VALUES (1)').stmt;
      got.push(q.step(s), M._vm_sqlite_errcode(db), q.errmsg(db), M._vm_sqlite_finalize(s));
      got.push(q.exec(db, 'INSERT INTO t VALUES (1)'), q.errmsg(db));
      q.close(db);
      const v = got.join('|');
      return [v === `0|${CONSTRAINT}|${CONSTRAINT}|UNIQUE constraint failed: t.k|${CONSTRAINT}|${CONSTRAINT}|UNIQUE constraint failed: t.k`, v];
    }, 'with prepare_v2, step returns the real code (19) at once; errcode and errmsg agree; finalize repeats it; exec gives the same');
    check('sqlite.missing-no-create', () => {
      const o = q.open('missing.db', RW);
      const v = `${o.rc} ${o.db !== 0} ${q.errmsg(o.db)} close ${q.close(o.db)}`;
      return [v === `${CANTOPEN} true unable to open database file close 0`, v];
    }, 'a missing file opened without SQLITE_OPEN_CREATE: SQLITE_CANTOPEN, with a connection to close');
    check('sqlite.read-only-refuses-write', () => {
      const w = q.open('ro.db', RW | CREATE);
      q.exec(w.db, 'CREATE TABLE t (v); INSERT INTO t VALUES (1)');
      q.close(w.db);
      const r = q.open('ro.db', RO);
      const got = [r.rc, q.exec(r.db, 'INSERT INTO t VALUES (2)'), q.errmsg(r.db)];
      const s = q.prepare(r.db, 'SELECT count(*) FROM t').stmt;
      got.push(q.step(s), M._vm_sqlite_column_int(s, 0), M._vm_sqlite_finalize(s), q.close(r.db));
      const v = got.join('|');
      return [v === `0|${READONLY}|attempt to write a readonly database|${ROW}|1|0|0`, v];
    }, 'a database opened SQLITE_OPEN_READONLY refuses a write with SQLITE_READONLY and still reads');
    check('sqlite.syntax-error', () => {
      const { db } = q.open(':memory:', RW | CREATE);
      const p = q.prepare(db, 'SELEC 1');
      const v = `${p.rc} ${p.stmt} ${q.errmsg(db)}`;
      q.close(db);
      return [v === `${ERROR} 0 near "SELEC": syntax error`, v];
    }, 'a statement that does not compile: SQLITE_ERROR, no statement, the message');
    check('sqlite.close-busy', () => {
      const { db } = q.open(':memory:', RW | CREATE);
      const s = q.prepare(db, 'SELECT 1').stmt;
      const v = `${q.close(db)} ${M._vm_sqlite_finalize(s)} ${q.close(db)}`;
      return [v === '5 0 0', v];
    }, 'sqlite3_close with a statement not finalized: SQLITE_BUSY and the connection stays open; after finalize it closes');
  }

  // ---- two databases at once
  {
    const { M, q } = await fresh();
    check('sqlite.two-databases', () => {
      const a = q.open('a.db', RW | CREATE).db, b = q.open('b.db', RW | CREATE).db;
      q.exec(a, 'CREATE TABLE t (v); INSERT INTO t VALUES (1), (2), (3)');
      q.exec(b, "CREATE TABLE t (v); INSERT INTO t VALUES ('x'), ('y')");
      const sa = q.prepare(a, 'SELECT v FROM t ORDER BY v').stmt, sb = q.prepare(b, 'SELECT v FROM t ORDER BY v').stmt;
      const seen = [];
      for (let i = 0; i < 4; i++) {
        const ra = q.step(sa), rb = q.step(sb);
        seen.push(`${ra === ROW ? M._vm_sqlite_column_int(sa, 0) : ra}/${rb === ROW ? new TextDecoder().decode(q.text(sb, 0)) : rb}`);
      }
      q.exec(a, 'INSERT INTO t VALUES (4)');
      seen.push(M._vm_sqlite_total_changes(a), M._vm_sqlite_total_changes(b));
      M._vm_sqlite_finalize(sa); M._vm_sqlite_finalize(sb);
      seen.push(q.close(a), q.close(b));
      const v = seen.join(' ');
      return [v === '1/x 2/y 3/101 101/x 4 2 0 0', v];
    }, 'two connections with a statement each, stepped in turn (a statement stepped after DONE starts again, as SQLite does); changes counted per connection');
  }

  // ---- the expression depth: the start-up setting, as for Lua's library
  for (const depth of [249, 437, 79]) {
    const { q } = await fresh({}, [200, 200, depth, 2]);
    check(`sqlite.expression-depth-${depth}`, () => {
      const { db } = q.open(':memory:', RW | CREATE);
      const nest = (n) => `SELECT ${'abs('.repeat(n)}1${')'.repeat(n)}`;
      const a = q.exec(db, nest(depth - 1));
      const b = q.exec(db, nest(depth)), m = q.errmsg(db);
      const c = q.exec(db, nest(5000)), m2 = q.errmsg(db);
      q.close(db);
      const v = `${a} ${b} ${m} / ${c} ${m2}`;
      const e = `Expression tree is too large (maximum depth ${depth})`;
      return [v === `0 ${ERROR} ${e} / ${ERROR} parser stack overflow`, v];
    }, `with the start-up setting ${depth}: ${depth - 1} nested calls run, ${depth} gives SQLite's own error; 5,000 stop the parser first (its stack is capped at three entries per level of the depth, patch 15)`);
  }

  // ---- LIKE and GLOB patterns: at most twice the expression depth, in bytes
  for (const depth of [249, 437, 79]) {
    const { inst, q } = await fresh({}, [200, 200, depth, 2]);
    check(`sqlite.like-pattern-limit-${depth}`, () => {
      const { db } = q.open(':memory:', RW | CREATE);
      const n = 2 * depth;
      const like = (k, op = 'LIKE', w = '%') => `SELECT '${'a'.repeat(k + 10)}' ${op} '${(w + 'a').repeat(k >> 1)}${k & 1 ? 'b' : ''}'`;
      const got = [q.exec(db, like(n)), q.exec(db, like(n + 1)), q.errmsg(db), q.exec(db, like(n, 'GLOB', '*')), q.exec(db, like(n + 1, 'GLOB', '*')),
        q.exec(db, like(49999)), q.errmsg(db)];
      q.close(db);
      const L = inst.newState();
      const r = inst.run(L, `local l = sqlite3.open_memory()
local function try(k) local rc = l:exec("SELECT '" .. string.rep("a", k + 10) .. "' LIKE '" .. string.rep("%a", math.floor(k / 2)) .. (k % 2 == 1 and "b" or "") .. "'") return rc == 0 and "ok" or l:errmsg() end
print(try(${n}), try(${n + 1}), try(49999))`);
      const v = `${got.join('|')} / lua: ${r.out.trim().replace(/\t/g, '|')}`;
      const e = 'LIKE or GLOB pattern too complex';
      return [v === `0|1|${e}|0|1|1|${e} / lua: ok|${e}|${e}`, v];
    }, `with expression depth ${depth}: a pattern of ${2 * depth} bytes matches, ${2 * depth + 1} bytes and 49,999 bytes ("%a" repeated, which nests one level per wildcard and killed the module at about 4,700 levels) give SQLite's own error, on the host's connections and on Lua's`);
  }

  // ---- stopping a long statement
  {
    const i32 = new Int32Array(ctx.sab, 0, 4);
    const f64 = new Float64Array(ctx.sab, 16, 2);
    let seq = 0, current = 0, lastStopped = null;
    const { M, q } = await fresh({
      bridgeRunBegin: () => { current = ++seq; Atomics.store(i32, I_RUNNING, current); },
      bridgeRunEnd: (_L, stopped) => { Atomics.store(i32, I_RUNNING, 0); lastStopped = !!stopped; current = 0; },
      bridgePollStop: () => (Atomics.load(i32, I_STOP_REQ) === current ? 1 : 0),
    });
    const now = () => performance.timeOrigin + performance.now();
    const { db } = q.open(':memory:', RW | CREATE);
    const ENDLESS = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c';
    for (const how of ['exec', 'step']) {
      check(`sqlite.stop-${how}`, () => {
        lastStopped = null;
        ctx.post({ type: 'stop-after', ms: 200 });
        let rc;
        if (how === 'exec') rc = q.exec(db, ENDLESS);
        else { const s = q.prepare(db, ENDLESS).stmt; rc = q.step(s); M._vm_sqlite_finalize(s); }
        const latency = now() - f64[F_STOP_T];
        const msg = q.errmsg(db);
        const stopped = lastStopped;
        const after = q.exec(db, 'SELECT 1');
        const v = `${rc} ${msg} after ${latency.toFixed(1)} ms; run ended stopped=${stopped}; next statement ${after}`;
        return [rc === INTERRUPT && msg === 'interrupted' && stopped === true && latency >= 0 && latency < 1000 && after === OK, v];
      }, `an endless statement (${how}), with no Lua state in the instance, ends with SQLITE_INTERRUPT within 1 s of the page's stop request; the connection works afterwards`);
      await ctx.sleep(20);
    }
    {
      await ctx.request({ type: 'stop-now' });
      check('sqlite.stale-stop', () => {
        const rc = q.exec(db, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 200000) SELECT count(*) FROM c');
        return [rc === OK, `${rc}`];
      }, 'a stop requested while nothing runs does not interrupt the next statement');
    }
    q.close(db);
  }
  return rows;
}
