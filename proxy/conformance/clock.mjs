// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The suite's clock: time this process was running, not time that passed.
//
// When the Mac sleeps (an unattended Mac sleeps about 15 minutes at a time) or
// this process is stopped, every thread freezes but the wall clock and the
// system timers keep counting, so a limit written on them is overdue the
// moment the process wakes and fires before the frozen work can finish. A
// heartbeat measures the pauses: a gap of more than PAUSE_GAP ms between two
// looks at the clock is counted as a pause and left out of every reading
// here. Every reading looks at the clock first, so a pause is counted whether
// a timer, a socket or the beat itself is the first thing to run after it.
//
// A pause also makes a measurement of the proxy's own timing meaningless (its
// timers may or may not have been frozen too), so `pausedMs()` lets a case
// find out whether one happened while it ran.

const BEAT = 500;
const PAUSE_GAP = 5000;

let paused = 0; // ms of pauses counted so far
let last = performance.now();
const pauseLog = []; // { at: running ms when it ended, seconds }
const watchers = new Set();

function tick() {
  const now = performance.now();
  const gap = now - last;
  if (gap > PAUSE_GAP) {
    const lost = gap - BEAT;
    paused += lost;
    pauseLog.push({ at: now - paused, seconds: lost / 1000 });
  }
  last = now;
  return now;
}

const heartbeat = setInterval(() => {
  tick();
  for (const check of watchers) check();
}, BEAT);
heartbeat.unref();

/** Milliseconds this process has been running (pauses left out). */
export const runNow = () => tick() - paused;

/** Total milliseconds of pauses counted so far. */
export const pausedMs = () => {
  tick();
  return paused;
};

/** Every pause counted: `{ at, seconds }`, `at` in running milliseconds. */
export const pauses = () => pauseLog.slice();

/** Calls `fn` on every beat (a check that must keep running if the work hangs). */
export function onBeat(fn) {
  watchers.add(fn);
  return () => watchers.delete(fn);
}

/** Resolves after `ms` of running time. */
export async function sleep(ms) {
  const start = runNow();
  for (;;) {
    const left = ms - (runNow() - start);
    if (left <= 0) return;
    await new Promise((r) => setTimeout(r, left));
  }
}

/** Resolves to `null` after `ms` of running time: the losing side of a race. */
export const limit = (ms) => sleep(ms).then(() => null);

/** "" when no pause was counted between `since` (a `pausedMs()` reading) and now. */
export function pauseNote(since) {
  const s = (pausedMs() - since) / 1000;
  return s > 0 ? `${s.toFixed(1)} s` : "";
}
