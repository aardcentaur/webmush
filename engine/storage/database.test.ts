// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The Database* functions' own logic (the table of databases, the checks,
// the return codes and the conversions of MUSHclient's methods_database.cpp
// and lua_methods.cpp), on a scripted stand-in for SQLite's C calls that
// records every call. SQLite's own behaviour is not tested here.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LuaTable, SqliteCalls, SqliteHandle } from "../api/vm.ts";
import type { WorldArg, WorldContext, WorldReturn } from "../api/world.ts";
import {
  DATABASE_ERROR_COLUMN_OUT_OF_RANGE,
  DATABASE_ERROR_DATABASE_ALREADY_EXISTS,
  DATABASE_ERROR_HAVE_PREPARED_STATEMENT,
  DATABASE_ERROR_ID_NOT_FOUND,
  DATABASE_ERROR_NO_PREPARED_STATEMENT,
  DATABASE_ERROR_NO_VALID_ROW,
  Databases,
  SQLITE_BLOB,
  SQLITE_DONE,
  SQLITE_FLOAT,
  SQLITE_INTEGER,
  SQLITE_NULL,
  SQLITE_OK,
  SQLITE_ROW,
  SQLITE_TEXT,
} from "./database.ts";
import { createDatabaseRegistry, DATABASE_FUNCTIONS } from "./registry.ts";
import { bytes, str } from "./support.test.ts";

interface Cell {
  readonly type: number;
  readonly int?: number;
  readonly double?: number;
  readonly text?: Uint8Array | null;
}

interface Script {
  /** Codes for the next opens, in order (default OK). */
  openRc: number[];
  /** Files that exist: a read-only open of another is refused, as SQLite does. */
  files: Set<string>;
  /** What the next prepare gives: its code, columns, names and rows. */
  prepare: {
    rc: number;
    empty?: boolean;
    names?: (string | null)[];
    rows?: Cell[][];
    stepError?: number;
  }[];
  errcode: number;
  errmsg: string;
  changes: number;
  totalChanges: number;
  rowid: bigint;
  execRc: number;
}

/** A stand-in for SQLite's C calls: scripted results, every call logged. */
function fakeSqlite(): { sql: SqliteCalls; script: Script; log: string[]; openDbs: Set<number> } {
  const log: string[] = [];
  const script: Script = {
    openRc: [],
    files: new Set(),
    prepare: [],
    errcode: 0,
    errmsg: "not an error",
    changes: 0,
    totalChanges: 0,
    rowid: 0n,
    execRc: 0,
  };
  let next = 1;
  const openDbs = new Set<number>();
  const stmts = new Map<
    number,
    {
      names: (string | null)[];
      rows: Cell[][];
      at: number;
      stepError?: number;
      /** The code of the last step, which finalize gives again. */
      lastRc: number;
      /** Columns whose blob was read as text: SQLite then types them as text. */
      asText: Set<string>;
    }
  >();
  const cell = (s: SqliteHandle, i: number): Cell => {
    const st = stmts.get(s)!;
    return st.rows[st.at - 1]![i]!;
  };
  const sql: SqliteCalls = {
    open(filename, flags) {
      log.push(`open ${str(filename)} ${flags}`);
      let rc = script.openRc.shift() ?? 0;
      // what SQLite itself does with flags: none of read, read-write is
      // misuse; a missing file opens only with the create flag
      if (rc === 0) {
        const name = str(filename);
        if ((flags & 3) === 0) rc = 21;
        else if (!script.files.has(name)) {
          if ((flags & 4) !== 0 && (flags & 2) !== 0) script.files.add(name);
          else rc = 14;
        }
      }
      const db = next++;
      openDbs.add(db);
      return { rc, db };
    },
    close(db) {
      log.push(`close ${db}`);
      openDbs.delete(db);
      return 0;
    },
    prepare(db, text) {
      log.push(`prepare ${db} ${str(text)}`);
      const p = script.prepare.shift() ?? { rc: 0 };
      if (p.rc !== 0 || p.empty) return { rc: p.rc, stmt: 0 };
      const s = next++;
      stmts.set(s, {
        names: p.names ?? [],
        rows: p.rows ?? [],
        at: 0,
        lastRc: 0,
        asText: new Set<string>(),
        ...(p.stepError === undefined ? {} : { stepError: p.stepError }),
      });
      return { rc: 0, stmt: s };
    },
    finalize(s) {
      log.push(`finalize ${s}`);
      // sqlite3_finalize gives the code of the statement's last step again
      const rc = stmts.get(s)?.lastRc ?? 0;
      stmts.delete(s);
      return rc;
    },
    reset(s) {
      log.push(`reset ${s}`);
      stmts.get(s)!.at = 0;
      return 0;
    },
    step(s) {
      log.push(`step ${s}`);
      const st = stmts.get(s)!;
      st.asText.clear();
      if (st.stepError !== undefined) return (st.lastRc = st.stepError);
      st.at++;
      st.lastRc = 0;
      return st.at <= st.rows.length ? SQLITE_ROW : SQLITE_DONE;
    },
    columnCount: (s) => (s === 0 ? 0 : stmts.get(s)!.names.length),
    columnType: (s, i) => {
      const c = cell(s, i);
      return c.type === SQLITE_BLOB && stmts.get(s)!.asText.has(String(i)) ? SQLITE_TEXT : c.type;
    },
    columnInt: (s, i) => cell(s, i).int ?? 0,
    columnDouble: (s, i) => cell(s, i).double ?? 0,
    columnText: (s, i) => {
      const c = cell(s, i);
      if (c.type === SQLITE_BLOB) stmts.get(s)!.asText.add(String(i));
      return c.text ?? null;
    },
    columnName: (s, i) => {
      const n = stmts.get(s)!.names[i];
      return n === null || n === undefined ? null : bytes(n);
    },
    errcode: () => script.errcode,
    errmsg: () => bytes(script.errmsg),
    changes: () => script.changes,
    totalChanges: () => script.totalChanges,
    lastInsertRowid: () => script.rowid,
    exec(db, text) {
      log.push(`exec ${db} ${str(text)}`);
      return script.execRc;
    },
  };
  return { sql, script, log, openDbs };
}

