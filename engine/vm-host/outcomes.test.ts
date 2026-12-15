// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Each outcome of a run (ok, error, syntax, memory, handler, stopped) is
// produced by a script written to cause it and reported correctly; a stop
// inside pcall, xpcall and
// a coroutine is still `stopped`; a stop requested from another thread
// through the shared stop signal ends the run.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import type { VmHost, VmState } from "../api/vm.ts";
import { loadVmHost } from "./host.ts";
import type { WebmushVmModule } from "./module.ts";
import { loadVmHostWith } from "./host.ts";
import createWebmushVM from "../../vm/dist/webmush-vm.js";
import type { WebmushVmFactory } from "./module.ts";
import { b, show, t } from "./testing.test.ts";

const run = (h: VmHost, s: VmState, src: string) => h.run(s, b(src), b("=chunk"));

test("ok carries the chunk's return values", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  assert.deepEqual(show(run(h, s, "return 1, 'two', nil, true")), {
    kind: "ok",
    values: [1, "<two>", null, true],
  });
  assert.deepEqual(show(run(h, s, "local x = 1")), { kind: "ok", values: [] });
});

test("error: a string error carries the message and a traceback", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  const r = run(h, s, "local function f() error('boom') end f()");
  assert.equal(r.kind, "error");
  if (r.kind !== "error") return;
  assert.equal(t(r.message), "chunk:1: boom");
  assert.ok(r.traceback !== null);
  assert.match(t(r.traceback), /^stack traceback:\n/);
  assert.match(t(r.traceback), /in function 'f'/);
});

test("error: a non-string error value is described, with no traceback", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  assert.deepEqual(show(run(h, s, "error({ code = 1 })")), {
    kind: "error",
    message: "<(error object is a table value)>",
    traceback: null,
  });
  assert.deepEqual(
    show(run(h, s, "error(setmetatable({}, { __tostring = function () return 'E7' end }))")),
    { kind: "error", message: "<E7>", traceback: null },
  );
});

test("error: the message is bytes, not text (invalid UTF-8 survives)", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  const r = run(h, s, "error('\\255\\0\\128', 0)");
  assert.equal(r.kind, "error");
  if (r.kind === "error") assert.deepEqual([...r.message], [255, 0, 128]);
});

test("syntax carries the message", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  const r = run(h, s, "this is not lua");
  assert.equal(r.kind, "syntax");
  if (r.kind === "syntax") assert.match(t(r.message), /^chunk:1: /);
  assert.equal(run(h, s, "return 1").kind, "ok");
});

test("memory: Lua cannot allocate; the state is still usable", async () => {
  let M: WebmushVmModule | null = null;
  const h = await loadVmHostWith(
    createWebmushVM as WebmushVmFactory,
    {},
    {
      onModule: (m) => (M = m),
    },
  );
  const s = h.createState("world");
  assert.ok(M !== null);
  const mod: WebmushVmModule = M;
  // Take every block malloc will give (64 MB, then 1 MB, then 4 KB pieces).
  // The pages are never written, so the machine does not commit them.
  const hog: number[] = [];
  for (const size of [64 << 20, 1 << 20, 4 << 10]) {
    for (;;) {
      const p = mod._malloc(size);
      if (p === 0) break;
      hog.push(p);
    }
  }
  const r = run(h, s, "local t = {} for i = 1, 1e7 do t[i] = { i } end return #t");
  for (const p of hog) mod._free(p);
  assert.deepEqual(show(r), { kind: "memory" });
  assert.deepEqual(show(run(h, s, "collectgarbage() return 1 + 1")), { kind: "ok", values: [2] });
});

test("handler: an error inside the error handler", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  const r = run(h, s, "debug.traceback = function () error('again') end error('boom')");
  assert.deepEqual(show(r), { kind: "handler" });
  assert.equal(run(h, s, "return 1").kind, "ok");
});

