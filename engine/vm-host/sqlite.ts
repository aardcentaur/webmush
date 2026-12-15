// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// SQLite's C interface (`SqliteCalls` of engine/api/vm.ts) on the module's
// SQLite (vm/src/sqlite_service.c), for MUSHclient's Database* world
// functions. One member per C function; strings cross as bytes.
//
// Handles are numbers this file issues, never the module's addresses: an
// address from a dead instance, or one freed and reused, could name a live
// connection by accident. A handle is held from the open or prepare that
// made it until a successful close or a finalize, and the numbers count up
// across every host in the worker, so a handle from another host is
// unknown to this one. An unknown handle never reaches the module; the
// caller gets SQLITE_MISUSE or an empty answer, as SQLite built with its
// API checks gives for a bad pointer.
//
// No call here runs Lua: the module's connections have no SQL function,
// collation or hook that could call back, so there is no re-entry to charge.

import type { SqliteCalls, SqliteHandle } from "../api/vm.ts";
import type { WebmushVmModule } from "./module.ts";
import type { ModuleCall } from "./regex.ts";

const SQLITE_OK = 0;
const SQLITE_NOMEM = 7;
const SQLITE_MISUSE = 21;
const SQLITE_NULL = 5;
const MISUSE_TEXT = "bad parameter or other API misuse";

/** The last handle issued, shared by every host in this worker. */
let issued = 0;
function issue(): SqliteHandle {
  issued += 1;
  return issued;
}