const t = (s: string): Cell => ({ type: SQLITE_TEXT, text: bytes(s) });
const i = (n: number): Cell => ({ type: SQLITE_INTEGER, int: n });
const NUL: Cell = { type: SQLITE_NULL, text: null };

test("DatabaseOpen: a name is added only when the open succeeds; same file again is OK, another is -6", () => {
  const { sql, script, log, openDbs } = fakeSqlite();
  const d = new Databases(sql);
  assert.equal(d.open("db", "mapper.db", 6), SQLITE_OK);
  assert.equal(d.open("db", "mapper.db", 1), SQLITE_OK);
  assert.equal(d.open("db", "MAPPER.db", 6), DATABASE_ERROR_DATABASE_ALREADY_EXISTS);
  assert.deepEqual(log, ["open mapper.db 6"]);
  script.openRc.push(14);
  assert.equal(d.open("bad", "nowhere\\x.db", 2), 14);
  assert.equal(d.info("bad", 1), null);
  assert.equal(str(d.error("bad")), "database id not found");
  // the failed connection is not left open
  assert.equal(openDbs.size, 1);
  // flags reach SQLite as a C long
  // 1.9 is 1, read-only: SQLite will not create a missing file read-only
  assert.equal(d.open("f", "f.db", 1.9), 14);
  assert.equal(log.at(-2), "open f.db 1");
  assert.equal(d.info("f", 1), null);
  assert.equal(d.open("f", "f.db", 6), SQLITE_OK);
  assert.equal(d.open("f2", "f.db", 1.9), SQLITE_OK);
  // 1e12 becomes -2147483648: no access bits, which SQLite refuses as misuse
  assert.equal(d.open("g", "g.db", 1e12), 21);
  assert.equal(log.at(-2), "open g.db -2147483648");
  assert.equal(d.info("g", 1), null);
});

