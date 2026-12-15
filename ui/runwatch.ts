// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// When the page offers to stop a script. The worker writes the id of the
// run in progress into the stop signal and clears it when the run ends; a
// run that is still the same one a second later is a script that is busy,
// which is when the page shows its stop bar. A script waiting for an answer
// in a dialog is not busy (the dialog is the page's to close), and ordinary
// scripts, which end in milliseconds, never show it.
//
// While a world opens (from the page's request until the world is open or
// has failed), its plugins load, and one plugin's load can take seconds as
// a single run; MUSHclient shows nothing then, and the page says the world
// is opening. So while opening, a run must last `OPENING_BUSY_MS` before the
// bar shows; once the world is open the usual second applies, counted from
// when the run began, not from when opening ended.

/** How long one run must have been going before the stop bar shows, in milliseconds. */
export const BUSY_MS = 1000;
/** The same while a world is opening and its plugins load. */
export const OPENING_BUSY_MS = 10_000;
/** How often the page looks at the signal, in milliseconds. */
export const WATCH_MS = 250;

export class RunWatch {
  #run = 0;
  #since = 0;

  /**
   * Looks at the signal. `run` is the id of the run in progress (0 for none);
   * `waiting` is true while a dialog is open or the engine sleeps in an ask;
   * `opening` while a world is opening. Returns whether the stop bar shows.
   */
  sample(run: number, waiting: boolean, now: number, opening = false): boolean {
    if (run !== this.#run) {
      this.#run = run;
      this.#since = now;
    }
    return run !== 0 && !waiting && now - this.#since >= (opening ? OPENING_BUSY_MS : BUSY_MS);
  }
}
