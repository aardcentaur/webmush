// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The store seen from Lua: the module's file layer (Lua's io and os
// functions, loadfile, dofile, utils.readdir) and SQLite's file layer on
// the store, through the VM host, on the memory backend.
//
// Covers: a file and a SQLite row surviving a reload; a database copied with
// io.open while SQLite has it open; SQLite's default journal and sync, and
// write-ahead logging on request (more in sqlite-wal.test.ts); the
// nine corner cases where Windows' C library differs from a simple store,
// each with the value Windows recorded (the kit's files group); and files
// left open by a script or by a dead module being closed.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "../api/storage.ts";
import type { LuaValue, VmState } from "../api/vm.ts";
import { type HostImpl, loadVmHost, loadVmHostWith, VmDeadError } from "../vm-host/host.ts";
import { PROBE_FACTORY } from "../vm-host/testing.test.ts";
import { MemoryBackend } from "./memory-backend.ts";
import { startStorage } from "./start.ts";
import { bytes, ok, str } from "./support.test.ts";

const DIR = "C:\\MUSHclient\\worlds\\plugins\\";

async function store(backend = new MemoryBackend()): Promise<Storage> {
  const r = await startStorage({ backend: "memory", bundle: [] }, { memory: backend });
  if (r.kind !== "started") throw new Error(r.kind);
  return r.storage;
}

interface Lua {
  readonly host: HostImpl;
  readonly state: VmState;
  /** Runs `code`; its return values with byte strings as JavaScript strings. */
  run(code: string): unknown[];
}

async function lua(storage: Storage): Promise<Lua> {
  const host = await loadVmHost({ storage });
  const state = host.createState("test");
  const conv = (v: LuaValue): unknown => {
    if (v instanceof Uint8Array) return str(v);
    if (v !== null && typeof v === "object" && "array" in v) {
      const o: Record<string, unknown> = {};
      v.array.forEach((x, i) => (o[String(i + 1)] = conv(x)));
      for (const [k, x] of v.keyed) o[String(conv(k))] = conv(x);
      return o;
    }
    return v;
  };
  return {
    host,
    state,
    run(code: string) {
      const r = host.run(state, bytes(code), bytes("=test"));
      if (r.kind !== "ok") {
        throw new Error(`Lua failed: ${r.kind} ${"message" in r ? str(r.message) : ""}`);
      }
      return r.values.map(conv);
    },
  };
}

test("a file and a SQLite row written from Lua survive a reload of the store", async () => {
  const backend = new MemoryBackend();
  const s1 = await store(backend);
  const a = await lua(s1);
  a.run(`
    local f = assert(io.open("worlds\\\\plugins\\\\state\\\\kept.txt", "w"))
    f:write("first line\\nsecond line\\n")
    f:close()
    local db = assert(sqlite3.open("worlds\\\\plugins\\\\state\\\\kept.db"))
    assert(db:exec("CREATE TABLE t (k TEXT, v INTEGER); INSERT INTO t VALUES ('answer', 42)") == 0)
    db:close()`);
  a.host.closeState(a.state);
  await s1.shutdown();

  const s2 = await store(backend);
  const b = await lua(s2);
  assert.deepEqual(
    b.run(`
      local f = assert(io.open("worlds\\\\plugins\\\\state\\\\kept.txt", "rb"))
      local text = f:read("*a")
      f:close()
      local db = assert(sqlite3.open("worlds\\\\plugins\\\\state\\\\kept.db"))
      local v
      for row in db:nrows("SELECT v FROM t WHERE k = 'answer'") do v = row.v end
      db:close()
      return text, v`),
    ["first line\r\nsecond line\r\n", 42],
  );
  // the engine sees the same files
  assert.equal(str(ok(s2.readFile(DIR + "state\\kept.txt"))), "first line\r\nsecond line\r\n");
  await s2.shutdown();
});

