// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The Database* world functions end to end, as a plugin calls them: Lua on the
// production VM module, the function table of `createDatabaseRegistry` bound
// as world functions, SQLite's own C calls through `VmHost.sqlite`, and the
// store over its memory backend for the files.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "../api/storage.ts";
import type { LuaValue, VmResult, VmState } from "../api/vm.ts";
import type { WorldArg, WorldReturn } from "../api/world.ts";
import { type HostImpl, loadVmHost } from "../vm-host/host.ts";
import { bindStandIns, type StandIn } from "../vm-host/testing.test.ts";
import type { Databases } from "./database.ts";
import { MemoryBackend } from "./memory-backend.ts";
import { createDatabaseFunctions, DATABASE_FUNCTIONS } from "./registry.ts";
import { startStorage } from "./start.ts";
import { bytes, ok, str } from "./support.test.ts";

const OK = 0,
  ERROR = 1,
  INTERRUPT = 9,
  CANTOPEN = 14,
  CONSTRAINT = 19,
  MISUSE = 21;
const ROW = 100,
  DONE = 101;

async function store(backend = new MemoryBackend()): Promise<Storage> {
  const r = await startStorage({ backend: "memory", bundle: [] }, { memory: backend });
  if (r.kind !== "started") throw new Error(r.kind);
  return r.storage;
}

interface Rig {
  readonly host: HostImpl;
  readonly state: VmState;
  readonly databases: Databases;
  /** Runs `code`; its return values, byte strings as JavaScript strings and tables as objects. */
  run(code: string): unknown[];
  /** The raw result of a run, for a run that does not end ok. */
  runRaw(code: string): VmResult;
}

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

/** A host on `storage` with every Database* function bound, as the engine will bind them. */
async function rig(
  storage: Storage,
  before: Readonly<Record<string, (host: HostImpl) => void>> = {},
  observe: (name: string, result: WorldReturn) => void = () => {},
): Promise<Rig> {
  const host = await loadVmHost({ storage });
  const { registry, forHost } = createDatabaseFunctions();
  const databases = forHost(host);
  const functions: Record<string, StandIn> = {};
  for (const name of DATABASE_FUNCTIONS) {
    const entry = registry.functions[`world.${name}`];
    if (entry === undefined || entry.status !== "done") {
      throw new Error(`${name} is not done`);
    }
    const hook = before[name];
    functions[name] = (state, args: readonly WorldArg[]): WorldReturn => {
      hook?.(host);
      const result = entry.implementation(
        {
          state,
          owner: "world",
          host,
          name,
          argumentCount: args.length,
        },
        args,
      );
      observe(name, result);
      return result;
    };
  }
  bindStandIns(host, functions);
  const state = host.createState("world");
  const runRaw = (code: string): VmResult => host.run(state, bytes(code), bytes("=plugin"));
  return {
    host,
    state,
    databases,
    runRaw,
    run(code) {
      const r = runRaw(code);
      if (r.kind !== "ok") {
        throw new Error(`Lua failed: ${r.kind} ${"message" in r ? str(r.message) : ""}`);
      }
      return r.values.map(conv);
    },
  };
}

test("every Database* function is bound and callable from Lua", async () => {
  const r = await rig(await store());
  assert.equal(DATABASE_FUNCTIONS.length, 21);
  const [missing] = r.run(
    `local m = {} for _, n in ipairs({${DATABASE_FUNCTIONS.map((n) => `"${n}"`).join(
      ",",
    )}}) do if type(_G[n]) ~= "function" then m[#m + 1] = n end end return table.concat(m, ",")`,
  );
  assert.equal(missing, "");
});