test("stopped: from the module's flag, also when pcall, xpcall or a coroutine catches it", async () => {
  let host: VmHost | null = null;
  const h = await loadVmHost({
    onOutput: (_s, line) => {
      if (t(line) === "stop me\n") host?.requestStop();
    },
  });
  host = h;
  const s = h.createState("world");
  const other = h.createState("plugin");
  const cases: Record<string, string> = {
    "plain loop": "print('stop me') while true do end",
    "pcall catches": "while true do pcall(function () print('stop me') while true do end end) end",
    "xpcall catches":
      "xpcall(function () print('stop me') while true do end end, " +
      "function (e) return e end) while true do end",
    "coroutine.resume catches":
      "local co = coroutine.create(function () print('stop me') " +
      "while true do end end) while true do coroutine.resume(co) end",
    "coroutine.wrap":
      "local co = coroutine.wrap(function () print('stop me') while true do end end) co()",
    "error handler": "xpcall(error, function () print('stop me') while true do end end)",
    "only C calls":
      "print('stop me') local s = string.rep('a', 50) while true do s:find('a+b') end",
    "debug.sethook first": "debug.sethook() print('stop me') while true do end",
    "stopped run returns a value":
      "pcall(function () print('stop me') while true do end end) return 1",
  };
  for (const [name, src] of Object.entries(cases)) {
    const r = run(h, s, src);
    assert.deepEqual(show(r), { kind: "stopped" }, name);
    // the state and another state are unaffected; the next run is not stopped
    assert.deepEqual(show(run(h, s, "return 'after'")), { kind: "ok", values: ["<after>"] }, name);
    assert.equal(run(h, other, "return 1").kind, "ok", name);
  }
  // a stop requested while nothing runs does not stop the next run
  h.requestStop();
  assert.deepEqual(show(run(h, s, "local n = 0 for i = 1, 300000 do n = n + 1 end return n")), {
    kind: "ok",
    values: [300000],
  });
});

test("stopped: a stop requested by another thread through stopSignal", async () => {
  const h = await loadVmHost();
  const s = h.createState("world");
  const signal = h.stopSignal;
  assert.ok(signal instanceof SharedArrayBuffer, "Node has shared memory");
  // What the page does: wait for a run, then ask for it to be stopped.
  const page = new Worker(
    `const { workerData } = require("node:worker_threads");
     const i32 = new Int32Array(workerData.signal);
     const nap = new Int32Array(new SharedArrayBuffer(4));
     while (Atomics.load(i32, 0) === 0) Atomics.wait(nap, 0, 0, 1);
     Atomics.wait(nap, 0, 0, 50);
     Atomics.store(i32, 1, Atomics.load(i32, 0));`,
    { eval: true, workerData: { signal } },
  );
  const t0 = performance.now();
  const r = run(h, s, "while true do end");
  const ms = performance.now() - t0;
  await page.terminate();
  assert.deepEqual(show(r), { kind: "stopped" });
  assert.ok(ms < 10_000, `stopped after ${ms} ms`);
  assert.equal(run(h, s, "return 1").kind, "ok");
});

test("stopped: the detail of the stop (stop only, or stop and disable) is known when it ends", async () => {
  let host: VmHost | null = null;
  let detailInside: string | null = "unread";
  const h = await loadVmHost({
    onOutput: (_s, line) => {
      const l = t(line);
      if (l === "stop me\n") host?.requestStop();
      if (l === "stop and disable me\n") {
        host?.requestStop(true);
        detailInside = host?.stopDetail() ?? null;
      }
    },
  });
  host = h;
  const s = h.createState("world");
  assert.equal(h.stopDetail(), null);
  assert.equal(run(h, s, "print('stop me') while true do end").kind, "stopped");
  assert.equal(h.stopDetail(), "stop");
  assert.equal(
    run(
      h,
      s,
      "pcall(function () print('stop and disable me') while true do end end) " +
        "while true do end",
    ).kind,
    "stopped",
  );
  assert.equal(detailInside, "stop-and-disable", "known while the run is still going");
  assert.equal(h.stopDetail(), "stop-and-disable", "and after it ended");
  assert.equal(run(h, s, "return 1").kind, "ok");
  assert.equal(h.stopDetail(), null, "a run that was not stopped has none");
});