test("a database SQLite has open is copied with io.open, and the copy is a sound database", async () => {
  const s = await store();
  const l = await lua(s);
  const [check, rows, journal] = l.run(`
    local path = "C:\\\\MUSHclient\\\\worlds\\\\mapper.db"
    local db = assert(sqlite3.open(path))
    assert(db:exec("CREATE TABLE rooms (id INTEGER PRIMARY KEY, name TEXT)") == 0)
    assert(db:exec("BEGIN") == 0)
    for i = 1, 500 do db:exec("INSERT INTO rooms (name) VALUES ('room " .. i .. "')") end
    assert(db:exec("COMMIT") == 0)
    -- still open in SQLite: copy it byte for byte
    local src = assert(io.open(path, "rb"))
    local data = src:read("*a")
    src:close()
    local dst = assert(io.open("C:\\\\MUSHclient\\\\worlds\\\\copy.db", "wb"))
    dst:write(data)
    dst:close()
    local copy = assert(sqlite3.open("C:\\\\MUSHclient\\\\worlds\\\\copy.db"))
    local check, n
    for row in copy:nrows("PRAGMA integrity_check") do check = row.integrity_check end
    for row in copy:nrows("SELECT count(*) AS n FROM rooms") do n = row.n end
    copy:close()
    db:close()
    local j = io.open(path .. "-journal")
    if j then j:close() end
    return check, n, j == nil`);
  assert.equal(check, "ok");
  assert.equal(rows, 500);
  assert.equal(journal, true, "no journal left after the commit");
  await s.shutdown();
});

test("SQLite keeps its defaults: a rollback journal during a write, a full sync; write-ahead logging when asked, in either locking mode", async () => {
  const s = await store();
  const l = await lua(s);
  const r = l.run(`
    local path = "C:\\\\MUSHclient\\\\worlds\\\\j.db"
    local db = assert(sqlite3.open(path))
    local function one(sql)
      local out
      for row in db:nrows(sql) do for _, v in pairs(row) do out = v end end
      return out
    end
    local mode, sync = one("PRAGMA journal_mode"), one("PRAGMA synchronous")
    db:exec("CREATE TABLE t (x)")
    db:exec("BEGIN")
    db:exec("INSERT INTO t VALUES (1)")
    local function exists(p) local f = io.open(p, "rb") if f then f:close() end return f ~= nil end
    local during = exists(path .. "-journal")
    db:exec("COMMIT")
    local after = exists(path .. "-journal")
    local wal = one("PRAGMA journal_mode=WAL")
    db:exec("PRAGMA locking_mode=EXCLUSIVE")
    local wal_exclusive = one("PRAGMA journal_mode=WAL")
    db:close()
    local m1, c1, e1 = sqlite3.open("C:\\\\MUSHclient\\\\no_such_dir\\\\x.db")
    local m2, c2, e2 = sqlite3.open("C:\\\\MUSHclient\\\\worlds")
    return mode, sync, during, after, wal, wal_exclusive, m1 == nil and e1, m2 == nil and e2`);
  assert.deepEqual(r, [
    "delete",
    2,
    true,
    false,
    "wal",
    "wal",
    "unable to open database file",
    "unable to open database file",
  ]);
  await s.shutdown();
});

// ---- the nine corner cases, from Lua, with the values Windows recorded ----

const SCRATCH = "C:\\\\MUSHclient\\\\worlds\\\\plugins\\\\scratch\\\\";

async function scratch(): Promise<{ s: Storage; l: Lua }> {
  const s = await store();
  ok(s.mkdir(DIR + "scratch"));
  ok(s.mkdir(DIR + "scratch\\dir_a"));
  const l = await lua(s);
  return { s, l };
}

test("corner case 1: the position in a text file after a line read is the byte offset (7, 8, 14)", async () => {
  const { l } = await scratch();
  const r = l.run(`
    local f = io.open("${SCRATCH}seek.txt", "wb") f:write("line1\\r\\nline2\\r\\nline3\\r\\n") f:close()
    f = io.open("${SCRATCH}seek.txt", "r")
    local t = { f:seek("cur"), f:read("*l"), f:seek("cur"), f:read(1), f:seek("cur"), f:read("*l"),
                f:seek("cur"), f:seek("set", 7), f:read("*l"), f:seek("end"), f:read("*l") }
    f:close()
    return t`);
  assert.deepEqual(r[0], {
    "1": 0,
    "2": "line1",
    "3": 7,
    "4": "l",
    "5": 8,
    "6": "ine2",
    "7": 14,
    "8": 7,
    "9": "line2",
    "10": 21,
  });
});

test("corner case 2: writing on a handle opened for reading gives nil, 'Bad file descriptor', 9", async () => {
  const { l } = await scratch();
  const r = l.run(`
    local f = io.open("${SCRATCH}plain.txt", "w") f:write("x") f:close()
    f = io.open("${SCRATCH}plain.txt", "r")
    local a, b, c = f:write("x")
    f:close()
    local w = io.open("${SCRATCH}plain.txt", "a")
    local d, e, g = w:read("*a")
    w:close()
    return a, b, c, d, e, g`);
  assert.deepEqual(r, [null, "Bad file descriptor", 9, null, "Bad file descriptor", 9]);
});