test("open, exec, prepare, step through rows, every column reader, finalize, close", async () => {
  const r = await rig(await store());
  const [text] = r.run(`
    local out = {}
    local function line(...)
      local t = {}
      for i = 1, select("#", ...) do t[i] = tostring((select(i, ...))) end
      out[#out + 1] = table.concat(t, " ")
    end
    line("open", DatabaseOpen("db", "plugin.db", 6))
    line("create", DatabaseExec("db", "CREATE TABLE t (k INTEGER PRIMARY KEY, name TEXT, n INTEGER, x REAL, b BLOB, z)"))
    line("insert", DatabaseExec("db", "INSERT INTO t VALUES (1, 'one', 42, 2.5, X'6162006364', NULL)"))
    line("changes", DatabaseChanges("db"), DatabaseTotalChanges("db"), DatabaseLastInsertRowid("db"))
    line("insert", DatabaseExec("db", "INSERT INTO t VALUES (2, 'two', -7, NULL, X'', 0)"))
    line("totals", DatabaseTotalChanges("db"), DatabaseLastInsertRowid("db"))
    line("prepare", DatabasePrepare("db", "SELECT name, n, x, b, z FROM t ORDER BY k"))
    line("info", DatabaseColumns("db"), DatabaseInfo("db", 2), DatabaseInfo("db", 3), DatabaseInfo("db", 4))
    line("names", DatabaseColumnName("db", 1), DatabaseColumnName("db", 5), "[" .. DatabaseColumnName("db", 6) .. "]")
    local names = DatabaseColumnNames("db")
    line("namelist", #names, names[1], names[5])
    line("before", DatabaseColumnType("db", 1), DatabaseColumnValue("db", 1), DatabaseColumnText("db", 1), DatabaseColumnValues("db"))
    line("step", DatabaseStep("db"), DatabaseInfo("db", 3))
    line("types-before-text", DatabaseColumnType("db", 1), DatabaseColumnType("db", 2), DatabaseColumnType("db", 3),
         DatabaseColumnType("db", 4), DatabaseColumnType("db", 5))
    line("values", DatabaseColumnText("db", 1), DatabaseColumnValue("db", 2), DatabaseColumnValue("db", 3))
    line("blob", DatabaseColumnValue("db", 4), DatabaseColumnText("db", 5), DatabaseColumnValue("db", 5))
    local row = DatabaseColumnValues("db")
    line("row", row[1], row[2], row[3], row[4], row[5])
    line("types-after-text", DatabaseColumnType("db", 4))
    line("range", DatabaseColumnType("db", 0), DatabaseColumnType("db", 6))
    line("step", DatabaseStep("db"))
    local row2 = DatabaseColumnValues("db")
    line("row2", row2[1], row2[2], row2[3], "[" .. row2[4] .. "]", row2[5])
    line("done", DatabaseStep("db"), DatabaseInfo("db", 3), DatabaseColumnValue("db", 1))
    line("reset", DatabaseReset("db"), DatabaseStep("db"), DatabaseColumnValue("db", 1))
    line("busy", DatabasePrepare("db", "SELECT 1"), DatabaseExec("db", "DELETE FROM t"))
    line("finalize", DatabaseFinalize("db"), DatabaseInfo("db", 2), DatabaseColumns("db"), DatabaseStep("db"))
    line("getfield", DatabaseGetField("db", "SELECT n FROM t WHERE k = 2"), DatabaseGetField("db", "SELECT n FROM t WHERE k = 99"))
    line("after-getfield", DatabaseInfo("db", 2))
    line("file", DatabaseInfo("db", 1), DatabaseInfo("db", 9))
    local list = DatabaseList()
    line("list", #list, list[1])
    line("close", DatabaseClose("db"), DatabaseClose("db"), DatabaseList())
    return table.concat(out, "\\n")`);
  assert.deepEqual(String(text).split("\n"), [
    "open 0",
    "create 0",
    "insert 0",
    "changes 1 1 1",
    "insert 0",
    "totals 2 2",
    "prepare 0",
    "info 5 true false 5",
    "names name z []",
    "namelist 5 name z",
    "before -5 nil nil nil",
    `step ${ROW} true`,
    // text, integer, real, blob, null
    "types-before-text 3 1 2 4 5",
    "values one 42 2.5",
    // The blob is read as text and keeps its zero bytes.
    "blob ab\0cd nil nil",
    "row one 42 2.5 ab\0cd nil",
    // SQLite types a blob column as text once it has been read as text
    "types-after-text 3",
    "range -7 -7",
    `step ${ROW}`,
    // NULL leaves a hole; an empty blob is an empty string
    "row2 two -7 nil [] 0",
    `done ${DONE} false nil`,
    `reset 0 ${ROW} one`,
    "busy -3 -3",
    "finalize 0 false -4 -4",
    "getfield -7 nil",
    "after-getfield false",
    "file plugin.db nil",
    "list 1 db",
    "close 0 -1 nil",
  ]);
});

