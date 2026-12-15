// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The run over several browsers, driven with a stand-in opener: everything
// the command does except the one call that opens a browser application.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { limitSeconds, resultsQueue, runBrowsers, runningClock } from "./run.mjs";

const UA = {
  Firefox: "Mozilla/5.0 (Macintosh; rv:133.0) Gecko/20100101 Firefox/133.0",
  Safari:
    "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 " +
    "Safari/605.1.15",
  "Google Chrome":
    "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Chrome/131.0.0.0 Safari/537.36",
};

const results = (app, status = "PASS") => ({
  userAgent: UA[app],
  mode: "auto",
  phase: "done",
  results: [{ n: "1", status, observed: "x" }],
});

/** A stand-in opener: each browser "runs" the page and posts to the queue. */
function stand(queue, behave) {
  const opened = [];
  return {
    opened,
    open: (app, address) => {
      opened.push([app, address]);
      const b = behave[app] ?? "pass";
      if (b === "cannot-open") return Promise.reject(new Error("no such app"));
      if (b !== "silent") {
        setTimeout(
          () =>
            queue.push({
              name: `${app}.json`,
              results: results(app, b === "fail" ? "FAIL" : "PASS"),
            }),
          10,
        );
      }
      return Promise.resolve();
    },
  };
}

const quiet = () => {};

describe("runBrowsers", () => {
  test("opens each browser in turn, one at a time, and passes when every run passes", async () => {
    const q = resultsQueue();
    const s = stand(q, {});
    const r = await runBrowsers({
      names: ["firefox", "safari", "chrome"],
      address: "http://127.0.0.1:8501/x?restart",
      installed: () => true,
      open: s.open,
      next: (ms) => q.next(ms),
      perBrowserMs: 2000,
      log: quiet,
    });
    assert.deepEqual(
      s.opened.map(([a]) => a),
      ["Firefox", "Safari", "Google Chrome"],
    );
    assert.ok(s.opened.every(([, u]) => u === "http://127.0.0.1:8501/x?restart"));
    assert.deepEqual(
      r.reports.map((x) => x.outcome),
      ["reported", "reported", "reported"],
    );
    assert.equal(r.failed, false);
  });

  test("a failed step fails the run", async () => {
    const q = resultsQueue();
    const s = stand(q, { Safari: "fail" });
    const r = await runBrowsers({
      names: ["firefox", "safari"],
      address: "a",
      installed: () => true,
      open: s.open,
      next: (ms) => q.next(ms),
      perBrowserMs: 2000,
      log: quiet,
    });
    assert.equal(r.reports[1].failed, true);
    assert.match(r.reports[1].summary[0], /^safari auto: 0 PASS, 1 FAIL/);
    assert.equal(r.failed, true);
  });

  test("a browser that never reports is reported after its time limit, and the next one runs", async () => {
    const q = resultsQueue();
    const s = stand(q, { Firefox: "silent" });
    const lines = [];
    const r = await runBrowsers({
      names: ["firefox", "chrome"],
      address: "a",
      installed: () => true,
      open: s.open,
      next: (ms) => q.next(ms),
      perBrowserMs: 100,
      log: (l) => lines.push(l),
    });
    assert.deepEqual(
      r.reports.map((x) => x.outcome),
      ["no-report", "reported"],
    );
    assert.ok(lines.some((l) => /firefox: NO REPORT/.test(l)));
    assert.equal(r.failed, true);
  });

  test("a browser that is not installed or not known is reported, not fatal", async () => {
    const q = resultsQueue();
    const s = stand(q, {});
    const r = await runBrowsers({
      names: ["safari", "lynx", "chrome"],
      address: "a",
      installed: (app) => app !== "Safari",
      open: s.open,
      next: (ms) => q.next(ms),
      perBrowserMs: 2000,
      log: quiet,
    });
    assert.deepEqual(
      r.reports.map((x) => x.outcome),
      ["not-installed", "unknown", "reported"],
    );
    assert.deepEqual(
      s.opened.map(([a]) => a),
      ["Google Chrome"],
    );
    assert.equal(r.failed, false);
  });

  test("nothing run at all, or an opener that fails, fails the run", async () => {
    const q = resultsQueue();
    const none = await runBrowsers({
      names: ["safari"],
      address: "a",
      installed: () => false,
      open: stand(q, {}).open,
      next: (ms) => q.next(ms),
      perBrowserMs: 100,
      log: quiet,
    });
    assert.equal(none.failed, true);
    const broken = await runBrowsers({
      names: ["firefox"],
      address: "a",
      installed: () => true,
      open: stand(q, { Firefox: "cannot-open" }).open,
      next: (ms) => q.next(ms),
      perBrowserMs: 100,
      log: quiet,
    });
    assert.deepEqual(
      broken.reports.map((x) => x.outcome),
      ["open-failed"],
    );
    assert.equal(broken.failed, true);
  });

  test("results from a different engine than the browser opened are not counted as its run", async () => {
    const q = resultsQueue();
    const r = await runBrowsers({
      names: ["firefox"],
      address: "a",
      installed: () => true,
      open: () => {
        setTimeout(() => q.push({ name: "c.json", results: results("Google Chrome") }), 10);
        return Promise.resolve();
      },
      next: (ms) => q.next(ms),
      perBrowserMs: 2000,
      log: quiet,
    });
    assert.deepEqual(
      r.reports.map((x) => x.outcome),
      ["wrong-engine"],
    );
    assert.equal(r.failed, true);
  });
});

