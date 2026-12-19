// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The engine's side of `llthreads2`: the threads a world's Lua states have
// made, by number, and what the private host functions `host.thread_*`
// (functions/threads.ts) do with them. The `llthreads2` module
// (engine/modules/threads.ts) holds one number per thread object and no
// more; every flag, state and result is here.

import { ANSWER_WINDOW, type AnswerValue } from "../../protocol/ask.ts";
import { PROTOCOL_VERSION } from "../../protocol/envelope.ts";
import { requestStop, STOP_SIGNAL } from "../../protocol/stop.ts";
import {
  blockCells,
  decodeValueList,
  encodeValueList,
  readEndedReason,
  THREAD_BLOCK,
  THREAD_SLICE_MS,
  THREAD_STATE,
  type ThreadStartMessage,
  type ThreadWait,
  takeResult,
} from "../../protocol/thread.ts";
import { FILE_STATE, FILE_WINDOW } from "../../protocol/thread-files.ts";
import type { Storage } from "../api/storage.ts";
import type { LuaValue } from "../api/vm.ts";
import { bytes } from "./bytes.ts";
import { ThreadFileCalls } from "./thread-files.ts";
import { type CopyFault, copyValues, MAX_COPY_DEPTH } from "./thread-values.ts";

/** What the manager needs from the engine worker. */
export interface ThreadEdge {
  /** Whether shared memory exists. Without it no thread runs. */
  readonly shared: boolean;
  /** A thread number no other thread of this engine worker has had. */
  nextId(): number;
  /** Posts the message to the page. */
  start(message: ThreadStartMessage): void;
  /** Posts `threadEnd` for this thread to the page. */
  end(id: number): void;
  readonly wait: ThreadWait;
  /** A monotonic clock, in milliseconds. */
  now(): number;
  /** The store that answers threads' file calls; absent, they fail. */
  readonly storage?: Storage | undefined;
  /** A fault in WebMUSH while answering a thread's file call. */
  readonly fault?: (error: unknown) => void;
}

/** llthreads2's failure messages, and WebMUSH's for a page without shared memory. */
export const THREAD_FAILURES = {
  notStarted: "Can't join a thread that hasn't be started.",
  detached: "Can't join a thread that has been detached.",
  joined: "Can't join a thread that has already been joined.",
  alreadyStarted: "Thread already started.",
  timeout: "timeout",
  unsupported: "threads are not available",
} as const;

/** `join`'s prefix for an error in the thread. */
export const CHILD_ERROR = "Error from child thread: ";

/** What `join` came to. */
export type JoinOutcome =
  /** `true` and these values. */
  | { readonly kind: "values"; readonly values: readonly AnswerValue[] }
  /** The thread was detached or not joinable: `true, 0`. */
  | { readonly kind: "discarded" }
  /** `false` and the child's error message, with its prefix. */
  | { readonly kind: "error"; readonly message: Uint8Array }
  /** `nil` and this message. */
  | { readonly kind: "fail"; readonly message: string }
  /** The page asked to stop the script that was waiting. */
  | { readonly kind: "stopped" };

interface Thread {
  readonly id: number;
  readonly owner: string;
  code: Uint8Array | null;
  args: Uint8Array | null;
  started: boolean;
  detached: boolean;
  joinable: boolean;
  joined: boolean;
  /** The engine ended it (its owner closed, or the object was collected). */
  terminated: boolean;
  /** An interrupt asked for before the thread started. */
  pendingInterrupt: boolean;
  block: SharedArrayBuffer | null;
  stop: SharedArrayBuffer | null;
  files: ThreadFileCalls | null;
}

/** The error `new` raises for an argument that cannot cross, as llthreads2 words it. */
export function copyFaultMessage(fault: CopyFault, extras: number): string {
  if (fault.reason === "depth") {
    return `Hit maximum copy depth (${MAX_COPY_DEPTH + 1} > ${MAX_COPY_DEPTH}).`;
  }
  // llthreads2 names the value's index on the parent's stack: an argument is
  // at 3 or more (the code is 1, the thread object 2), and a table's entry is
  // above all the arguments, two more for each level of nesting.
  const top = extras + 2;
  const n = fault.level === 0 ? fault.index + 3 : top + 2 * fault.level - (fault.key ? 1 : 0);
  const why =
    fault.reason === "cycle"
      ? "a table that contains itself cannot be copied"
      : "function/userdata/thread types un-supported.";
  return `bad argument #${n} to 'new' (${why})`;
}

export class ThreadManager {
  readonly #edge: ThreadEdge;
  readonly #threads = new Map<number, Thread>();
  /** The wake cell: one Int32 shared with every thread of this manager. */
  readonly wake: SharedArrayBuffer | null;

  constructor(edge: ThreadEdge) {
    this.#edge = edge;
    this.wake = edge.shared ? new SharedArrayBuffer(4) : null;
  }

  /** Whether threads run: only with shared memory (a cross-origin isolated page). */
  get supported(): boolean {
    return this.wake !== null;
  }