test("the error cases return MUSHclient's codes and DatabaseError's words", async () => {
  const r = await rig(await store());
  const [text] = r.run(`
    local out = {}
    local function line(...)
      local t = {}
      for i = 1, select("#", ...) do t[i] = tostring((select(i, ...))) end
      out[#out + 1] = table.concat(t, " ")
    end
    -- an unknown name
    line("unknown", DatabaseClose("x"), DatabasePrepare("x", "select 1"), DatabaseStep("x"),
         DatabaseExec("x", "select 1"), DatabaseColumns("x"), DatabaseColumnType("x", 1))
    line("unknown-words", DatabaseError("x"), "[" .. DatabaseColumnName("x", 1) .. "]",
         DatabaseColumnText("x", 1), DatabaseColumnValues("x"), DatabaseColumnNames("x"),
         DatabaseInfo("x", 1), "[" .. DatabaseLastInsertRowid("x") .. "]", DatabaseGetField("x", "select 1"))
    line("none-open", DatabaseList())
    -- a failed open leaves no name behind
    line("missing-folder", DatabaseOpen("bad", "nowhere\\\\x.db", 6), DatabaseError("bad"), DatabaseList())
    line("readonly-missing", DatabaseOpen("ro", "absent.db", 1), DatabaseList())
    line("no-access-flags", DatabaseOpen("nf", "nf.db", 4), DatabaseList())
    -- the same name: same file is fine, another file is -6
    line("open", DatabaseOpen("db", "a.db"), DatabaseOpen("db", "a.db"), DatabaseOpen("db", "b.db"))
    line("already", DatabaseError("db"))
    -- a statement that does not compile
    line("syntax", DatabasePrepare("db", "selec 1"), DatabaseInfo("db", 2), DatabaseError("db"))
    line("exec-syntax", DatabaseExec("db", "selec 1"), DatabaseError("db"))
    line("nothing", DatabasePrepare("db", "-- nothing"), DatabaseInfo("db", 2), DatabaseFinalize("db"))
    -- steps without a prepared statement
    line("no-statement", DatabaseStep("db"), DatabaseReset("db"), DatabaseColumns("db"), DatabaseFinalize("db"))
    DatabaseExec("db", "CREATE TABLE t (k UNIQUE); INSERT INTO t VALUES (1)")
    line("constraint", DatabasePrepare("db", "INSERT INTO t VALUES (1)"), DatabaseStep("db"),
         DatabaseInfo("db", 3), DatabaseError("db"))
    -- finalizing a statement whose last step failed gives that step's code
    line("finalize-failed", DatabaseFinalize("db"))
    line("exec-constraint", DatabaseExec("db", "INSERT INTO t VALUES (1)"), DatabaseError("db"))
    line("rows", DatabasePrepare("db", "SELECT 1 UNION ALL SELECT 2"), DatabaseStep("db"), DatabaseError("db"))
    line("rows-done", DatabaseStep("db"), DatabaseStep("db"), DatabaseError("db"))
    -- close finalizes an open statement
    line("close", DatabaseClose("db"), DatabaseClose("db"), DatabaseError("db"))
    return table.concat(out, "\\n")`);
  assert.deepEqual(String(text).split("\n"), [
    "unknown -1 -1 -1 -1 -1 -1",
    "unknown-words database id not found [] nil nil nil nil [] nil",
    "none-open nil",
    `missing-folder ${CANTOPEN} database id not found nil`,
    `readonly-missing ${CANTOPEN} nil`,
    `no-access-flags ${MISUSE} nil`,
    "open 0 0 -6",
    // the refusal is only a return value: the connection holds no error
    "already not an error",
    `syntax ${ERROR} false near "selec": syntax error`,
    `exec-syntax ${ERROR} near "selec": syntax error`,
    "nothing 0 false -4",
    "no-statement -4 -4 -4 -4",
    `constraint 0 ${CONSTRAINT} false UNIQUE constraint failed: t.k`,
    `finalize-failed ${CONSTRAINT}`,
    `exec-constraint ${CONSTRAINT} UNIQUE constraint failed: t.k`,
    `rows 0 ${ROW} row ready`,
    `rows-done ${ROW} ${DONE} finished`,
    "close 0 -1 database id not found",
  ]);
});