test("every function on an unknown name: -1, or its empty answer", () => {
  const d = new Databases(fakeSqlite().sql);
  const x = "nope";
  for (const r of [
    d.close(x),
    d.prepare(x, bytes("select 1")),
    d.finalize(x),
    d.columns(x),
    d.step(x),
    d.reset(x),
    d.columnType(x, 1),
    d.totalChanges(x),
    d.changes(x),
    d.exec(x, bytes("select 1")),
  ])
    assert.equal(r, DATABASE_ERROR_ID_NOT_FOUND);
  assert.equal(str(d.error(x)), "database id not found");
  assert.equal(str(d.columnName(x, 1)), "");
  assert.equal(d.columnText(x, 1), null);
  assert.equal(d.columnValue(x, 1), null);
  assert.equal(d.columnValues(x), null);
  assert.equal(d.columnNames(x), null);
  assert.equal(str(d.lastInsertRowid(x)), "");
  assert.equal(d.info(x, 1), null);
  assert.equal(d.getField(x, bytes("select 1")), null);
  assert.equal(d.list(), null);
});

test("a statement: prepare, columns, step through rows, values, finalize", () => {
  const { sql, script } = fakeSqlite();
  const d = new Databases(sql);
  d.open("db", "a.db", 6);
  assert.equal(d.columns("db"), DATABASE_ERROR_NO_PREPARED_STATEMENT);
  assert.equal(d.step("db"), DATABASE_ERROR_NO_PREPARED_STATEMENT);
  assert.equal(d.reset("db"), DATABASE_ERROR_NO_PREPARED_STATEMENT);
  assert.equal(d.finalize("db"), DATABASE_ERROR_NO_PREPARED_STATEMENT);
  assert.equal(d.columnType("db", 1), DATABASE_ERROR_NO_PREPARED_STATEMENT);
  script.prepare.push({
    rc: 0,
    names: ["name", "n", "x", "b", null],
    rows: [
      [
        t("one"),
        i(1),
        { type: SQLITE_FLOAT, double: 2.5 },
        {
          type: SQLITE_BLOB,
          text: bytes("ab\0cd"),
        },
        NUL,
      ],
      [t("two\0hidden"), i(-7), NUL, t(""), i(0)],
    ],
  });
  assert.equal(d.prepare("db", bytes("select ...")), SQLITE_OK);
  assert.equal(d.prepare("db", bytes("select ...")), DATABASE_ERROR_HAVE_PREPARED_STATEMENT);
  assert.equal(d.exec("db", bytes("delete")), DATABASE_ERROR_HAVE_PREPARED_STATEMENT);
  assert.equal(d.columns("db"), 5);
  assert.equal(d.info("db", 2), true);
  assert.equal(d.info("db", 3), false);
  assert.equal(d.info("db", 4), 5);
  // names need no step; values do
  assert.equal(str(d.columnName("db", 1)), "name");
  assert.equal(str(d.columnName("db", 5)), "");
  assert.equal(str(d.columnName("db", 0)), "");
  assert.equal(str(d.columnName("db", 6)), "");
  const names = d.columnNames("db")!;
  assert.deepEqual(
    names.items.map((x) => str(x as Uint8Array)),
    ["name", "n", "x", "b", ""],
  );
  assert.equal(d.columnValue("db", 1), null);
  assert.equal(d.columnValues("db"), null);
  assert.equal(d.columnType("db", 1), DATABASE_ERROR_NO_VALID_ROW);

  assert.equal(d.step("db"), SQLITE_ROW);
  assert.equal(d.info("db", 3), true);
  // not read yet: the blob column is a blob
  assert.equal(d.columnType("db", 4), SQLITE_BLOB);
  assert.equal(str(d.columnText("db", 1)!), "one");
  assert.equal(d.columnValue("db", 2), 1);
  assert.equal(d.columnValue("db", 3), 2.5);
  // A blob is read as text and keeps its zero bytes.
  assert.equal(str(d.columnValue("db", 4) as Uint8Array), "ab\0cd");
  assert.equal(d.columnValue("db", 5), null);
  assert.equal(d.columnText("db", 5), null);
  assert.equal(d.columnType("db", 1), SQLITE_TEXT);
  assert.equal(d.columnType("db", 5), SQLITE_NULL);
  // the blob column was read as text above, after which SQLite types it as text
  assert.equal(d.columnType("db", 4), SQLITE_TEXT);
  assert.equal(d.columnType("db", 0), DATABASE_ERROR_COLUMN_OUT_OF_RANGE);
  assert.equal(d.columnType("db", 6), DATABASE_ERROR_COLUMN_OUT_OF_RANGE);
  assert.equal(str(d.columnText("db", 4)!), "ab\0cd");
  // a column number is truncated toward zero, as a C long
  assert.equal(d.columnValue("db", 2.9), 1);
  assert.equal(d.columnValue("db", 0.5), null);
  const row = d.columnValues("db")!;
  assert.equal(row.items.length, 5);
  assert.equal(str(row.items[0] as Uint8Array), "one");
  assert.equal(str(row.items[3] as Uint8Array), "ab\0cd");
  assert.equal(row.items[4], null);

  assert.equal(d.step("db"), SQLITE_ROW);
  assert.equal(str(d.columnValue("db", 1) as Uint8Array), "two\0hidden");
  assert.equal(d.columnValue("db", 2), -7);
  assert.equal(str(d.columnValue("db", 4) as Uint8Array), "");

  assert.equal(d.step("db"), SQLITE_DONE);
  assert.equal(d.info("db", 3), false);
  assert.equal(d.columnValue("db", 1), null);
  assert.equal(d.reset("db"), SQLITE_OK);
  assert.equal(d.step("db"), SQLITE_ROW);
  assert.equal(d.finalize("db"), SQLITE_OK);
  assert.equal(d.info("db", 2), false);
  assert.equal(d.info("db", 4), 0);
  assert.equal(d.columnNames("db"), null);
  assert.equal(d.info("db", 9), null);
  assert.equal(str(d.info("db", 1) as Uint8Array), "a.db");
});

