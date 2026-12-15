// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The stop signal: shared memory the page writes to stop a runaway script
// while the worker is too busy to read messages. The layout is engine/vm-host's (engine/api/vm.ts,
// `VmHost.stopSignal`; engine/vm-host/stop.ts), restated here because the page
// may not import the engine. The two must stay equal.
//
//   Int32Array over the buffer (at least STOP_SIGNAL.BYTES long)
//   [RUNNING]  the id of the current outermost run, 0 when none; written by
//              the worker when a run begins and ends
//   [REQUEST]  the id of the run someone wants stopped; written by the page
//   [DETAIL]   what else to do: STOP_DETAIL.STOP (stop only) or
//              STOP_DETAIL.AND_DISABLE (also switch off the trigger, alias,
//              timer or plugin callback that started the run); written by
//              the page before REQUEST, read by the engine when it handles
//              the stop
//
// The worker numbers runs upwards, wrapping from 2^31 - 1 back to 1, and
// REQUEST is never cleared. A new VM host (each world that opens gets one)
// starts above the ids still in the buffer, not above every id another
// host gave. So a request for a run that has already ended does not stop
// the next one. It can stop a later run that gets the same id: after the
// wrap, or in a new host when the request lands after that host was made
// (the id read from RUNNING while the old host's run was still going). The
// detail travels with the request because a busy worker reads no messages:
// by the time it could read one, the run it was about has ended.
//
// If a script is waiting in an ask, the page also answers that ask with the
// status "stopped" after setting the signal (see ask.ts, ANSWER_WINDOW).

/** Where things are in the stop signal. */
export const STOP_SIGNAL = {
  /** Int32 index: the id of the run in progress, 0 when none. */
  RUNNING: 0,
  /** Int32 index: the id of the run to stop. */
  REQUEST: 1,
  /** Int32 index: what else to do (`STOP_DETAIL`). */
  DETAIL: 2,
  /** The smallest buffer the layout needs, in bytes. */
  BYTES: 12,
} as const;

/** The values of `STOP_SIGNAL.DETAIL`. */
export const STOP_DETAIL = {
  /** Stop the run only. */
  STOP: 0,
  /** Stop it, and switch off what started it. */
  AND_DISABLE: 1,
} as const;

/**
 * Asks the run that is in progress at this moment to stop, from any thread
 * that holds the buffer: writes the detail, then the request. Returns the id
 * of that run (0 if nothing was running).
 */
export function requestStop(stopSignal: Int32Array, disable = false): number {
  const run = Atomics.load(stopSignal, STOP_SIGNAL.RUNNING);
  Atomics.store(
    stopSignal,
    STOP_SIGNAL.DETAIL,
    disable ? STOP_DETAIL.AND_DISABLE : STOP_DETAIL.STOP,
  );
  Atomics.store(stopSignal, STOP_SIGNAL.REQUEST, run);
  return run;
}
