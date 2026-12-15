#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/tools/inspect-database.mjs -- opens a SQLite database file with
// WebMUSH's own module and store, and prints what SQLite reports about it:
// result codes and pragma answers only (journal mode, page size and count,
// the integrity check's verdict, the number of tables and of rows in each),
// never a table's name or any row's contents. Not part of the gate.
//
//   node vm/tools/inspect-database.mjs <database file> [<its -wal file>]
//
// The file is placed in the store's read-only bundle, as a database shipped
// with a world would be, and opened twice: read-only (the bundle's copy,
// unchanged) and read-write through Lua's sqlite3 library, as a plugin opens
// it (the player's copy). With a second argument, that file is placed beside
// it as its write-ahead log. Needs the built module (make -C vm build).
import { readFileSync } from 'node:fs';

const [file, walFile] = process.argv.slice(2);
if (!file) {
  console.error('usage: node vm/tools/inspect-database.mjs <database file> [<its -wal file>]');
  process.exit(2);
}
const ENGINE = new URL('../../engine/', import.meta.url);
const imp = (rel) => import(new URL(rel, ENGINE).href);
const { loadVmHost } = await imp('vm-host/host.ts');
const { startStorage } = await imp('storage/start.ts');

const bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const str = (u) => (u === null || u === undefined ? null : String.fromCharCode(...u));
const PATH = 'worlds\\inspected.db';
const FULL = 'C:\\MUSHclient\\' + PATH;

const data = new Uint8Array(readFileSync(file));
const bundle = [{ path: PATH, kind: 'file', data }];
if (walFile) bundle.push({ path: PATH + '-wal', kind: 'file', data: new Uint8Array(readFileSync(walFile)) });
const started = await startStorage({ backend: 'memory', bundle }, {});
if (started.kind !== 'started') throw new Error(started.kind);
const storage = started.storage;
const host = await loadVmHost({ storage });
const q = host.sqlite;

console.log(`file: ${data.length} bytes; header bytes 18 and 19 (1 rollback, 2 write-ahead): ${data[18]}, ${data[19]}`);

function report(label, flags) {
  const o = q.open(bytes(FULL), flags);
  console.log(`${label}: open ${o.rc}${o.rc ? ` (${str(q.errmsg(o.db))})` : ''}`);
  if (o.rc !== 0) { if (o.db) q.close(o.db); return; }
  const all = (sql) => {
    const p = q.prepare(o.db, bytes(sql));
    if (p.rc !== 0) return { rc: p.rc, rows: [] };
    const rows = [];
    let rc;
    while ((rc = q.step(p.stmt)) === 100) rows.push(str(q.columnText(p.stmt, 0)));
    q.finalize(p.stmt);
    return { rc: rc === 101 ? 0 : rc, rows };
  };
  const one = (sql) => { const r = all(sql); return r.rc ? `error ${r.rc}` : r.rows[0]; };
  console.log(`  journal_mode ${one('PRAGMA journal_mode')}, page_size ${one('PRAGMA page_size')}, page_count ${one('PRAGMA page_count')}, freelist_count ${one('PRAGMA freelist_count')}`);
  const ic = all('PRAGMA integrity_check');
  console.log(`  integrity_check: ${ic.rc ? `error ${ic.rc}` : ic.rows.length === 1 && ic.rows[0] === 'ok' ? 'ok' : `not ok (${ic.rows.length} lines)`}`);
  const names = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").rows;
  const counts = names.map((n) => one(`SELECT count(*) FROM "${n.replaceAll('"', '""')}"`));
  console.log(`  tables ${names.length}; rows per table (in name order, names not shown): ${counts.join(', ')}`);
  console.log(`  close ${q.close(o.db)}`);
}

report('read-only, the bundle\'s copy', 1);
const layer = (p) => { const s = storage.stat(p); return s.kind === 'error' ? 'absent' : `${s.layer}, ${s.size} bytes`; };
console.log(`  after: database ${layer(FULL)}; -wal ${layer(FULL + '-wal')}`);

// read-write, as a plugin opens it with Lua's sqlite3 library
const state = host.createState('inspect');
const r = host.run(state, bytes(`
  local db, code, message = sqlite3.open("${FULL.replaceAll('\\', '\\\\')}")
  if not db then return "open failed " .. tostring(code) .. " " .. tostring(message) end
  local function one(sql) local v for r in db:urows(sql) do v = r end return v end
  local out = "journal_mode " .. tostring(one("PRAGMA journal_mode"))
  out = out .. ", BEGIN IMMEDIATE " .. db:exec("BEGIN IMMEDIATE") .. ", ROLLBACK " .. db:exec("ROLLBACK")
  out = out .. ", integrity_check " .. (one("PRAGMA quick_check") == "ok" and "ok (quick)" or "not ok")
  return out .. ", close " .. db:close()`), bytes('=inspect'));
console.log(`read-write through Lua's sqlite3: ${r.kind === 'ok' ? str(r.values[0]) : r.kind}`);
console.log(`  after: database ${layer(FULL)}; -wal ${layer(FULL + '-wal')}`);
await storage.shutdown();
