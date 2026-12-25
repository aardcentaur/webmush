// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The memory backend: tests, and the fallback when the
// browser's private file system is unavailable. Nothing survives the tab.
//
// For tests it can also: hold a quota (a write past it throws QuotaExceededError, as the
// browser does), log every change it makes, and rebuild its files as they
// were after the first k logged changes (`replay`), which is what a killed
// tab leaves. Pack files (pack.ts) are kept beside the numbered files.

import type { Backend, BackendFile } from "../api/storage.ts";
import { HEADER, holdsNothing } from "./header.ts";

/** One backend file's bytes. */
export class MemFile {
  buf: Uint8Array;
  len: number;
  constructor(buf: Uint8Array = new Uint8Array(0), len = 0) {
    this.buf = buf;
    this.len = len;
  }
  ensure(n: number): void {
    if (n <= this.buf.length) return;
    const b = new Uint8Array(Math.max(n, Math.floor(this.buf.length * 1.5), 8192));
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }
  copy(): MemFile {
    return new MemFile(this.buf.slice(0, this.len), this.len);
  }
  write(data: Uint8Array, at: number): void {
    this.ensure(at + data.length);
    if (at > this.len) this.buf.fill(0, this.len, at);
    this.buf.set(data, at);
    this.len = Math.max(this.len, at + data.length);
  }
  truncate(n: number): void {
    if (n > this.len) {
      this.ensure(n);
      this.buf.fill(0, this.len, n);
    }
    this.len = n;
  }
}

/** One change the backend made, in order. */
export type MemoryOp =
  | { readonly kind: "create"; readonly n: number }
  | { readonly kind: "delete"; readonly n: number }
  | { readonly kind: "write"; readonly n: number; readonly at: number; readonly data: Uint8Array }
  | { readonly kind: "truncate"; readonly n: number; readonly size: number }
  | { readonly kind: "writePack"; readonly generation: number; readonly data: Uint8Array }
  | { readonly kind: "removePack"; readonly generation: number };

function stateError(message: string): Error {
  const e = new Error(message);
  e.name = "InvalidStateError";
  return e;
}

function quotaError(): Error {
  const e = new Error("quota exceeded");
  e.name = "QuotaExceededError";
  return e;
}

class MemHandle implements BackendFile {
  private readonly be: MemoryBackend;
  private readonly n: number;
  private readonly file: MemFile;
  constructor(be: MemoryBackend, n: number, file: MemFile) {
    this.be = be;
    this.n = n;
    this.file = file;
  }
  private check(): void {
    if (this.be.closed || this.be.files.get(this.n) !== this.file) {
      throw stateError(`backend file ${this.n} is closed`);
    }
  }
  read(into: Uint8Array, at: number): number {
    this.check();
    const f = this.file;
    const n = Math.max(0, Math.min(into.length, f.len - at));
    if (n > 0) into.set(f.buf.subarray(at, at + n));
    return n;
  }
  write(data: Uint8Array, at: number): number {
    this.check();
    const grow = Math.max(0, at + data.length - this.file.len);
    this.be.charge(grow);
    this.be.record({ kind: "write", n: this.n, at, data: data.slice() });
    this.file.write(data, at);
    return data.length;
  }
  truncate(size: number): void {
    this.check();
    this.be.charge(Math.max(0, size - this.file.len));
    this.be.record({ kind: "truncate", n: this.n, size });
    this.file.truncate(size);
  }
  size(): number {
    this.check();
    return this.file.len;
  }
  flush(): void {
    this.check();
    this.be.flushes++;
  }
}

export class MemoryBackend implements Backend {
  readonly name = "memory";
  readonly persistent = false;
  readonly files: Map<number, MemFile>;
  /** The pack files (pack.ts), by generation. */
  readonly packs: Map<number, Uint8Array>;
  /** When an array, every change is appended to it. */
  log: MemoryOp[] | null = null;
  /** Total bytes the backend may hold; null for no limit. */
  quotaBytes: number | null = null;
  flushes = 0;
  closed = false;

  constructor(files: Map<number, MemFile> = new Map(), packs: Map<number, Uint8Array> = new Map()) {
    this.files = files;
    this.packs = packs;
  }

  openAll(): Promise<Map<number, BackendFile>> {
    this.closed = false;
    const out = new Map<number, BackendFile>();
    for (const [n, f] of [...this.files].sort((a, b) => a[0] - b[0])) {
      out.set(n, new MemHandle(this, n, f));
    }
    return Promise.resolve(out);
  }