test("two databases at once, each with its own statement, listed in byte order", async () => {
  const s = await store();
  const r = await rig(s);
  const [text] = r.run(`
    local out = {}
    local function line(...)
      local t = {}
      for i = 1, select("#", ...) do t[i] = tostring((select(i, ...))) end
      out[#out + 1] = table.concat(t, " ")
    end
    DatabaseOpen("zeta", "z.db")
    DatabaseOpen("Alpha", "a.db")
    DatabaseOpen("mem", ":memory:")
    DatabaseExec("zeta", "CREATE TABLE t (v); INSERT INTO t VALUES ('z1'), ('z2')")
    DatabaseExec("Alpha", "CREATE TABLE t (v); INSERT INTO t VALUES ('a1'), ('a2')")
    DatabaseExec("mem", "CREATE TABLE t (v); INSERT INTO t VALUES ('m1')")
    DatabasePrepare("zeta", "SELECT v FROM t ORDER BY v")
    DatabasePrepare("Alpha", "SELECT v FROM t ORDER BY v")
    -- interleaved: each database has its own statement and its own row
    line("steps", DatabaseStep("zeta"), DatabaseStep("Alpha"), DatabaseColumnText("zeta", 1), DatabaseColumnText("Alpha", 1))
    line("steps", DatabaseStep("zeta"), DatabaseColumnText("zeta", 1), DatabaseColumnText("Alpha", 1))
    -- a statement on one does not block the other
    line("exec-other", DatabaseExec("mem", "INSERT INTO t VALUES ('m2')"), DatabaseExec("zeta", "DELETE FROM t"))
    line("changes", DatabaseChanges("mem"), DatabaseTotalChanges("mem"), DatabaseTotalChanges("Alpha"))
    local list = DatabaseList()
    line("list", #list, list[1], list[2], list[3])
    line("close-one", DatabaseClose("zeta"), DatabaseColumnText("Alpha", 1))
    return table.concat(out, "\\n")`);
  assert.deepEqual(String(text).split("\n"), [
    `steps ${ROW} ${ROW} z1 a1`,
    "steps 100 z2 a1",
    "exec-other 0 -3",
    "changes 1 2 2",
    "list 3 Alpha mem zeta",
    "close-one 0 a1",
  ]);
  // each file is separate in the store; the in-memory one is not a file
  assert.equal(typeof s.stat("C:\\MUSHclient\\z.db"), "object");
  assert.equal(typeof s.stat("C:\\MUSHclient\\a.db"), "object");
  assert.ok(ok(s.stat("C:\\MUSHclient\\a.db")).size > 0);
  const files = ok(s.readdir("C:\\MUSHclient\\*"))
    .filter((e) => !e.folder)
    .map((e) => e.name);
  assert.ok(!files.some((n) => n.toLowerCase().startsWith(":memory")), String(files));
  r.databases.closeAll();
  assert.equal(r.host.openFiles, 0);
});

