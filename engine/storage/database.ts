// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's own interface to SQLite: the Database* world functions
// (methods_database.cpp, and the Lua forms of DatabaseColumnText,
// DatabaseColumnValue, DatabaseColumnValues and DatabaseGetField in
// lua_methods.cpp). It is separate from the sqlite3 library scripts load:
// a world keeps one table of databases by name, shared by the world's script
// and every plugin, each with at most one prepared statement.
//
// The SQLite calls themselves are reached through `SqliteCalls` (the VM
// host's `sqlite`), one member per SQLite C function these functions use. Return codes, the order of the
// checks, and what each function returns when a check fails are MUSHclient's,
// including its quirks: an integer column comes back as a 32-bit C int; text
// stops at its first zero byte; an empty list of databases or column names is
// nil, not an empty table.

import type { SqliteCalls, SqliteHandle } from "../api/vm.ts";

/** SQLite's result codes that these functions test. */
export const SQLITE_OK = 0;
export const SQLITE_ROW = 100;
export const SQLITE_DONE = 101;

/** SQLite's column types (`sqlite3_column_type`). */
export const SQLITE_INTEGER = 1;
export const SQLITE_FLOAT = 2;
export const SQLITE_TEXT = 3;
export const SQLITE_BLOB = 4;
export const SQLITE_NULL = 5;

/** `sqlite3_open_v2`'s flags as DatabaseOpen defaults them: read-write, create. */
export const DEFAULT_OPEN_FLAGS = 0x2 | 0x4;

/** MUSHclient's own codes, negative so as not to clash with SQLite's. */
export const DATABASE_ERROR_ID_NOT_FOUND = -1;
export const DATABASE_ERROR_NOT_OPEN = -2;
export const DATABASE_ERROR_HAVE_PREPARED_STATEMENT = -3;
export const DATABASE_ERROR_NO_PREPARED_STATEMENT = -4;
export const DATABASE_ERROR_NO_VALID_ROW = -5;
export const DATABASE_ERROR_DATABASE_ALREADY_EXISTS = -6;
export const DATABASE_ERROR_COLUMN_OUT_OF_RANGE = -7;

/** A value a Database* function returns: nil, a number, a boolean, bytes, or
 * a table given as its array part (with `null` for a hole). */
export type DatabaseValue = null | number | boolean | Uint8Array | DatabaseList;

/** A Lua table with keys 1..n; `null` entries are holes. */
export interface DatabaseList {
  readonly kind: "list";
  readonly items: readonly (null | number | Uint8Array)[];
}

interface Entry {
  db: SqliteHandle;
  stmt: SqliteHandle;
  validRow: boolean;
  /** The file name as given to DatabaseOpen. */
  readonly diskName: string;
  columns: number;
}

function toBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/** C's `lua_pushstring` of a `char *`: the bytes up to the first zero. */
function cString(b: Uint8Array): Uint8Array {
  const z = b.indexOf(0);
  return z < 0 ? b.slice() : b.slice(0, z);
}

/** A double converted to a C `long`, as MUSHclient's `long` parameters
 * receive the number `my_checknumber` returned: truncated toward zero, and,
 * as the x86 conversion gives, -2147483648 for a value out of range. */
function toLong(n: number): number {
  const t = Math.trunc(n);
  return Number.isFinite(t) && t <= 2147483647 && t >= -2147483648 ? t : -2147483648;
}

/**
 * The databases of one world, and the Database* functions on them. Names
 * and file names are byte strings (cut at their first zero byte by the
 * binding, as MUSHclient reads them as C strings); SQL is bytes.
 */
export class Databases {
  readonly #sql: SqliteCalls;
  /** By name; iterated in byte order, as MUSHclient's std::map. */
  readonly #byName = new Map<string, Entry>();

  constructor(sql: SqliteCalls) {
    this.#sql = sql;
  }

