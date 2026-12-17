// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's part of `llthreads2`: it makes and ends the Web Workers that run
// the threads a script starts. Only the page makes workers; the engine asks
// with `threadStart` and `threadEnd`.
//
// At most `THREAD_CAP` workers run at once; the rest wait in the order they
// were started, their state still queued, so that `alive` is true for them.
//
// A worker that fails, could not be made, or was unable to run its thread
// leaves its thread marked ended in the thread block, with a short reason,
// and wakes the engine, so that a `join` never waits for it. A worker the
// engine ended is not marked: the engine has forgotten the thread.

import { isEnvelope } from "../protocol/envelope.ts";
import * as s from "../protocol/schema.ts";
import {
  endThread,
  runMessageFor,
  type ThreadDoneMessage,
  type ThreadRunMessage,
  type ThreadStartMessage,
  threadDoneSchema,
} from "../protocol/thread.ts";
import { transferables } from "../protocol/transfer.ts";

/** How many threads' workers run at once; each holds a VM instance of 2 MB or more. */
export const THREAD_CAP = 8;

/** A worker as this file uses it. */
export interface ThreadWorkerHandle {
  /** Posts the run message, handing over the listed buffers. */
  post(message: ThreadRunMessage, transfer: ArrayBuffer[]): void;
  /** Ends the worker at once (`Worker.terminate`). */
  end(): void;
}

/** What a worker tells the page. */
export interface ThreadWorkerEvents {
  message(value: unknown): void;
  error(text: string): void;
}

/** What the page's core hands the engine's thread messages to. */
export interface PageThreads {
  start(message: ThreadStartMessage): void;
  end(id: number): void;
  endAll(): void;
}

export interface ThreadWorkersOptions {
  /** Makes a worker, or throws (the browser refused). */
  readonly spawn: (events: ThreadWorkerEvents) => ThreadWorkerHandle;
  /** At most this many run at once (default `THREAD_CAP`). */
  readonly cap?: number;
  readonly log?: (level: "info" | "warning" | "error", text: string) => void;
}

interface Entry {
  readonly message: ThreadStartMessage;
  handle: ThreadWorkerHandle | null;
}

export class ThreadWorkers implements PageThreads {
  readonly #spawn: ThreadWorkersOptions["spawn"];
  readonly #cap: number;
  readonly #log: NonNullable<ThreadWorkersOptions["log"]>;
  readonly #entries = new Map<number, Entry>();
  /** Threads waiting for a place, in the order they were started. */
  readonly #queue: Entry[] = [];
  #running = 0;

  constructor(options: ThreadWorkersOptions) {
    this.#spawn = options.spawn;
    this.#cap = options.cap ?? THREAD_CAP;
    this.#log = options.log ?? (() => {});
  }

  get running(): number {
    return this.#running;
  }

  /** Threads waiting for a place. */
  get queued(): number {
    return this.#queue.length;
  }

  start(message: ThreadStartMessage): void {
    if (this.#entries.has(message.id)) return;
    const entry: Entry = { message, handle: null };
    this.#entries.set(message.id, entry);
    this.#queue.push(entry);
    this.#pump();
  }

  /** Ends a thread's worker, or its place in the queue; the thread is not marked. */
  end(id: number): void {
    const entry = this.#entries.get(id);
    if (entry === undefined) return;
    this.#forget(entry);
    this.#pump();
  }

  endAll(): void {
    for (const entry of [...this.#entries.values()]) this.#forget(entry);
  }

  #forget(entry: Entry): void {
    this.#entries.delete(entry.message.id);
    const queued = this.#queue.indexOf(entry);
    if (queued >= 0) this.#queue.splice(queued, 1);
    if (entry.handle !== null) {
      this.#running--;
      const handle = entry.handle;
      entry.handle = null;
      handle.end();
    }
  }

  #pump(): void {
    while (this.#running < this.#cap) {
      const entry = this.#queue.shift();
      if (entry === undefined) return;
      this.#run(entry);
    }
  }

  #run(entry: Entry): void {
    const m = entry.message;
    let handle: ThreadWorkerHandle;
    try {
      handle = this.#spawn({
        message: (value) => this.#heard(m.id, value),
        error: (text) => this.#failed(m.id, `the thread's worker failed: ${text}`),
      });
    } catch (e) {
      this.#failed(m.id, `the thread's worker could not be started: ${String(e)}`);
      return;
    }
    entry.handle = handle;
    this.#running++;
    try {
      handle.post(runMessageFor(m), transferables(m));
    } catch (e) {
      this.#failed(m.id, `the thread's worker could not be sent its thread: ${String(e)}`);
    }
  }

  #heard(id: number, value: unknown): void {
    const entry = this.#entries.get(id);
    if (entry === undefined) return;
    if (!isEnvelope(value) || value.kind !== "threadDone") {
      this.#failed(id, "the thread's worker sent a message the page does not know");
      return;
    }
    const problems = s.check(threadDoneSchema, value);
    const done = value as ThreadDoneMessage;
    if (problems.length > 0 || done.id !== id) {
      this.#failed(id, `the thread's worker sent a malformed message: ${problems.join("; ")}`);
      return;
    }
    if (done.failure !== undefined) {
      this.#failed(id, done.failure);
      return;
    }
    this.end(id);
  }

  /** Marks the thread ended, with a reason the engine's `join` can give. */
  #failed(id: number, reason: string): void {
    const entry = this.#entries.get(id);
    if (entry === undefined) return;
    this.#log("error", `thread ${id}: ${reason}`);
    endThread(entry.message.block, entry.message.wake, new TextEncoder().encode(reason));
    this.#forget(entry);
    this.#pump();
  }
}