describe("limits in running time", () => {
  test("the clock does not count a pause between ticks", () => {
    let t = 0;
    const c = runningClock({ now: () => t, beatMs: 500, gapMs: 5000 });
    for (let i = 0; i < 10; i++) {
      t += 500;
      c.tick();
    }
    assert.equal(c.running(), 5000);
    // the machine sleeps for 15 minutes: one late tick
    t += 900_000;
    c.tick();
    assert.equal(c.paused(), 900_000 - 500);
    assert.equal(c.running(), 5500);
    // a slow tick below the gap is running time
    t += 3000;
    c.tick();
    assert.equal(c.running(), 8500);
  });

  test("waiting for results ends after the running time, not the wall time", async () => {
    let running = 0;
    const clock = { beatMs: 5, running: () => running, paused: () => 0 };
    const q = resultsQueue(clock);
    const waiting = q.next(1000);
    let settled = false;
    void waiting.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(settled, false, "no running time has passed");
    running = 1000;
    assert.equal(await waiting, null);
    const late = q.next(1000);
    q.push({ name: "x.json" });
    assert.deepEqual(await late, { name: "x.json" });
  });

  test("a limit from the command line, or the default", () => {
    assert.equal(limitSeconds(undefined, 420), 420);
    assert.equal(limitSeconds("90", 420), 90);
    assert.equal(limitSeconds("soon", 420), 420);
    assert.equal(limitSeconds("0", 420), 420);
  });

  test("the measurement run opens each browser in the order named, saying what it runs", async () => {
    const q = resultsQueue();
    const s = stand(q, {});
    const lines = [];
    const seen = [];
    const r = await runBrowsers({
      names: ["safari", "firefox"],
      address: "http://127.0.0.1:8501/x?restart&measurerun",
      installed: () => true,
      open: s.open,
      next: (ms) => q.next(ms),
      perBrowserMs: 2000,
      log: (l) => lines.push(l),
      what: "the measurement run",
      onBrowser: (n) => seen.push(n),
    });
    assert.deepEqual(
      s.opened.map(([a]) => a),
      ["Safari", "Firefox"],
    );
    assert.deepEqual(seen, ["safari", "firefox"]);
    assert.ok(lines.some((l) => /^safari: opening the measurement run in Safari/.test(l)));
    assert.equal(r.failed, false);
  });
});

test("the storage measurement's port is its own: never handed out, refused plainly when busy", async () => {
  const { STORAGE_PORT, freePorts, portBusy } = await import("./serve.mjs");
  await assert.rejects(freePorts(1, STORAGE_PORT, STORAGE_PORT), /fewer than 1 free ports/);
  assert.match(portBusy(STORAGE_PORT), new RegExp(`^port ${STORAGE_PORT} is in use\\.`));
  assert.match(portBusy(STORAGE_PORT), /lsof -nP -iTCP:8599/);
});
