// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Helpers for the tests of SQLite on the store through the VM host (no
// tests of its own): a connection on the host's SQLite interface with
// every value read back as a byte string, a store that can be swapped under
// one host, and a stop asked from another thread.

import { Worker } from "node:worker_threads";
import type { Storage } from "../api/storage.ts";
import type { SqliteCalls, SqliteHandle } from "../api/vm.ts";
import { bytes, str } from "./support.test.ts";

export const SQLITE_OK = 0;
export const SQLITE_BUSY = 5;
export const SQLITE_INTERRUPT = 9;
export const SQLITE_ROW = 100;
export const SQLITE_DONE = 101;
export const OPEN_READONLY = 1;
export const OPEN_READWRITE_CREATE = 6;

/** An error from SQLite: its code and message. */
export class SqlError extends Error {
  readonly rc: number;
  constructor(rc: number, message: string) {
    super(`${rc} ${message}`);
    this.rc = rc;
  }
}

/** One connection on the host's SQLite interface. */
export class Db {
  readonly q: SqliteCalls;
  readonly h: SqliteHandle;

  private constructor(q: SqliteCalls, h: SqliteHandle) {
    this.q = q;
    this.h = h;
  }

  /** Opens `path`; throws SqlError when SQLite refuses. */
  static open(q: SqliteCalls, path: string, flags = OPEN_READWRITE_CREATE): Db {
    const r = q.open(bytes(path), flags);
    if (r.rc !== SQLITE_OK) {
      const message = r.db !== 0 ? str(q.errmsg(r.db)) : "";
      if (r.db !== 0) q.close(r.db);
      throw new SqlError(r.rc, message);
    }
    return new Db(q, r.db);
  }

  /** sqlite3_exec: the result code. */
  exec(sql: string): number {
    return this.q.exec(this.h, bytes(sql));
  }

  /** sqlite3_exec that must succeed. */
  run(sql: string): void {
    const rc = this.exec(sql);
    if (rc !== SQLITE_OK) throw new SqlError(rc, this.error());
  }

  /** Every row of one statement, each value as a byte string ("NULL" for NULL). */
  rows(sql: string): string[][] {
    const p = this.q.prepare(this.h, bytes(sql));
    if (p.rc !== SQLITE_OK) throw new SqlError(p.rc, this.error());
    const out: string[][] = [];
    try {
      for (;;) {
        const rc = this.q.step(p.stmt);
        if (rc === SQLITE_DONE) break;
        if (rc !== SQLITE_ROW) throw new SqlError(rc, this.error());
        const row: string[] = [];
        const n = this.q.columnCount(p.stmt);
        for (let i = 0; i < n; i++) {
          const v = this.q.columnText(p.stmt, i);
          row.push(v === null ? "NULL" : str(v));
        }
        out.push(row);
      }
    } finally {
      this.q.finalize(p.stmt);
    }
    return out;
  }

  /** The first value of the first row, or null when there is no row. */
  one(sql: string): string | null {
    return this.rows(sql)[0]?.[0] ?? null;
  }

  error(): string {
    return str(this.q.errmsg(this.h));
  }

  close(): number {
    return this.q.close(this.h);
  }
}

/**
 * A store whose implementation can be replaced under one VM host: a host is
 * bound to the store it was loaded with, and a test that reopens the store
 * many times (every point of a replay) reuses one host this way. Every
 * connection must be closed before `set`.
 */
export function swappableStore(first: Storage): { storage: Storage; set(s: Storage): void } {
  let current = first;
  const storage = new Proxy({} as Storage, {
    get(_target, key) {
      const v = Reflect.get(current, key, current) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(current) : v;
    },
  });
  return {
    storage,
    set(s: Storage) {
      current = s;
    },
  };
}

/**
 * Asks for a stop of the run in progress `afterMs` after one starts, from
 * another thread, as the page does (the stop signal's layout:
 * protocol/stop.ts). Resolves when the thread has asked.
 */
export function stopFromAnotherThread(signal: SharedArrayBuffer, afterMs: number): Promise<void> {
  const code = `
    const { workerData, parentPort } = require("node:worker_threads");
    const i32 = new Int32Array(workerData.signal);
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    const t0 = Date.now();
    while (Atomics.load(i32, 0) === 0 && Date.now() - t0 < 30000) Atomics.wait(sleep, 0, 0, 1);
    Atomics.wait(sleep, 0, 0, workerData.afterMs);
    Atomics.store(i32, 2, 0);
    Atomics.store(i32, 1, Atomics.load(i32, 0));
    parentPort.postMessage("asked");
  `;
  const w = new Worker(code, { eval: true, workerData: { signal, afterMs } });
  return new Promise((resolve, reject) => {
    w.once("message", () => resolve());
    w.once("error", reject);
  });
}