  create(n: number): Promise<BackendFile> {
    if (this.closed) return Promise.reject(stateError("backend closed"));
    let f = this.files.get(n);
    if (f === undefined) {
      f = new MemFile();
      this.files.set(n, f);
      this.record({ kind: "create", n });
    }
    return Promise.resolve(new MemHandle(this, n, f));
  }

  /**
   * Deletes file `n` only when it holds nothing (empty, or a header that is
   * free or never completed), as the browser backend does; anything else,
   * a newer version's file included, is refused and kept.
   */
  delete(n: number): Promise<void> {
    const f = this.files.get(n);
    if (f === undefined) return Promise.resolve();
    const raw = new Uint8Array(HEADER);
    raw.set(f.buf.subarray(0, Math.min(f.len, HEADER)));
    if (!holdsNothing(raw, f.len)) {
      return Promise.reject(new Error(`backend file ${n} holds an entry: not removed`));
    }
    this.files.delete(n);
    this.record({ kind: "delete", n });
    return Promise.resolve();
  }

  /** Memory holds no handles: nothing to let go of. */
  release(_n: number): void {}

  listPacks(): Promise<number[]> {
    return Promise.resolve([...this.packs.keys()].sort((a, b) => a - b));
  }

  readPack(generation: number): Promise<Uint8Array | null> {
    return Promise.resolve(this.packs.get(generation)?.slice() ?? null);
  }

  writePack(generation: number, data: Uint8Array): Promise<void> {
    if (this.closed) return Promise.reject(stateError("backend closed"));
    try {
      this.charge(data.length);
    } catch (err) {
      return Promise.reject(err);
    }
    this.record({ kind: "writePack", generation, data: data.slice() });
    this.packs.set(generation, data.slice());
    return Promise.resolve();
  }

  removePack(generation: number): Promise<void> {
    if (this.packs.delete(generation)) this.record({ kind: "removePack", generation });
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }

  estimate(): Promise<{ usage: number; quota: number } | null> {
    return Promise.resolve(
      this.quotaBytes === null ? null : { usage: this.bytes(), quota: this.quotaBytes },
    );
  }

  /** Bytes held. */
  bytes(): number {
    let n = 0;
    for (const f of this.files.values()) n += f.len;
    for (const p of this.packs.values()) n += p.length;
    return n;
  }

  /** Throws QuotaExceededError when `grow` more bytes would pass the quota. */
  charge(grow: number): void {
    if (this.quotaBytes !== null && grow > 0 && this.bytes() + grow > this.quotaBytes) {
      throw quotaError();
    }
  }

  record(op: MemoryOp): void {
    if (this.log !== null) this.log.push(op);
  }

  /** A copy of the files as they are now (what a reload would find). */
  snapshot(): Map<number, MemFile> {
    return new Map([...this.files].map(([k, f]) => [k, f.copy()]));
  }

  /** A copy of the pack files as they are now. */
  packSnapshot(): Map<number, Uint8Array> {
    return new Map([...this.packs].map(([k, p]) => [k, p.slice()]));
  }
}

/**
 * The files as a killed tab would leave them: `base` with the first `k`
 * changes of `log` applied. With `torn`, change k (if a write) is applied
 * half-way, as a power loss could (the store promises nothing for a power loss;
 * tried anyway).
 */
export function replay(
  base: Map<number, MemFile>,
  log: readonly MemoryOp[],
  k: number,
  torn = false,
  basePacks: ReadonlyMap<number, Uint8Array> = new Map(),
): MemoryBackend {
  const files = new Map([...base].map(([n, f]) => [n, f.copy()]));
  const packs = new Map([...basePacks].map(([n, p]) => [n, p.slice()]));
  const apply = (op: MemoryOp, half: boolean) => {
    if (op.kind === "writePack") {
      packs.set(op.generation, half ? op.data.slice(0, op.data.length >> 1) : op.data.slice());
      return;
    }
    if (op.kind === "removePack") {
      packs.delete(op.generation);
      return;
    }
    if (op.kind === "create") {
      if (!files.has(op.n)) files.set(op.n, new MemFile());
      return;
    }
    if (op.kind === "delete") {
      files.delete(op.n);
      return;
    }
    const f = files.get(op.n);
    if (f === undefined) throw new Error(`replay: file ${op.n} does not exist`);
    if (op.kind === "truncate") f.truncate(op.size);
    else f.write(half ? op.data.subarray(0, op.data.length >> 1) : op.data, op.at);
  };
  for (let i = 0; i < k && i < log.length; i++) apply(log[i]!, false);
  const next = log[k];
  if (torn && next !== undefined && (next.kind === "write" || next.kind === "writePack")) {
    apply(next, true);
  }
  return new MemoryBackend(files, packs);
}