  /** How many thread objects the manager holds. */
  get count(): number {
    return this.#threads.size;
  }

  /** `new`: the thread's number, or the message of the argument error to raise. */
  create(
    owner: string,
    code: Uint8Array,
    args: readonly LuaValue[],
  ): { readonly id: number } | { readonly error: string } {
    const copied = copyValues(args);
    if (!copied.ok) return { error: copyFaultMessage(copied.fault, args.length) };
    const id = this.#edge.nextId();
    this.#threads.set(id, {
      id,
      owner,
      code: code.slice(),
      args: encodeValueList(copied.values),
      started: false,
      detached: false,
      joinable: false,
      joined: false,
      terminated: false,
      pendingInterrupt: false,
      block: null,
      stop: null,
      files: null,
    });
    return { id };
  }

  /** `started`, `detached` and `joinable`. */
  flags(id: number): readonly [boolean, boolean, boolean] | null {
    const t = this.#threads.get(id);
    return t === undefined ? null : [t.started, t.detached, t.joinable];
  }

  /** `start`: `null`, or the message to fail with. */
  start(id: number, detached: boolean, joinable: boolean): string | null {
    const t = this.#threads.get(id);
    if (t === undefined || t.started || t.code === null || t.args === null) {
      return THREAD_FAILURES.alreadyStarted;
    }
    const wake = this.wake;
    if (wake === null) return THREAD_FAILURES.unsupported;
    const block = new SharedArrayBuffer(THREAD_BLOCK.BYTES);
    const stop = new SharedArrayBuffer(STOP_SIGNAL.BYTES);
    const answer = new SharedArrayBuffer(ANSWER_WINDOW.BYTES);
    const files = new SharedArrayBuffer(FILE_WINDOW.BYTES);
    const storage = this.#edge.storage;
    if (storage === undefined) {
      Atomics.store(new Int32Array(files), FILE_WINDOW.STATE, FILE_STATE.CLOSED);
    } else {
      t.files = new ThreadFileCalls(storage, files, this.#edge.fault ?? (() => {}));
    }
    Atomics.store(blockCells(block), THREAD_BLOCK.INTERRUPT, t.pendingInterrupt ? 1 : 0);
    t.block = block;
    t.stop = stop;
    t.started = true;
    t.detached = detached;
    t.joinable = joinable;
    const message: ThreadStartMessage = {
      version: PROTOCOL_VERSION,
      kind: "threadStart",
      id,
      owner: t.owner,
      code: t.code,
      args: t.args,
      block,
      wake,
      stop,
      answer,
      files,
      // llthreads2 keeps results only for a thread that is attached and joinable
      joinable: !detached && joinable,
    };
    t.code = null;
    t.args = null;
    this.#edge.start(message);
    return null;
  }

  /**
   * Answers the file calls threads have waiting, and closes what a thread
   * that has finished left open.
   */
  serveFiles(): void {
    for (const t of this.#threads.values()) {
      if (t.files === null || t.block === null) continue;
      t.files.serve();
      if (Atomics.load(blockCells(t.block), THREAD_BLOCK.STATE) >= THREAD_STATE.FINISHED) {
        this.#endFiles(t);
      }
    }
  }

  #endFiles(t: Thread): void {
    t.files?.end();
    t.files = null;
  }

  /** The message `alive` and `join` fail with, or null. */
  #unavailable(t: Thread): string | null {
    if (!t.started) return THREAD_FAILURES.notStarted;
    if (t.detached && !t.joinable) return THREAD_FAILURES.detached;
    if (t.joined) return THREAD_FAILURES.joined;
    return null;
  }

  /** `alive`: true or false, or the failure message. */
  alive(id: number): boolean | { readonly fail: string } {
    const t = this.#threads.get(id);
    if (t === undefined) return { fail: THREAD_FAILURES.notStarted };
    const refused = this.#unavailable(t);
    if (refused !== null) return { fail: refused };
    if (t.terminated || t.block === null) return false;
    this.serveFiles();
    const state = Atomics.load(blockCells(t.block), THREAD_BLOCK.STATE);
    return state === THREAD_STATE.QUEUED || state === THREAD_STATE.RUNNING;
  }

  /**
   * `join`. `timeoutMs` is null to wait for ever. `stopped` is asked between
   * sleeps: whether the page asked to stop the script that is waiting. A join
   * that was stopped or timed out leaves the thread joinable.
   */
  join(id: number, timeoutMs: number | null, stopped: () => boolean): JoinOutcome {
    const t = this.#threads.get(id);
    if (t === undefined) return { kind: "fail", message: THREAD_FAILURES.notStarted };
    const refused = this.#unavailable(t);
    if (refused !== null) return { kind: "fail", message: refused };
    const block = t.block;
    if (block === null || this.wake === null) {
      return { kind: "fail", message: THREAD_FAILURES.notStarted };
    }
    if (t.terminated) return this.#joinedWithError(t, bytes("the thread was ended"));
    const wake = new Int32Array(this.wake);
    const cells = blockCells(block);
    const deadline = timeoutMs === null ? Number.POSITIVE_INFINITY : this.#edge.now() + timeoutMs;
    let state: number;
    for (;;) {
      // The wake cell is read before the state: a change after the read ends the sleep at once.
      const seen = Atomics.load(wake, 0);
      this.serveFiles();
      state = Atomics.load(cells, THREAD_BLOCK.STATE);
      if (state >= THREAD_STATE.FINISHED) break;
      if (stopped()) return { kind: "stopped" };
      const left = deadline - this.#edge.now();
      if (left <= 0) return { kind: "fail", message: THREAD_FAILURES.timeout };
      this.#edge.wait(wake, 0, seen, Math.min(THREAD_SLICE_MS, Math.ceil(left)));
    }
    this.#endFiles(t);
    if (state === THREAD_STATE.ENDED) return this.#joinedWithError(t, readEndedReason(block));
    if (t.detached || !t.joinable) {
      // The thread destroyed its own state, and its worker ends itself.
      t.joined = true;
      return { kind: "discarded" };
    }
    const taken = takeResult(block, this.#edge.wait, stopped);
    if (taken.kind === "stopped") return { kind: "stopped" };
    if (taken.kind === "ended") return this.#joinedWithError(t, taken.reason);
    let values: readonly AnswerValue[];
    try {
      values = decodeValueList(taken.bytes);
    } catch {
      return this.#joinedWithError(t, bytes("the thread's results could not be read"));
    }
    if (state === THREAD_STATE.FAILED) {
      const message = values[0];
      return this.#joinedWithError(t, message instanceof Uint8Array ? message : new Uint8Array());
    }
    t.joined = true;
    this.#edge.end(t.id);
    return { kind: "values", values };
  }

  #joinedWithError(t: Thread, message: Uint8Array): JoinOutcome {
    t.joined = true;
    this.#edge.end(t.id);
    const prefix = bytes(CHILD_ERROR);
    const out = new Uint8Array(prefix.length + message.length);
    out.set(prefix);
    out.set(message, prefix.length);
    return { kind: "error", message: out };
  }

  /**
   * `interrupt`: `on` is false for `interrupt(false)`. Does nothing for a
   * thread whose child state llthreads2 does not hold: one started detached
   * and not joinable, or already joined.
   */
  interrupt(id: number, on: boolean): void {
    const t = this.#threads.get(id);
    if (t === undefined || t.terminated) return;
    if (t.started && ((t.detached && !t.joinable) || t.joined)) return;
    if (t.block === null || t.stop === null) {
      t.pendingInterrupt = on;
      return;
    }
    Atomics.store(blockCells(t.block), THREAD_BLOCK.INTERRUPT, on ? 1 : 0);
    if (on) {
      this.#stop(t);
    } else {
      // A request the thread has not seen is withdrawn; one it has stays.
      Atomics.store(new Int32Array(t.stop), STOP_SIGNAL.REQUEST, 0);
    }
  }

  /**
   * Writes the thread VM's stop request. A request names the run in
   * progress, so one written before the thread's run begins is lost. The
   * block's interrupt cell covers a thread that has not looked at it yet;
   * this waits out the moment between that look and the run's beginning,
   * then writes the request again.
   */
  #stop(t: Thread): void {
    if (t.block === null || t.stop === null) return;
    const signal = new Int32Array(t.stop);
    const cells = blockCells(t.block);
    requestStop(signal);
    const deadline = this.#edge.now() + 20;
    while (
      Atomics.load(cells, THREAD_BLOCK.STATE) === THREAD_STATE.RUNNING &&
      Atomics.load(signal, STOP_SIGNAL.RUNNING) === 0 &&
      this.#edge.now() < deadline
    ) {
      this.#edge.wait(signal, STOP_SIGNAL.RUNNING, 0, 1);
    }
    requestStop(signal);
  }

  /**
   * The thread object was collected. An attached thread is interrupted and
   * ended (llthreads2 would join it: the engine never waits here). A detached
   * one runs to its end, as in llthreads2.
   */
  release(id: number): void {
    const t = this.#threads.get(id);
    if (t === undefined) return;
    this.#threads.delete(id);
    if (!t.started || t.detached) return;
    this.#terminate(t);
  }

  /** Interrupts and ends every thread the owner's state made (the state closed). */
  endOwner(owner: string): void {
    for (const [id, t] of this.#threads) {
      if (t.owner !== owner) continue;
      this.#terminate(t);
      this.#threads.delete(id);
    }
  }

  /** Interrupts and ends every thread (the VM died, or the world closed). */
  endAll(): void {
    for (const t of this.#threads.values()) this.#terminate(t);
    this.#threads.clear();
  }

  #terminate(t: Thread): void {
    if (!t.started || t.terminated || t.joined) return;
    t.terminated = true;
    if (t.block !== null) {
      Atomics.store(blockCells(t.block), THREAD_BLOCK.INTERRUPT, 1);
    }
    this.#stop(t);
    this.#endFiles(t);
    this.#edge.end(t.id);
  }
}
