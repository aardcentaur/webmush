#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `make skeleton-run`: the self-running test page's automatic run in each
// named browser, one after another, with nothing to type or paste. Starts
// the servers (serve.mjs), opens the automatic-run address in the first
// browser, waits for that browser's results to arrive at the results
// receiver, then goes on to the next. One browser at a time, because the
// page's store allows one open page per site. `make skeleton-measure` is the
// same with `--measure`: the browser measurement run instead, whose summary
// is a table of figures per browser. `make skeleton-storage` is the same
// with `--storage`: the storage measurement page (what each browser's private
// file system allows), a table of its rows per browser, always served on the
// same port (`STORAGE_PORT`) so that its browser data is at one site address;
// refused with a plain message when that port is in use.
//
//   node tools/serve/run.mjs [--measure | --storage] [--browsers "firefox safari chrome ladybird"]
//                            [--per-browser-seconds N] [--seconds N] [--fast-storage]
//
// With `--fast-storage` the test page runs with the engine's worker opening
// its files itself, with no file worker (`make skeleton-run STORAGE=fast`).
//
// Default: every one of Firefox, Safari, Chrome and Ladybird that is installed. A name
// that is unknown or not installed is reported and skipped. Each browser has
// a time limit, and the whole run has one; it always ends by itself. Both
// limits count running time only: an unattended Mac sleeps, every process
// and browser stops with it, and a limit on the wall clock would fire on
// waking for a run that was only asleep. Exits 1 if any step failed, a run
// stopped early, or a browser did not report (or no browser ran at all), and
// 0 otherwise.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { engineOf, runFailed, summarise } from "./results.mjs";

/** The browsers this command knows: their application names and engines. */
export const BROWSERS = {
  firefox: { app: "Firefox", engine: "firefox" },
  safari: { app: "Safari", engine: "safari" },
  chrome: { app: "Google Chrome", engine: "chromium" },
  ladybird: { app: "Ladybird", engine: "ladybird" },
};

/** Whether macOS has the application installed in one of the usual folders. */
export function appInstalled(app, dirs = ["/Applications", path.join(homedir(), "Applications")]) {
  return dirs.some((d) => existsSync(path.join(d, `${app}.app`)));
}

/**
 * Opens `address` in `app` with macOS's `open -a`; resolves when `open` has exited.
 * @returns {Promise<void>}
 */
export function openInApp(app, address) {
  return new Promise((resolve, reject) => {
    const p = spawn("open", ["-a", app, address], { stdio: "inherit" });
    p.once("error", reject);
    p.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`open exited ${code}`))));
  });
}

/**
 * A clock of running time. `tick()` is called every `beatMs` (by a timer
 * in the command, by hand in tests); a gap between ticks longer than `gapMs`
 * means the process was paused (the machine slept, or it was stopped), and
 * all of the gap but one beat is not counted. `running()` is the running
 * time so far in milliseconds; `paused()` the time not counted.
 */
export function runningClock({ now = () => performance.now(), beatMs = 500, gapMs = 5000 } = {}) {
  const start = now();
  let last = start,
    pausedMs = 0;
  return {
    beatMs,
    tick() {
      const t = now();
      if (t - last > gapMs) pausedMs += t - last - beatMs;
      last = t;
    },
    running: () => now() - start - pausedMs,
    paused: () => pausedMs,
  };
}

/**
 * A queue of saved results: `push` from the receiver, `next(ms)` resolves to
 * the next one, or to null if none arrives within `ms` of running time (of
 * `clock`, checked every beat; without a clock, of the wall clock).
 * @param {{ beatMs: number, running: () => number } | null} [clock]
 */
export function resultsQueue(clock = null) {
  const waiting = [];
  const held = [];
  return {
    push(saved) {
      const w = waiting.shift();
      if (w !== undefined) w(saved);
      else held.push(saved);
    },
    next(ms) {
      if (held.length > 0) return Promise.resolve(held.shift());
      return new Promise((resolve) => {
        const from = clock === null ? 0 : clock.running();
        const done = (v) => {
          clearTimeout(timer ?? undefined);
          clearInterval(watch ?? undefined);
          const i = waiting.indexOf(done);
          if (i >= 0) waiting.splice(i, 1);
          resolve(v);
        };
        const timer = clock === null ? setTimeout(() => done(null), ms) : null;
        const watch =
          clock === null
            ? null
            : setInterval(() => {
                if (clock.running() - from >= ms) done(null);
              }, clock.beatMs);
        waiting.push(done);
      });
    },
  };
}

/**
 * Runs the named browsers one after another. Everything but the opener and
 * the source of results is here, so that a test can drive it with stand-ins.
 * Returns one report per name and whether the run as a whole failed.
 * @param {{
 *   names: string[],
 *   address: string,
 *   installed?: (app: string) => boolean,
 *   open?: (app: string, address: string) => Promise<unknown>,
 *   next: (ms: number) => Promise<any>,
 *   perBrowserMs: number,
 *   log?: (line: string) => void,
 *   what?: string,
 *   onBrowser?: (name: string) => void,
 * }} options
 */