test("a failed prepare keeps no statement and no columns; an empty statement is OK with none", () => {
  const { sql, script } = fakeSqlite();
  const d = new Databases(sql);
  d.open("db", "a.db", 6);
  script.prepare.push({ rc: 1 });
  assert.equal(d.prepare("db", bytes("selec")), 1);
  assert.equal(d.info("db", 2), false);
  assert.equal(d.step("db"), DATABASE_ERROR_NO_PREPARED_STATEMENT);
  script.prepare.push({ rc: 0, empty: true });
  assert.equal(d.prepare("db", bytes("-- nothing")), SQLITE_OK);
  assert.equal(d.info("db", 2), false);
  assert.equal(d.finalize("db"), DATABASE_ERROR_NO_PREPARED_STATEMENT);
  // a step error is returned as SQLite gives it, and leaves no valid row
  script.prepare.push({ rc: 0, names: [], stepError: 19 });
  assert.equal(d.prepare("db", bytes("insert ...")), SQLITE_OK);
  assert.equal(d.step("db"), 19);
  assert.equal(d.info("db", 3), false);
  // finalizing a statement whose last step failed gives that code again
  assert.equal(d.finalize("db"), 19);
});

test("DatabaseError: MUSHclient's English for its own codes and for row/done, else SQLite's message", () => {
  const { sql, script } = fakeSqlite();
  const d = new Databases(sql);
  d.open("db", "a.db", 6);
  script.errcode = SQLITE_ROW;
  assert.equal(str(d.error("db")), "row ready");
  script.errcode = SQLITE_DONE;
  assert.equal(str(d.error("db")), "finished");
  script.errcode = 19;
  script.errmsg = "UNIQUE constraint failed: t.k";
  assert.equal(str(d.error("db")), "UNIQUE constraint failed: t.k");
  script.errcode = -5;
  assert.equal(str(d.error("db")), "do not have a valid row");
  script.errcode = -6;
  assert.equal(str(d.error("db")), "database already exists under a different disk name");
});