  /** The open entry, or MUSHclient's code for why there is none. */
  #find(name: string): Entry | number {
    const e = this.#byName.get(name);
    if (e === undefined) return DATABASE_ERROR_ID_NOT_FOUND;
    if (e.db === 0) return DATABASE_ERROR_NOT_OPEN;
    return e;
  }

  /** `DatabaseOpen`. Re-opening a name with the same file name is OK. */
  open(name: string, filename: string, flags: number): number {
    const e = this.#byName.get(name);
    if (e !== undefined) {
      return e.diskName === filename ? SQLITE_OK : DATABASE_ERROR_DATABASE_ALREADY_EXISTS;
    }
    const r = this.#sql.open(toBytes(filename), toLong(flags));
    if (r.rc === SQLITE_OK && r.db !== 0) {
      this.#byName.set(name, {
        db: r.db,
        stmt: 0,
        validRow: false,
        diskName: filename,
        columns: 0,
      });
    } else if (r.db !== 0) {
      // MUSHclient leaves the failed connection open; closing it changes
      // nothing a script can see and returns its memory.
      this.#sql.close(r.db);
    }
    return r.rc;
  }

  /** `DatabaseClose`: finalizes any statement, closes, forgets the name. */
  close(name: string): number {
    const e = this.#find(name);
    if (typeof e === "number") return e;
    if (e.stmt !== 0) this.#sql.finalize(e.stmt);
    const rc = this.#sql.close(e.db);
    this.#byName.delete(name);
    return rc;
  }

  /** `DatabasePrepare`: only the first statement of `sql` is compiled. */
  prepare(name: string, sql: Uint8Array): number {
    const e = this.#find(name);
    if (typeof e === "number") return e;
    if (e.stmt !== 0) return DATABASE_ERROR_HAVE_PREPARED_STATEMENT;
    e.validRow = false;
    e.columns = 0;
    const r = this.#sql.prepare(e.db, sql);
    e.stmt = r.stmt;
    if (r.rc === SQLITE_OK) e.columns = this.#sql.columnCount(r.stmt);
    return r.rc;
  }

  /** `DatabaseFinalize`. */
  finalize(name: string): number {
    const e = this.#withStatement(name);
    if (typeof e === "number") return e;
    const rc = this.#sql.finalize(e.stmt);
    e.stmt = 0;
    e.validRow = false;
    e.columns = 0;
    return rc;
  }

  #withStatement(name: string): Entry | number {
    const e = this.#find(name);
    if (typeof e === "number") return e;
    return e.stmt === 0 ? DATABASE_ERROR_NO_PREPARED_STATEMENT : e;
  }

  /** `DatabaseColumns`: the statement's column count (no step needed). */
  columns(name: string): number {
    const e = this.#withStatement(name);
    return typeof e === "number" ? e : this.#sql.columnCount(e.stmt);
  }

  /** `DatabaseStep`. */
  step(name: string): number {
    const e = this.#withStatement(name);
    if (typeof e === "number") return e;
    const rc = this.#sql.step(e.stmt);
    e.validRow = rc === SQLITE_ROW;
    return rc;
  }

  /** `DatabaseReset`. */
  reset(name: string): number {
    const e = this.#withStatement(name);
    return typeof e === "number" ? e : this.#sql.reset(e.stmt);
  }

  /** `DatabaseError`: English for the connection's last code. */
  error(name: string): Uint8Array {
    const e = this.#byName.get(name);
    if (e === undefined) return toBytes("database id not found");
    if (e.db === 0) return toBytes("database not open");
    const code = this.#sql.errcode(e.db);
    const text = ERROR_TEXT.get(code);
    return text !== undefined ? toBytes(text) : cString(this.#sql.errmsg(e.db));
  }

  /** The entry when it has a statement stepped to a row and `column`
   * (1-based) is in range; else null. */
  #cell(name: string, column: number, needRow: boolean): Entry | null {
    const e = this.#byName.get(name);
    if (e === undefined || e.db === 0 || e.stmt === 0) return null;
    if (needRow && !e.validRow) return null;
    return column >= 1 && column <= e.columns ? e : null;
  }

  /** `DatabaseColumnName`: "" when there is no such column. */
  columnName(name: string, column: number): Uint8Array {
    const c = toLong(column);
    const e = this.#cell(name, c, false);
    if (e === null) return new Uint8Array(0);
    const n = this.#sql.columnName(e.stmt, c - 1);
    return n === null ? new Uint8Array(0) : cString(n);
  }

  /** `DatabaseColumnText` (Lua form): nil when there is no such column or
   * no row, or when SQLite's text is NULL. */
  columnText(name: string, column: number): Uint8Array | null {
    const c = toLong(column);
    const e = this.#cell(name, c, true);
    if (e === null) return null;
    const t = this.#sql.columnText(e.stmt, c - 1);
    return t === null ? null : cString(t);
  }

  /** One column's value as the Lua form of MUSHclient reads it. */
  #value(stmt: SqliteHandle, i: number): null | number | Uint8Array {
    switch (this.#sql.columnType(stmt, i)) {
      case SQLITE_NULL:
        return null;
      case SQLITE_INTEGER:
        return this.#sql.columnInt(stmt, i);
      case SQLITE_FLOAT:
        return this.#sql.columnDouble(stmt, i);
      default: {
        const t = this.#sql.columnText(stmt, i);
        return t === null ? null : cString(t);
      }
    }
  }

  /** `DatabaseColumnValue` (Lua form): nil when there is no such column or no row. */
  columnValue(name: string, column: number): null | number | Uint8Array {
    const c = toLong(column);
    const e = this.#cell(name, c, true);
    return e === null ? null : this.#value(e.stmt, c - 1);
  }

  /** `DatabaseColumnValues` (Lua form): every column of the row, or nil. */
  columnValues(name: string): DatabaseList | null {
    const e = this.#byName.get(name);
    if (e === undefined || e.db === 0 || e.stmt === 0 || !e.validRow) return null;
    const items: (null | number | Uint8Array)[] = [];
    for (let i = 0; i < e.columns; i++) items.push(this.#value(e.stmt, i));
    return { kind: "list", items };
  }

  /** `DatabaseColumnNames`: every column name, or nil when there is no
   * statement or it has no columns. */
  columnNames(name: string): DatabaseList | null {
    const e = this.#byName.get(name);
    if (e === undefined || e.db === 0 || e.stmt === 0 || e.columns <= 0) return null;
    const items: Uint8Array[] = [];
    for (let i = 0; i < e.columns; i++) {
      const n = this.#sql.columnName(e.stmt, i);
      items.push(n === null ? new Uint8Array(0) : cString(n));
    }
    return { kind: "list", items };
  }

  /** `DatabaseColumnType`. */
  columnType(name: string, column: number): number {
    const e = this.#withStatement(name);
    if (typeof e === "number") return e;
    if (!e.validRow) return DATABASE_ERROR_NO_VALID_ROW;
    const c = toLong(column);
    if (c < 1 || c > e.columns) return DATABASE_ERROR_COLUMN_OUT_OF_RANGE;
    return this.#sql.columnType(e.stmt, c - 1);
  }

  /** `DatabaseTotalChanges`. */
  totalChanges(name: string): number {
    const e = this.#find(name);
    return typeof e === "number" ? e : this.#sql.totalChanges(e.db);
  }

  /** `DatabaseChanges`. */
  changes(name: string): number {
    const e = this.#find(name);
    return typeof e === "number" ? e : this.#sql.changes(e.db);
  }

  /** `DatabaseLastInsertRowid`: the row id in decimal, "" when the database
   * is not open. */
  lastInsertRowid(name: string): Uint8Array {
    const e = this.#byName.get(name);
    if (e === undefined || e.db === 0) return new Uint8Array(0);
    return toBytes(this.#sql.lastInsertRowid(e.db).toString());
  }

  /** `DatabaseList`: the names in byte order, or nil when there are none. */
  list(): DatabaseList | null {
    if (this.#byName.size === 0) return null;
    const names = [...this.#byName.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return { kind: "list", items: names.map(toBytes) };
  }

  /** `DatabaseInfo`: 1 the file name, 2 whether a statement is prepared,
   * 3 whether the last step gave a row, 4 the column count; nil otherwise. */
  info(name: string, infoType: number): DatabaseValue {
    const e = this.#byName.get(name);
    if (e === undefined) return null;
    switch (toLong(infoType)) {
      case 1:
        return toBytes(e.diskName);
      case 2:
        return e.stmt !== 0;
      case 3:
        return e.validRow;
      case 4:
        return e.columns;
      default:
        return null;
    }
  }

  /** `DatabaseExec`: runs every statement of `sql`; refused while a
   * statement is prepared. */
  exec(name: string, sql: Uint8Array): number {
    const e = this.#find(name);
    if (typeof e === "number") return e;
    if (e.stmt !== 0) return DATABASE_ERROR_HAVE_PREPARED_STATEMENT;
    e.validRow = false;
    e.columns = 0;
    return this.#sql.exec(e.db, sql);
  }

  /** `DatabaseGetField` (Lua form): column 1 of the first row, or nil. */
  getField(name: string, sql: Uint8Array): null | number | Uint8Array {
    if (this.prepare(name, sql) !== SQLITE_OK) return null;
    const value = this.step(name) === SQLITE_ROW ? this.columnValue(name, 1) : null;
    this.finalize(name);
    return value;
  }

  /** Closes every database (the world closing). */
  closeAll(): void {
    for (const name of [...this.#byName.keys()]) this.close(name);
  }
}

/** DatabaseError's English for the codes MUSHclient names itself. */
const ERROR_TEXT = new Map<number, string>([
  [SQLITE_ROW, "row ready"],
  [SQLITE_DONE, "finished"],
  [DATABASE_ERROR_ID_NOT_FOUND, "database id not found"],
  [DATABASE_ERROR_NOT_OPEN, "database not open"],
  [DATABASE_ERROR_HAVE_PREPARED_STATEMENT, "already have prepared statement"],
  [DATABASE_ERROR_NO_PREPARED_STATEMENT, "do not have prepared statement"],
  [DATABASE_ERROR_NO_VALID_ROW, "do not have a valid row"],
  [DATABASE_ERROR_DATABASE_ALREADY_EXISTS, "database already exists under a different disk name"],
  [DATABASE_ERROR_COLUMN_OUT_OF_RANGE, "column count out of valid range"],
]);