test("corner case 3: a trailing backslash on a new file's name creates the file", async () => {
  const { s, l } = await scratch();
  const r = l.run(`
    local f, m, c = io.open("${SCRATCH}trail.txt\\\\", "w")
    if f then f:close() end
    return f ~= nil, m, c`);
  assert.deepEqual(r, [true, null, null]);
  assert.equal(ok(s.stat(DIR + "scratch\\trail.txt")).size, 0);
});

test("corner case 4: a folder opened with a trailing backslash gives 2; without it 13", async () => {
  const { l } = await scratch();
  const r = l.run(`
    return { io.open("${SCRATCH}dir_a\\\\", "r") }, { io.open("${SCRATCH}dir_a", "w") }`);
  assert.deepEqual(r, [
    { "2": `${DIR}scratch\\dir_a\\: No such file or directory`, "3": 2 },
    { "2": `${DIR}scratch\\dir_a: Permission denied`, "3": 13 },
  ]);
});

test("corner case 5: NUL and nul.txt are the null device; readdir('nul*') matches nothing", async () => {
  const { l } = await scratch();
  const r = l.run(`
    local a = io.open("${SCRATCH}NUL", "w") a:write("gone") a:close()
    local b = io.open("${SCRATCH}nul.txt", "w") b:write("gone") b:close()
    local c = io.open("${SCRATCH}nul.txt", "r")
    local text = c:read("*a")
    c:close()
    return text, utils.readdir("${SCRATCH}nul*")`);
  assert.deepEqual(r, ["", null, "File specification could not be matched"]);
});

test("corner case 6: 'a:b.txt' is a stream of an empty file 'a'", async () => {
  const { l } = await scratch();
  const r = l.run(`
    local f = assert(io.open("${SCRATCH}a:b.txt", "w")) f:write("in the stream") f:close()
    local t = utils.readdir("${SCRATCH}a*")
    local g = io.open("${SCRATCH}a:b.txt", "r") local inside = g:read("*a") g:close()
    return t.a.size, t["a:b.txt"] == nil, inside`);
  assert.deepEqual(r, [0, true, "in the stream"]);
});

test("corner case 7: a name of 300 characters gives 'No such file or directory', 2", async () => {
  const { l } = await scratch();
  const r = l.run(`
    local _, m, c = io.open("${SCRATCH}" .. string.rep("x", 300) .. ".txt", "w")
    return m:sub(-27), c`);
  assert.deepEqual(r, [": No such file or directory", 2]);
});

test("corner case 8: readdir('*.') lists '.', '..' and the names without a dot", async () => {
  const { l } = await scratch();
  const r = l.run(`
    local f = io.open("${SCRATCH}a", "w") f:close()
    f = io.open("${SCRATCH}x.txt", "w") f:close()
    local names = {}
    for name in pairs(utils.readdir("${SCRATCH}*.")) do names[#names + 1] = name end
    table.sort(names)
    return table.concat(names, " ")`);
  assert.deepEqual(r, [". .. a dir_a"]);
});

test("corner case 9: the listing holds what Windows' holds (no NUL or nul.txt; trail.txt and a)", async () => {
  const { l } = await scratch();
  const r = l.run(`
    io.open("${SCRATCH}NUL", "w"):close()
    io.open("${SCRATCH}nul.txt", "w"):close()
    io.open("${SCRATCH}trail.txt\\\\", "w"):close()
    io.open("${SCRATCH}a:b.txt", "w"):close()
    local names = {}
    for name, attr in pairs(utils.readdir("${SCRATCH}*")) do
      names[#names + 1] = name .. (attr.directory and "/" or "")
    end
    table.sort(names)
    return table.concat(names, " ")`);
  assert.deepEqual(r, ["../ ./ a dir_a/ trail.txt"]);
});

// ---- the rest of the layer ----