test("DatabaseGetField: column 1 of the first row, finalized; nil when nothing comes back", () => {
  const { sql, script, log } = fakeSqlite();
  const d = new Databases(sql);
  d.open("db", "a.db", 6);
  script.prepare.push({ rc: 0, names: ["c"], rows: [[i(42)], [i(43)]] });
  assert.equal(d.getField("db", bytes("select c from t")), 42);
  assert.equal(d.info("db", 2), false);
  script.prepare.push({ rc: 0, names: ["c"], rows: [] });
  assert.equal(d.getField("db", bytes("select c from t where 0")), null);
  assert.equal(log.filter((l) => l.startsWith("finalize")).length, 2);
  script.prepare.push({ rc: 1 });
  assert.equal(d.getField("db", bytes("bad")), null);
  // with a statement already prepared: nil, and that statement is left alone
  script.prepare.push({ rc: 0, names: ["c"], rows: [[i(1)]] });
  d.prepare("db", bytes("select 1"));
  assert.equal(d.getField("db", bytes("select 2")), null);
  assert.equal(d.info("db", 2), true);
});

test("DatabaseExec, changes, the last row id, the list, and close", () => {
  const { sql, script, log } = fakeSqlite();
  const d = new Databases(sql);
  d.open("zeta", "z.db", 6);
  d.open("Alpha", "a.db", 6);
  d.open("alpha", ":memory:", 6);
  script.execRc = 0;
  assert.equal(d.exec("zeta", bytes("create table t (k); insert into t values (1)")), 0);
  script.changes = 3;
  script.totalChanges = 9;
  script.rowid = 9007199254740993n;
  assert.equal(d.changes("zeta"), 3);
  assert.equal(d.totalChanges("zeta"), 9);
  assert.equal(str(d.lastInsertRowid("zeta")), "9007199254740993");
  // names in byte order, as a std::map of std::string keeps them
  assert.deepEqual(
    d.list()!.items.map((x) => str(x as Uint8Array)),
    ["Alpha", "alpha", "zeta"],
  );
  // closing finalizes a statement first
  script.prepare.push({ rc: 0, names: ["c"], rows: [] });
  d.prepare("zeta", bytes("select k from t"));
  assert.equal(d.close("zeta"), 0);
  assert.match(log.at(-2)!, /^finalize /);
  assert.match(log.at(-1)!, /^close /);
  assert.equal(d.close("zeta"), DATABASE_ERROR_ID_NOT_FOUND);
  d.closeAll();
  assert.equal(d.list(), null);
});

const CTX = {} as WorldContext;

test("the registry: every Database* function, with tables in Lua's form", () => {
  const { sql, script } = fakeSqlite();
  const reg = createDatabaseRegistry(new Databases(sql));
  assert.deepEqual(
    Object.keys(reg.functions).sort(),
    DATABASE_FUNCTIONS.map((n) => `world.${n}`).sort(),
  );
  assert.equal(DATABASE_FUNCTIONS.length, 21);
  const call = (name: string, ...args: WorldArg[]): WorldReturn => {
    const e = reg.functions[`world.${name}`]!;
    if (e.status !== "done") throw new Error(name);
    return e.implementation(CTX, args);
  };
  assert.equal(call("DatabaseList"), null);
  assert.equal(call("DatabaseOpen", bytes("db"), bytes("a.db"), 6), 0);
  assert.deepEqual(call("DatabaseList"), { kind: "table", array: [bytes("db")], keyed: [] });
  script.prepare.push({ rc: 0, names: ["a", "b", "c"], rows: [[i(1), NUL, t("x")]] });
  assert.equal(call("DatabasePrepare", bytes("db"), bytes("select a, b, c")), 0);
  assert.equal(call("DatabaseStep", bytes("db")), SQLITE_ROW);
  const row = call("DatabaseColumnValues", bytes("db")) as LuaTable;
  // a NULL column leaves a hole, as lua_rawseti with nil does
  assert.deepEqual(row, { kind: "table", array: [1, null, bytes("x")], keyed: [] });
  assert.deepEqual((call("DatabaseColumnNames", bytes("db")) as LuaTable).array, [
    bytes("a"),
    bytes("b"),
    bytes("c"),
  ]);
  assert.equal(call("DatabaseInfo", bytes("db"), 3), true);
  assert.deepEqual(call("DatabaseInfo", bytes("db"), 1), bytes("a.db"));
  assert.equal(call("DatabaseColumnType", bytes("db"), 2), SQLITE_NULL);
  assert.equal(call("DatabaseFinalize", bytes("db")), 0);
  assert.equal(call("DatabaseClose", bytes("db")), 0);
});