function ascii(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

interface Statement {
  readonly ptr: number;
  readonly db: SqliteHandle;
}

export class ModuleSqlite implements SqliteCalls {
  readonly #M: WebmushVmModule;
  readonly #call: ModuleCall;
  /** Connections held: handle to address. */
  readonly #dbs = new Map<SqliteHandle, number>();
  /** Statements held: handle to address and connection. */
  readonly #stmts = new Map<SqliteHandle, Statement>();
  /** 16 bytes of the module's memory for C's out-parameters. */
  #out = 0;

  constructor(M: WebmushVmModule, call: ModuleCall) {
    this.#M = M;
    this.#call = call;
  }

  /** Connections and statements held (for tests and logs). */
  get held(): { readonly connections: number; readonly statements: number } {
    return { connections: this.#dbs.size, statements: this.#stmts.size };
  }

  #outArea(): number {
    if (this.#out === 0) this.#out = this.#M._malloc(16);
    return this.#out;
  }

  /** A C string in the module's memory (to free), the bytes up to the
   * first zero; 0 if there is no room. */
  #cString(bytes: Uint8Array): number {
    const zero = bytes.indexOf(0);
    const text = zero < 0 ? bytes : bytes.subarray(0, zero);
    const p = this.#M._malloc(text.length + 1);
    if (p === 0) return 0;
    this.#M.HEAPU8.set(text, p);
    this.#M.HEAPU8[p + text.length] = 0;
    return p;
  }

  #readCString(p: number): Uint8Array | null {
    if (p === 0) return null;
    const heap = this.#M.HEAPU8;
    let e = p;
    while (heap[e] !== 0) e++;
    return heap.slice(p, e);
  }

  #word(p: number): number {
    return new DataView(this.#M.HEAPU8.buffer).getUint32(p, true);
  }

  #db(db: SqliteHandle): number | undefined {
    return db === 0 ? undefined : this.#dbs.get(db);
  }

  #stmt(stmt: SqliteHandle): Statement | undefined {
    return stmt === 0 ? undefined : this.#stmts.get(stmt);
  }

  open(filename: Uint8Array, flags: number): { readonly rc: number; readonly db: SqliteHandle } {
    if (!(filename instanceof Uint8Array)) throw new TypeError("a file name must be bytes");
    return this.#call(() => {
      const M = this.#M;
      const out = this.#outArea();
      const name = out === 0 ? 0 : this.#cString(filename);
      if (name === 0) return { rc: SQLITE_NOMEM, db: 0 };
      M.HEAPU8.fill(0, out, out + 4);
      const rc = M._vm_sqlite_open(name, flags | 0, out);
      M._free(name);
      const ptr = this.#word(out);
      if (ptr === 0) return { rc, db: 0 };
      const db = issue();
      this.#dbs.set(db, ptr);
      return { rc, db };
    });
  }

  close(db: SqliteHandle): number {
    return this.#call(() => {
      if (db === 0) return SQLITE_OK;
      const ptr = this.#db(db);
      if (ptr === undefined) return SQLITE_MISUSE;
      const rc = this.#M._vm_sqlite_close(ptr);
      if (rc === SQLITE_OK) this.#dbs.delete(db);
      return rc;
    });
  }

  prepare(db: SqliteHandle, sql: Uint8Array): { readonly rc: number; readonly stmt: SqliteHandle } {
    if (!(sql instanceof Uint8Array)) throw new TypeError("SQL must be bytes");
    return this.#call(() => {
      const ptr = this.#db(db);
      if (ptr === undefined) return { rc: SQLITE_MISUSE, stmt: 0 };
      const M = this.#M;
      const out = this.#outArea();
      const text = out === 0 ? 0 : this.#cString(sql);
      if (text === 0) return { rc: SQLITE_NOMEM, stmt: 0 };
      M.HEAPU8.fill(0, out, out + 4);
      const rc = M._vm_sqlite_prepare(ptr, text, out);
      M._free(text);
      const sp = this.#word(out);
      if (sp === 0) return { rc, stmt: 0 };
      const stmt = issue();
      this.#stmts.set(stmt, { ptr: sp, db });
      return { rc, stmt };
    });
  }

  finalize(stmt: SqliteHandle): number {
    return this.#call(() => {
      if (stmt === 0) return SQLITE_OK;
      const s = this.#stmt(stmt);
      if (s === undefined) return SQLITE_MISUSE;
      // sqlite3_finalize always frees the statement, whatever it returns
      this.#stmts.delete(stmt);
      return this.#M._vm_sqlite_finalize(s.ptr);
    });
  }

  reset(stmt: SqliteHandle): number {
    return this.#call(() => {
      if (stmt === 0) return SQLITE_OK;
      const s = this.#stmt(stmt);
      return s === undefined ? SQLITE_MISUSE : this.#M._vm_sqlite_reset(s.ptr);
    });
  }

  step(stmt: SqliteHandle): number {
    return this.#call(() => {
      const s = this.#stmt(stmt);
      return s === undefined ? SQLITE_MISUSE : this.#M._vm_sqlite_step(s.ptr);
    });
  }

  columnCount(stmt: SqliteHandle): number {
    return this.#call(() => {
      const s = this.#stmt(stmt);
      return s === undefined ? 0 : this.#M._vm_sqlite_column_count(s.ptr);
    });
  }

  columnType(stmt: SqliteHandle, column: number): number {
    return this.#call(() => {
      const s = this.#stmt(stmt);
      return s === undefined ? SQLITE_NULL : this.#M._vm_sqlite_column_type(s.ptr, column | 0);
    });
  }

  columnInt(stmt: SqliteHandle, column: number): number {
    return this.#call(() => {
      const s = this.#stmt(stmt);
      return s === undefined ? 0 : this.#M._vm_sqlite_column_int(s.ptr, column | 0);
    });
  }

  columnDouble(stmt: SqliteHandle, column: number): number {
    return this.#call(() => {
      const s = this.#stmt(stmt);
      return s === undefined ? 0 : this.#M._vm_sqlite_column_double(s.ptr, column | 0);
    });
  }

  columnText(stmt: SqliteHandle, column: number): Uint8Array | null {
    return this.#call(() => {
      const s = this.#stmt(stmt);
      if (s === undefined) return null;
      const out = this.#outArea();
      if (out === 0) return null;
      const p = this.#M._vm_sqlite_column_text(s.ptr, column | 0, out);
      if (p === 0) return null;
      const n = this.#word(out);
      return this.#M.HEAPU8.slice(p, p + n);
    });
  }

  columnName(stmt: SqliteHandle, column: number): Uint8Array | null {
    return this.#call(() => {
      const s = this.#stmt(stmt);
      if (s === undefined) return null;
      return this.#readCString(this.#M._vm_sqlite_column_name(s.ptr, column | 0));
    });
  }

  errcode(db: SqliteHandle): number {
    return this.#call(() => {
      const ptr = this.#db(db);
      return ptr === undefined ? SQLITE_MISUSE : this.#M._vm_sqlite_errcode(ptr);
    });
  }

  errmsg(db: SqliteHandle): Uint8Array {
    return this.#call(() => {
      const ptr = this.#db(db);
      if (ptr === undefined) return ascii(MISUSE_TEXT);
      return this.#readCString(this.#M._vm_sqlite_errmsg(ptr)) ?? new Uint8Array(0);
    });
  }

  changes(db: SqliteHandle): number {
    return this.#call(() => {
      const ptr = this.#db(db);
      return ptr === undefined ? 0 : this.#M._vm_sqlite_changes(ptr);
    });
  }

  totalChanges(db: SqliteHandle): number {
    return this.#call(() => {
      const ptr = this.#db(db);
      return ptr === undefined ? 0 : this.#M._vm_sqlite_total_changes(ptr);
    });
  }

  lastInsertRowid(db: SqliteHandle): bigint {
    return this.#call(() => {
      const ptr = this.#db(db);
      const out = this.#outArea();
      if (ptr === undefined || out === 0) return 0n;
      this.#M._vm_sqlite_last_insert_rowid(ptr, out);
      return new DataView(this.#M.HEAPU8.buffer).getBigInt64(out, true);
    });
  }

  exec(db: SqliteHandle, sql: Uint8Array): number {
    if (!(sql instanceof Uint8Array)) throw new TypeError("SQL must be bytes");
    return this.#call(() => {
      const ptr = this.#db(db);
      if (ptr === undefined) return SQLITE_MISUSE;
      const text = this.#cString(sql);
      if (text === 0) return SQLITE_NOMEM;
      const rc = this.#M._vm_sqlite_exec(ptr, text);
      this.#M._free(text);
      return rc;
    });
  }
}