export async function runBrowsers({
  names,
  address,
  installed = appInstalled,
  open = openInApp,
  next,
  perBrowserMs,
  log = console.log,
  what = "the automatic run",
  onBrowser = () => {},
}) {
  const reports = [];
  for (const name of names) {
    const known = BROWSERS[name];
    if (known === undefined) {
      log(`${name}: not a browser this command knows (${Object.keys(BROWSERS).join(", ")})`);
      reports.push({ name, outcome: "unknown" });
      continue;
    }
    if (!installed(known.app)) {
      log(`${name}: ${known.app} is not installed; skipped`);
      reports.push({ name, outcome: "not-installed" });
      continue;
    }
    onBrowser(name);
    log(
      `${name}: opening ${what} in ${known.app}; do not touch the page ` +
        `(up to ${Math.round(perBrowserMs / 1000)} s of running time)`,
    );
    try {
      await open(known.app, address);
    } catch (e) {
      log(`${name}: could not open ${known.app}: ${e.message}`);
      reports.push({ name, outcome: "open-failed" });
      continue;
    }
    const saved = await next(perBrowserMs);
    if (saved === null) {
      log(
        `${name}: NO REPORT: the page did not finish within ${Math.round(
          perBrowserMs / 1000,
        )} s of running time`,
      );
      reports.push({ name, outcome: "no-report" });
      continue;
    }
    const engine = engineOf(saved.results?.userAgent);
    const failed = runFailed(saved.results);
    if (engine !== known.engine) {
      log(`${name}: the results came from a ${engine} page, not ${known.engine}`);
    }
    reports.push({
      name,
      outcome: engine === known.engine ? "reported" : "wrong-engine",
      file: saved.name,
      failed,
      summary: summarise(saved.results),
    });
  }
  const ran = reports.filter((r) => r.outcome === "reported" || r.outcome === "wrong-engine");
  const failed =
    ran.length === 0 ||
    reports.some(
      (r) =>
        r.outcome === "no-report" ||
        r.outcome === "open-failed" ||
        r.outcome === "wrong-engine" ||
        r.failed === true,
    );
  return { reports, failed };
}

/** A limit in seconds from the command line, or the default when absent or not a number. */
export function limitSeconds(given, fallback) {
  const n = Number(given);
  return given !== undefined && Number.isFinite(n) && n > 0 ? n : fallback;
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const { DEFAULT_BIN, STORAGE_PORT, startServe } = await import("./serve.mjs");
  const measure = process.argv.includes("--measure");
  const storage = !measure && process.argv.includes("--storage");
  const me = measure ? "skeleton-measure" : storage ? "skeleton-storage" : "skeleton-run";
  const given = (arg("browsers") ?? "").split(/[\s,]+/).filter((x) => x !== "");
  const names =
    given.length > 0
      ? given.map((x) => x.toLowerCase())
      : Object.keys(BROWSERS).filter((n) => appInstalled(BROWSERS[n].app));
  const perBrowserS = limitSeconds(
    arg("per-browser-seconds"),
    measure ? 1200 : storage ? 900 : 420,
  );
  const perBrowserMs = perBrowserS * 1000;
  const totalS = limitSeconds(arg("seconds"), Math.max(1, names.length) * perBrowserS + 120);
  // The overall limit, in running time: whatever happens, the command ends.
  const clock = runningClock();
  let current = null;
  let serve = null;
  let ending = false;
  setInterval(() => {
    clock.tick();
    if (ending || clock.running() < totalS * 1000) return;
    const asleep = Math.round(clock.paused() / 1000);
    console.log(
      `${me}: the overall limit of ${totalS} s of running time is up` +
        (asleep > 0 ? ` (and ${asleep} s more passed while the machine was paused)` : "") +
        (current === null ? "" : `; ${current} never finished`) +
        "; stopping",
    );
    ending = true;
    void (serve === null ? Promise.resolve() : serve.stop("the overall limit")).then(() =>
      process.exit(2),
    );
  }, clock.beatMs);
  if (names.length === 0) {
    console.log(`${me}: none of Firefox, Safari, Chrome or Ladybird is installed`);
    process.exit(1);
  }
  const queue = resultsQueue(clock);
  serve = await startServe({
    // The servers' own limit is on the wall clock; this command ends them.
    seconds: 0,
    bin: arg("bin") ?? DEFAULT_BIN,
    onResults: (saved) => queue.push(saved),
    // the storage measurement's origin is the same at every run
    pagePort: storage ? STORAGE_PORT : null,
    fastStorage: process.argv.includes("--fast-storage"),
  });
  const stopAll = (code) => serve.stop("finished").then(() => process.exit(code));
  process.on("SIGINT", () => void stopAll(130));
  process.on("SIGTERM", () => void stopAll(143));
  const began = clock.running();
  const { reports, failed } = await runBrowsers({
    names,
    address: measure
      ? serve.addresses.measure
      : storage
        ? serve.addresses.storage
        : serve.addresses.auto,
    next: (ms) => queue.next(ms),
    perBrowserMs,
    what: measure
      ? "the measurement run"
      : storage
        ? "the storage measurement"
        : "the automatic run",
    onBrowser: (name) => (current = name),
  });
  current = null;
  console.log("");
  console.log(`${me}: summary (${Math.round((clock.running() - began) / 1000)} s of running time)`);
  for (const r of reports) {
    if (r.summary !== undefined) {
      for (const line of r.summary) console.log(`  ${line}`);
      console.log(`    (skeleton-results/${r.file})`);
    } else console.log(`  ${r.name}: ${r.outcome}`);
  }
  console.log(failed ? `${me}: FAILED` : `${me}: all browsers passed`);
  await stopAll(failed ? 1 : 0);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(
      `${process.argv.includes("--storage") ? "skeleton-storage" : "skeleton-run"}: ${e.message}`,
    );
    process.exit(1);
  });
}
