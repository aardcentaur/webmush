// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The engine's side of a thread's file-call window: answers the thread's
// file calls from the engine's store, one at a time, and closes what the
// thread left open when it ends.

import {
  encodeDirEntries,
  encodeError,
  encodeStat,
  FILE_OP,
  FILE_STATE,
  FILE_WINDOW,
  type FileWindow,
  fileWindow,
  getByteString,
  listCount,
  WHENCE,
} from "../../protocol/thread-files.ts";
import type { DirEntry, FileId, Storage, StorageError } from "../api/storage.ts";
import { EBADF, EINVAL, EIO, fail, isError, thrownDetail } from "../storage/errors.ts";

const W = FILE_WINDOW;
const DATA = W.DATA_BYTES;
const TMPFILE = { readWrite: true, create: true, exclusive: false, deleteOnClose: true };

class BadCall extends Error {}

export class ThreadFileCalls {
  readonly #S: Storage;
  readonly #w: FileWindow;
  readonly #onError: (error: unknown) => void;
  /** The files the thread has open, and whether each is a temporary file. */
  readonly #open = new Map<FileId, boolean>();
  readonly #scratch = new Uint8Array(DATA);
  #listing: { readonly items: DirEntry[]; next: number } | null = null;
  #ended = false;

  constructor(storage: Storage, files: SharedArrayBuffer, onError: (error: unknown) => void) {
    this.#S = storage;
    this.#w = fileWindow(files);
    this.#onError = onError;
  }

  /** Answers the thread's call if one is waiting; whether one was. */
  serve(): boolean {
    const { i32 } = this.#w;
    Atomics.store(i32, W.SIGNALLED, 0);
    if (
      Atomics.compareExchange(i32, W.STATE, FILE_STATE.REQUEST, FILE_STATE.SERVING) !==
      FILE_STATE.REQUEST
    ) {
      return false;
    }
    try {
      this.#run(Atomics.load(i32, W.OP), Atomics.load(i32, W.LEN));
    } catch (e) {
      if (e instanceof BadCall) this.#fail(fail(EINVAL, "an argument is out of range"));
      else {
        this.#onError(e);
        this.#fail(fail(EIO, `the file call failed: ${thrownDetail(e)}`));
      }
    }
    Atomics.store(i32, W.STATE, FILE_STATE.REPLY);
    Atomics.notify(i32, W.STATE);
    return true;
  }

  /** Ends the thread's file access and closes what it left open. */
  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    const { i32 } = this.#w;
    Atomics.store(i32, W.STATE, FILE_STATE.CLOSED);
    Atomics.notify(i32, W.STATE);
    for (const [id, temporary] of this.#open) {
      try {
        if (temporary) this.#S.sqlite.close(id);
        else this.#S.close(id);
      } catch (e) {
        this.#onError(e);
      }
    }
    this.#open.clear();
    this.#listing = null;
  }

  #fail(e: StorageError): void {
    const { i32, data } = this.#w;
    Atomics.store(i32, W.LEN, encodeError(data, e));
    Atomics.store(i32, W.RESULT, -e.errno);
  }

  #ok(n = 0, length = 0): void {
    const { i32, f64 } = this.#w;
    f64[0] = n;
    Atomics.store(i32, W.LEN, length);
    Atomics.store(i32, W.RESULT, 0);
  }

  #number(r: number | StorageError): void {
    if (isError(r)) this.#fail(r);
    else this.#ok(r);
  }

  #none(r: undefined | StorageError): void {
    if (isError(r)) this.#fail(r);
    else this.#ok();
  }

  #opened(r: FileId | StorageError, temporary: boolean): void {
    if (isError(r)) return this.#fail(r);
    this.#open.set(r, temporary);
    this.#ok(r);
  }

  #path(from: number, to: number): string {
    if (!(from >= 0 && from <= to && to <= DATA)) throw new BadCall();
    return getByteString(this.#w.data, from, to);
  }

  #count(n: number): number {
    if (!(n >= 0 && n <= DATA)) throw new BadCall();
    return n;
  }

  #part(): void {
    const listing = this.#listing;
    if (listing === null) throw new BadCall();
    const { data } = this.#w;
    const length = encodeDirEntries(data, listing.items, listing.next);
    listing.next += listCount(data);
    const more = listing.next < listing.items.length;
    if (!more) this.#listing = null;
    this.#ok(more ? 1 : 0, length);
  }

  #run(op: number, length: number): void {
    const S = this.#S;
    const { f64, data } = this.#w;
    const a = f64[0]!;
    const b = f64[1]!;
    switch (op) {
      case FILE_OP.open:
        return this.#opened(S.open(this.#path(0, a), this.#path(a, length)), false);
      case FILE_OP.tmpfile:
        return this.#opened(S.sqlite.open(null, TMPFILE), true);
      case FILE_OP.stat: {
        const r = S.stat(this.#path(0, length));
        if (isError(r)) this.#fail(r);
        else this.#ok(0, encodeStat(data, r));
        return;
      }
      case FILE_OP.readdir: {
        const r = S.readdir(this.#path(0, length));
        if (isError(r)) return this.#fail(r);
        this.#listing = { items: r, next: 0 };
        return this.#part();
      }
      case FILE_OP.more:
        return this.#part();
      case FILE_OP.remove:
        return this.#none(S.remove(this.#path(0, length)));
      case FILE_OP.rename:
        return this.#none(S.rename(this.#path(0, a), this.#path(a, length)));
      case FILE_OP.mkdir:
        return this.#none(S.mkdir(this.#path(0, length)));
    }
    const temporary = this.#open.get(a);
    if (temporary === undefined) {
      return this.#fail(fail(EBADF, `file ${a} is not open in this thread`));
    }
    const scratch = this.#scratch;
    switch (op) {
      case FILE_OP.read: {
        const r = S.read(a, scratch.subarray(0, this.#count(b)));
        if (isError(r)) return this.#fail(r);
        data.set(scratch.subarray(0, r));
        return this.#ok(r, r);
      }
      case FILE_OP.write: {
        const n = this.#count(b);
        scratch.set(data.subarray(0, n));
        return this.#number(S.write(a, scratch.subarray(0, n)));
      }
      case FILE_OP.seek: {
        const whence = WHENCE[f64[2]!];
        if (whence === undefined) throw new BadCall();
        return this.#number(S.seek(a, b, whence));
      }
      case FILE_OP.tell:
        return this.#number(S.tell(a));
      case FILE_OP.unread:
        return this.#number(S.unread(a, b));
      case FILE_OP.flush:
        return this.#none(S.flush(a));
      case FILE_OP.close:
        this.#open.delete(a);
        return this.#none(temporary ? S.sqlite.close(a) : S.close(a));
    }
    throw new BadCall();
  }
}
