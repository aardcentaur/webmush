// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The stop signal: shared memory that another thread (the page) writes while
// this worker is busy running Lua (the same protocol as vm/test/stop.mjs):
//
//   Int32Array over the buffer
//   [RUNNING]  the id of the current outermost run, 0 when none; written by
//              the worker when a run begins and ends
//   [REQUEST]  the id of the run someone wants stopped; written by whoever
//              asks: Atomics.store(i32, REQUEST, Atomics.load(i32, RUNNING))
//   [DETAIL]   what else to do: DETAIL_STOP (stop only) or
//              DETAIL_AND_DISABLE (also switch off what started the run);
//              written by whoever asks, before REQUEST
//
// The module polls (bridgePollStop) every 10,000 checks and at least every 8
// C function calls; the poll answers "stop" when REQUEST equals the current
// run's id. Ids go up by one per outermost run, wrapping from 2^31 - 1 to 1,
// and a new StopSignal starts above the ids in the buffer it is given
// (RUNNING and REQUEST), not above every id another host gave. So a
// request for a run that has already ended does not stop the next one. It
// can stop a later run with the same id: after the wrap, or in a new host
// when the request lands after that host was made (the id read from RUNNING
// while the old host's run was still going). The detail is read when the
// stop is seen (the poll, or the end of a run whose id the request names),
// so it belongs to the run it was written for.

export const RUNNING = 0;
export const REQUEST = 1;
export const DETAIL = 2;
export const DETAIL_STOP = 0;
export const DETAIL_AND_DISABLE = 1;
/** The smallest buffer the layout needs. */
export const STOP_SIGNAL_BYTES = 12;

/** Asks the run that is current at this moment to stop: the detail, then
 * the request. Safe from any thread that holds the buffer; this is what the
 * page does. */
export function requestStopOn(i32: Int32Array, disable = false): void {
  Atomics.store(i32, DETAIL, disable ? DETAIL_AND_DISABLE : DETAIL_STOP);
  Atomics.store(i32, REQUEST, Atomics.load(i32, RUNNING));
}

/** What was asked when a run was stopped. */
export type StopDetail = "stop" | "stop-and-disable";

/** The worker's side: run ids, and the poll. */
export class StopSignal {
  readonly i32: Int32Array;
  #current = 0;
  #seq = 0;
  /** The detail of the stop asked for the current run, or for the run that
   * ended last; null when none was asked. */
  #detail: StopDetail | null = null;
  constructor(buffer: SharedArrayBuffer | ArrayBuffer) {
    if (buffer.byteLength < STOP_SIGNAL_BYTES) {
      throw new RangeError(`the stop signal needs at least ${STOP_SIGNAL_BYTES} bytes`);
    }
    this.i32 = new Int32Array(buffer, 0, STOP_SIGNAL_BYTES / 4);
    // A buffer handed on from a dead host may hold a stale request: start
    // above every id it has seen.
    this.#seq = Math.max(Atomics.load(this.i32, RUNNING), Atomics.load(this.i32, REQUEST), 0);
    Atomics.store(this.i32, RUNNING, 0);
  }
  /** An outermost run begins. */
  begin(): void {
    this.#seq = this.#seq >= 0x7fffffff ? 1 : this.#seq + 1;
    this.#current = this.#seq;
    this.#detail = null;
    Atomics.store(this.i32, RUNNING, this.#current);
  }
  /** It ended. */
  end(): void {
    this.#take();
    this.#current = 0;
    Atomics.store(this.i32, RUNNING, 0);
  }
  /** 1 if the current run is to stop. Never outside a run (a finalizer run
   * by closeState is not stoppable). */
  poll(): number {
    if (this.#current !== 0 && Atomics.load(this.i32, REQUEST) === this.#current) {
      this.#take();
      return 1;
    }
    return 0;
  }
  /**
   * The detail of the stop asked for the run in progress (read now, if the
   * request names it), or for the outermost run that ended last; null when
   * no stop was asked for it. The first detail seen for a run is kept.
   */
  requested(): StopDetail | null {
    this.#take();
    return this.#detail;
  }
  #take(): void {
    if (this.#detail !== null || this.#current === 0) return;
    if (Atomics.load(this.i32, REQUEST) !== this.#current) return;
    this.#detail =
      Atomics.load(this.i32, DETAIL) === DETAIL_AND_DISABLE ? "stop-and-disable" : "stop";
  }
}