test("a database file persists across a store reopen, under a relative or an absolute name", async () => {
  const backend = new MemoryBackend();
  const first = await store(backend);
  const a = await rig(first);
  const [wrote] = a.run(String.raw`
    local out = {}
    out[#out + 1] = DatabaseOpen("rel", "rooms.db")
    out[#out + 1] = DatabaseOpen("abs", "C:\\MUSHclient\\worlds\\other.db")
    out[#out + 1] = DatabaseExec("rel", "CREATE TABLE r (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO r (name) VALUES ('start'), ('end')")
    -- the folder must exist: the store does not make one for a database
    out[#out + 1] = DatabaseExec("abs", "CREATE TABLE o (v); INSERT INTO o VALUES (7)")
    out[#out + 1] = DatabaseClose("rel")
    out[#out + 1] = DatabaseClose("abs")
    return table.concat(out, " ")`);
  assert.equal(wrote, "0 0 0 0 0 0");
  assert.equal(a.host.openFiles, 0);
  // both names reach the files the store holds, the relative one from the working folder
  assert.equal(ok(first.stat("C:\\MUSHclient\\rooms.db")).kind, "file");
  assert.equal(ok(first.stat("C:\\MUSHclient\\worlds\\other.db")).kind, "file");
  assert.equal(ok(first.stat("rooms.db")).path, "C:\\MUSHclient\\rooms.db");
  await first.shutdown();

  const second = await store(backend);
  const b = await rig(second);
  const [text] = b.run(String.raw`
    local out = {}
    -- opened read-only through the other spelling of the same file
    out[#out + 1] = DatabaseOpen("r", "C:\\MUSHclient\\rooms.db", 1)
    out[#out + 1] = DatabaseGetField("r", "SELECT count(*) FROM r")
    out[#out + 1] = DatabaseGetField("r", "SELECT name FROM r WHERE id = 2")
    out[#out + 1] = DatabaseExec("r", "INSERT INTO r (name) VALUES ('no')")
    out[#out + 1] = DatabaseError("r")
    out[#out + 1] = DatabaseOpen("o", "worlds\\other.db")
    out[#out + 1] = DatabaseGetField("o", "SELECT v FROM o")
    return table.concat(out, "|")`);
  assert.equal(text, "0|2|end|8|attempt to write a readonly database|0|7");
  await second.shutdown();
});

test("in-memory and temporary databases: ':memory:' and the empty name are not files", async () => {
  const s = await store();
  const r = await rig(s);
  const before = ok(s.readdir("C:\\MUSHclient\\*")).length;
  const [text] = r.run(`
    local out = {}
    out[#out + 1] = DatabaseOpen("m1", ":memory:")
    out[#out + 1] = DatabaseOpen("m2", ":memory:")
    out[#out + 1] = DatabaseOpen("tmp", "")
    DatabaseExec("m1", "CREATE TABLE t (v); INSERT INTO t VALUES ('one')")
    DatabaseExec("tmp", "CREATE TABLE t (v); INSERT INTO t VALUES ('temp')")
    -- each is its own database, though the name of the file is the same
    out[#out + 1] = DatabaseExec("m2", "SELECT * FROM t")
    out[#out + 1] = DatabaseGetField("m1", "SELECT v FROM t")
    out[#out + 1] = DatabaseGetField("tmp", "SELECT v FROM t")
    out[#out + 1] = DatabaseInfo("m1", 1)
    out[#out + 1] = "[" .. DatabaseInfo("tmp", 1) .. "]"
    return table.concat(out, "|")`);
  assert.equal(text, `0|0|0|${ERROR}|one|temp|:memory:|[]`);
  assert.equal(ok(s.readdir("C:\\MUSHclient\\*")).length, before, "nothing was written");
  r.databases.closeAll();
  assert.equal(r.host.openFiles, 0);
});

