#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Runs a command as its watchdog:
//
//   node tools/lib/watchdog.mjs [--limit SECONDS] COMMAND [ARGS...]
//
// - The command is ended (SIGKILL) as soon as this process's parent goes
//   away, so a test run that dies leaves no proxy or listener behind.
// - SIGINT, SIGTERM and SIGHUP are passed on to the command; one still there
//   5 s after a passed-on SIGTERM is killed.
// - With --limit, a command still running after that many seconds of running
//   time is ended, after a line on stderr saying why, and this exits 124.
//   Running time is counted in ticks, and a tick that took more than five
//   seconds (the machine slept, or this process was stopped) counts as one
//   tick, so a machine that slept does not end a healthy run.
//
// Otherwise the command's exit status is passed on (128 + the signal's
// number when a signal ended it), or 127 when it cannot be started.

import { spawn } from "node:child_process";
import { constants } from "node:os";

export const TICK_MS = 250;
export const PAUSE_MS = 5000;
export const GRACE_MS = 5000;
export const TIMED_OUT = 124;
/** @type {NodeJS.Signals[]} */
const FORWARDED = ["SIGINT", "SIGTERM", "SIGHUP"];

/** Running time after a tick that took `gapMs`: a pause counts as one tick. */
export function addTick(ranMs, gapMs, tickMs = TICK_MS) {
  return ranMs + (gapMs > PAUSE_MS ? tickMs : gapMs);
}

/** The exit status for a command that ended with `code` or by `signal`. */
export function exitStatus(code, signal) {
  if (signal) return 128 + (constants.signals[signal] ?? 0);
  return code ?? 1;
}

/**
 * Runs `argv` with this process's stdio and resolves to the exit status to
 * pass on.
 * @param {string[]} argv
 * @param {{ limitSeconds?: number, tickMs?: number }} [options]
 * @returns {Promise<number>}
 */
export function watch(argv, { limitSeconds, tickMs = TICK_MS } = {}) {
  const parent = process.ppid;
  const child = spawn(argv[0], argv.slice(1), { stdio: "inherit" });
  const killLater = () => setTimeout(() => child.kill("SIGKILL"), GRACE_MS).unref();
  const forward = FORWARDED.map((sig) => {
    const f = () => {
      child.kill(sig);
      if (sig === "SIGTERM") killLater();
    };
    process.on(sig, f);
    return /** @type {[NodeJS.Signals, () => void]} */ ([sig, f]);
  });
  return new Promise((resolve) => {
    let ran = 0;
    let last = performance.now();
    let ending = false;
    let orphaned = false;
    const done = (status) => {
      clearInterval(timer);
      for (const [sig, f] of forward) process.off(sig, f);
      resolve(status);
    };
    const timer = setInterval(() => {
      if (process.ppid !== parent) {
        orphaned = true;
        child.kill("SIGKILL");
        return;
      }
      const now = performance.now();
      ran = addTick(ran, now - last, tickMs);
      last = now;
      if (limitSeconds !== undefined && !ending && ran > limitSeconds * 1000) {
        ending = true;
        process.stderr.write(
          `watchdog: ${argv[0]} still running after ${limitSeconds} s of running time; ending it\n`,
        );
        child.kill("SIGTERM");
        killLater();
      }
    }, tickMs);
    child.on("error", (err) => {
      process.stderr.write(`watchdog: cannot run ${argv[0]}: ${err.message}\n`);
      done(127);
    });
    child.on("exit", (code, signal) => {
      done(orphaned ? 1 : ending ? TIMED_OUT : exitStatus(code, signal));
    });
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let limitSeconds;
  if (args[0] === "--limit") {
    limitSeconds = /^\d+$/.test(args[1] ?? "") ? Number(args[1]) : NaN;
    args.splice(0, 2);
  }
  if (Number.isNaN(limitSeconds) || args.length === 0) {
    process.stderr.write("usage: watchdog.mjs [--limit SECONDS] COMMAND [ARGS...]\n");
    process.exitCode = 2;
  } else {
    process.exitCode = await watch(args, { limitSeconds });
  }
}