test("text and binary modes, Ctrl-Z, error numbers and texts, as the Windows C library's", async () => {
  const { l } = await scratch();
  const r = l.run(`
    local f = io.open("${SCRATCH}t.txt", "w") f:write("a\\nb\\26c\\n") f:close()
    local raw = io.open("${SCRATCH}t.txt", "rb"):read("*a")
    local text = io.open("${SCRATCH}t.txt", "r"):read("*a")
    local _, m1, c1 = io.open("${SCRATCH}missing.txt")
    local _, m2, c2 = os.remove("${SCRATCH}missing.txt")
    local _, m3, c3 = os.rename("${SCRATCH}t.txt", "${SCRATCH}dir_a")
    local ok, e = pcall(dofile, "${SCRATCH}missing.lua")
    return raw, text, m1, c1, m2, c2, c3, e`);
  assert.deepEqual(r, [
    "a\r\nb\x1ac\r\n",
    "a\nb",
    `${DIR}scratch\\missing.txt: No such file or directory`,
    2,
    `${DIR}scratch\\missing.txt: No such file or directory`,
    2,
    17,
    `cannot open ${DIR}scratch\\missing.lua: No such file or directory`,
  ]);
});

test("loadfile, dofile and require read through the store, in text mode", async () => {
  const s = await store();
  ok(s.writeFile("C:\\MUSHclient\\lua\\mymod.lua", bytes("return { answer = 42 }\r\n\x1agarbage")));
  ok(s.writeFile("C:\\MUSHclient\\worlds\\run.lua", bytes("#!shebang\r\nreturn 'ran'\r\n")));
  const l = await lua(s);
  assert.deepEqual(
    l.run(`
      package.path = "C:\\\\MUSHclient\\\\lua\\\\?.lua"
      return require("mymod").answer, dofile("worlds\\\\run.lua"), loadfile("worlds\\\\run.lua")()`),
    [42, "ran", "ran"],
  );
});

test("io.tmpfile is an anonymous file; os.tmpname names a file that does not exist yet", async () => {
  const s = await store();
  const l = await lua(s);
  const [read, name, exists, written] = l.run(`
    local t = io.tmpfile()
    t:write("scratch\\n")
    t:seek("set")
    local read = t:read("*a")
    t:close()
    local name = os.tmpname()
    local exists = io.open(name) ~= nil
    local f = assert(io.open(name, "w")) f:write("x") f:close()
    return read, name, exists, io.open(name):read("*a")`);
  assert.equal(read, "scratch\n");
  assert.match(String(name), /^C:\\MUSHclient\\temp\\s[0-9a-v]+\.\d+$/);
  assert.equal(exists, false);
  assert.equal(written, "x");
  assert.equal(l.host.openFiles, 1, "only the last io.open is still open (until collected)");
});

test("io.read on stdin gives nil; io.write to stdout is discarded", async () => {
  const s = await store();
  const l = await lua(s);
  assert.deepEqual(l.run(`return io.read("*l"), io.write("x"), io.stdout:write("y")`), [
    null,
    true,
    true,
  ]);
});

test("files a script leaves open are closed with its state, and when the module dies", async () => {
  const s = await store();
  const l = await lua(s);
  l.run(`held = io.open("C:\\\\MUSHclient\\\\worlds\\\\held.txt", "w") held:write("x")`);
  assert.equal(l.host.openFiles, 1);
  assert.equal(s.remove("C:\\MUSHclient\\worlds\\held.txt")?.errno, 13, "open: cannot remove");
  l.host.closeState(l.state);
  assert.equal(l.host.openFiles, 0);
  assert.equal(str(ok(s.readFile("C:\\MUSHclient\\worlds\\held.txt"))), "x");
  ok(s.remove("C:\\MUSHclient\\worlds\\held.txt"));

  const h = await loadVmHostWith(
    PROBE_FACTORY,
    { storage: s },
    {
      limitsOverride: { luaNesting: 50000, parserNesting: 50000 },
    },
  );
  const st = h.createState("doomed");
  const opened = h.run(
    st,
    bytes(`held = io.open("C:\\\\MUSHclient\\\\worlds\\\\held2.txt", "w")`),
    bytes("=x"),
  );
  assert.equal(opened.kind, "ok");
  assert.equal(s.remove("C:\\MUSHclient\\worlds\\held2.txt")?.errno, 13, "open: cannot remove");
  assert.throws(
    () =>
      h.run(
        st,
        bytes(`local function g() return (string.gsub("x", "x", function () return g() end)) end
return g()`),
        bytes("=deep"),
      ),
    VmDeadError,
  );
  assert.equal(h.openFiles, 0);
  assert.equal(
    s.remove("C:\\MUSHclient\\worlds\\held2.txt"),
    undefined,
    "closed with the dead module",
  );
});