test("a name the store refuses fails as a failed open: 14, and no database is listed", async () => {
  const r = await rig(await store());
  const [text] = r.run(String.raw`
    local out = {}
    local function open(name, file)
      out[#out + 1] = file .. "=" .. DatabaseOpen(name, file, 6)
    end
    open("a", "a|b.db")                      -- a character Windows forbids in a file name
    open("b", "con")                         -- a device name
    open("c", "D:\\nowhere\\x.db")           -- a folder that does not exist
    open("d", "C:\\MUSHclient\\missing\\x.db")
    out[#out + 1] = DatabaseError("a")
    out[#out + 1] = tostring(DatabaseList())
    return table.concat(out, "|")`);
  assert.equal(
    text,
    `a|b.db=14|con=14|D:\\nowhere\\x.db=14|C:\\MUSHclient\\missing\\x.db=14|database id not found|nil`,
  );
  assert.equal(r.host.openFiles, 0);
  assert.equal(r.host.sqliteService.held.connections, 0);
});

test("a stop during a long DatabaseExec ends the statement as interrupted and the run as stopped", async () => {
  const endless =
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";
  const seen: string[] = [];
  let arm = false;
  const r = await rig(
    await store(),
    // the page's stop request, arriving as the statement starts
    {
      DatabaseExec: (host) => {
        if (arm) host.requestStop(true);
      },
    },
    (name, result) => {
      if (name === "DatabaseExec" && arm) seen.push(String(result));
    },
  );
  r.run(`DatabaseOpen("db", "stop.db")
    DatabaseExec("db", "CREATE TABLE t (v); INSERT INTO t VALUES (1)")`);
  arm = true;
  const t0 = performance.now();
  const stopped = r.runRaw(`
    local ok, rc = pcall(DatabaseExec, "db", "${endless}")
    reached = true
    while true do end`);
  assert.equal(stopped.kind, "stopped");
  assert.ok(performance.now() - t0 < 10_000, "the statement ended at once");
  // the function returned SQLITE_INTERRUPT, but the script never sees it:
  // its run ends at the next check, before the line after the call
  assert.deepEqual(seen, [String(INTERRUPT)]);
  assert.equal(r.host.stopDetail(), "stop-and-disable");
  assert.equal(str(r.databases.error("db")), "interrupted");
  arm = false;
  // the database is still usable, and what was committed before is there
  const [after] = r.run(`
    return tostring(reached) .. "|" .. DatabaseExec("db", "INSERT INTO t VALUES (2)") .. "|" ..
      DatabaseGetField("db", "SELECT count(*) FROM t") .. "|" .. DatabaseClose("db")`);
  assert.equal(after, "nil|0|2|0");
});

test("each VM host has its own table of databases, and closing the world closes them", async () => {
  const s = await store();
  const functions = createDatabaseFunctions();
  const open = functions.registry.functions["world.DatabaseOpen"];
  const list = functions.registry.functions["world.DatabaseList"];
  if (open?.status !== "done" || list?.status !== "done") {
    throw new Error("not done");
  }
  const hostA = await loadVmHost({ storage: s });
  const hostB = await loadVmHost({ storage: s });
  const ctx = (host: HostImpl) => ({
    state: host.createState("world"),
    owner: "world",
    host,
    name: "DatabaseOpen",
    argumentCount: 3,
  });
  assert.equal(open.implementation(ctx(hostA), [bytes("a"), bytes("a.db"), 6]), OK);
  assert.equal(open.implementation(ctx(hostB), [bytes("b"), bytes("b.db"), 6]), OK);
  assert.deepEqual(
    functions
      .forHost(hostA)
      .list()
      ?.items.map((x) => str(x as Uint8Array)),
    ["a"],
  );
  assert.deepEqual(
    functions
      .forHost(hostB)
      .list()
      ?.items.map((x) => str(x as Uint8Array)),
    ["b"],
  );
  assert.equal(hostA.openFiles > 0 && hostB.openFiles > 0, true);
  functions.closeAll();
  assert.equal(hostA.openFiles, 0);
  assert.equal(hostB.openFiles, 0);
  assert.equal(functions.forHost(hostA).list(), null, "a fresh table after closing");
});
