// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// When the browser's quota is reached: a backend that refuses to grow past a
// set size, and Lua's file functions and SQLite on top of it, through the VM
// host. Each must fail as a full disk fails on Windows (the C library's
// "No space left on device", errno 28; SQLite's "database or disk is full",
// code 13) and never as a JavaScript error, and what was stored before must
// be intact afterwards.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "../api/storage.ts";
import type { LuaValue } from "../api/vm.ts";
import { loadVmHost } from "../vm-host/host.ts";
import { MemoryBackend } from "./memory-backend.ts";
import { startStorage } from "./start.ts";
import { bytes, str } from "./support.test.ts";

async function store(backend: MemoryBackend): Promise<Storage> {
  const r = await startStorage({ backend: "memory", bundle: [] }, { memory: backend });
  if (r.kind !== "started") throw new Error(r.kind);
  return r.storage;
}

function plain(v: LuaValue): unknown {
  return v instanceof Uint8Array ? str(v) : v;
}

test("a full store: Lua's writes fail with errno 28 as values, SQLite with code 13, nothing thrown", async () => {
  const backend = new MemoryBackend();
  const storage = await store(backend);
  const host = await loadVmHost({ storage });
  const state = host.createState("test");
  const run = (code: string): unknown[] => {
    const r = host.run(state, bytes(code), bytes("=space"));
    if (r.kind !== "ok") {
      throw new Error(JSON.stringify(r, (_k, x) => (x instanceof Uint8Array ? str(x) : x)));
    }
    return r.values.map(plain);
  };
  run(`
    local f = assert(io.open("kept.txt", "w")); f:write("kept\\n"); f:close()
    db = assert(sqlite3.open("kept.db"))
    assert(db:exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('first')") == 0)`);

  // the browser refuses to grow the site's files any further
  backend.quotaBytes = backend.bytes();

  // a big write: buffered by the C library, refused when it reaches the store
  const [w1, w2, w3, c1, c2, c3] = run(`
    local f = assert(io.open("big.txt", "wb"))
    local a, b, c = f:write(string.rep("x", 100000))
    local d, e, g = f:close()
    return a, b, c, d, e, g`);
  // larger than the C library's buffer: the write itself fails
  assert.deepEqual(
    [w1, w2, w3, c1, c2, c3],
    [null, "No space left on device", 28, true, null, null],
  );
  // a small write is buffered, and the failure comes when the file is closed
  const small = run(`
    local f = assert(io.open("small.txt", "w"))
    local a = f:write("a few bytes")
    local d, e, g = f:close()
    return a, d, e, g`);
  assert.deepEqual(small, [true, null, "No space left on device", 28]);

  // a SQLite insert that needs new pages
  const [rc, code, msg] = run(`
    local rc = db:exec("INSERT INTO t VALUES ('" .. string.rep("y", 50000) .. "')")
    return rc, db:errcode(), db:errmsg()`);
  assert.equal(rc, 13);
  assert.equal(code, 13);
  assert.equal(msg, "database or disk is full");

  // room again: what was stored before is intact, and the database still works
  backend.quotaBytes = Infinity;
  const [kept, rows, check] = run(`
    local f = assert(io.open("kept.txt", "r")); local k = f:read("*l"); f:close()
    local n
    for r in db:nrows("SELECT count(*) AS n FROM t") do n = r.n end
    local ok
    for r in db:nrows("PRAGMA integrity_check") do ok = r.integrity_check end
    db:close()
    return k, n, ok`);
  assert.equal(kept, "kept");
  assert.equal(rows, 1);
  assert.equal(check, "ok");
  host.closeState(state);
});

test("the store says when a write first fails for want of room, and when writes happen", async () => {
  const backend = new MemoryBackend();
  let full = 0;
  let writes = 0;
  const r = await startStorage(
    {
      backend: "memory",
      bundle: [],
      onNoSpace: () => full++,
      onWrite: () => writes++,
    },
    { memory: backend },
  );
  if (r.kind !== "started") throw new Error(r.kind);
  const s = r.storage;
  assert.equal(s.writeFile("a.txt", new Uint8Array(10)), undefined);
  assert.ok(writes > 0, "a write is reported");
  assert.equal(full, 0);
  backend.quotaBytes = backend.bytes();
  const big = new Uint8Array(100_000);
  assert.equal((s.writeFile("b.txt", big) as { errno: number }).errno, 28);
  assert.equal((s.writeFile("c.txt", big) as { errno: number }).errno, 28);
  assert.equal(full, 1, "told once, not at every failure");
  // room comes back, a write succeeds, and the next failure is told again
  backend.quotaBytes = null;
  assert.equal(s.writeFile("a.txt", new Uint8Array(5)), undefined);
  backend.quotaBytes = backend.bytes();
  assert.equal((s.writeFile("d.txt", big) as { errno: number }).errno, 28);
  assert.equal(full, 2);
});
