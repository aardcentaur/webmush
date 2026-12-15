// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { addTick, exitStatus, PAUSE_MS, TIMED_OUT, watch } from "./watchdog.mjs";

const WATCHDOG = fileURLToPath(new URL("./watchdog.mjs", import.meta.url));
const node = (code) => [process.execPath, "-e", code];
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a tick counts its own length; a pause counts as one tick", () => {
  assert.equal(addTick(1000, 240, 250), 1240);
  assert.equal(addTick(1000, PAUSE_MS, 250), 1000 + PAUSE_MS);
  assert.equal(addTick(1000, PAUSE_MS + 1, 250), 1250);
  assert.equal(addTick(0, 60 * 60 * 1000, 250), 250);
});

test("exit status: the command's code, or 128 plus the signal's number", () => {
  assert.equal(exitStatus(0, null), 0);
  assert.equal(exitStatus(3, null), 3);
  assert.equal(exitStatus(null, "SIGTERM"), 143);
  assert.equal(exitStatus(null, "SIGKILL"), 137);
});

test("a command that finishes passes its status on", async () => {
  assert.equal(await watch(node("process.exit(3)"), { tickMs: 20 }), 3);
  assert.equal(await watch(node(""), { limitSeconds: 30, tickMs: 20 }), 0);
});

test("a command still running past --limit is ended with 124", async () => {
  const t0 = performance.now();
  const status = await watch(node("setInterval(() => {}, 1000)"), { limitSeconds: 1, tickMs: 20 });
  assert.equal(status, TIMED_OUT);
  assert.ok(performance.now() - t0 < 5000, "ended soon after the limit");
});

test("a command that cannot be started exits 127", async () => {
  assert.equal(await watch(["/nonexistent/webmush-watchdog-test"], { tickMs: 20 }), 127);
});

test("the command is killed when the watchdog's parent goes away", async () => {
  // A parent that starts the watchdog over a long-running command, prints the
  // command's process id once it is known, and then exits at once.
  const parent = `
const { spawn } = require("node:child_process");
const w = spawn(process.execPath, [${JSON.stringify(WATCHDOG)}, process.execPath, "-e",
  "console.log('PID ' + process.pid); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
w.stdout.on("data", (d) => { process.stdout.write(d); if (/PID \\d+/.test(String(d))) process.exit(0); });
`;
  const p = spawn(process.execPath, ["-e", parent], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  await new Promise((r) => p.on("exit", r));
  const pid = Number(/PID (\d+)/.exec(out)?.[1]);
  assert.ok(pid > 0, `no process id in ${JSON.stringify(out)}`);
  const until = performance.now() + 5000;
  while (alive(pid) && performance.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(pid), false, "the command outlived its watchdog's parent");
});
