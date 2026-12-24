// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A forced death (limits switched off, in the test
// build) is reported as death, the instance refuses further calls, and a new
// instance works.

import assert from "node:assert/strict";
import { test } from "node:test";
import createWebmushVM from "../../vm/dist/webmush-vm.js";
import type { VmDeathReport } from "../api/vm.ts";
import { loadVmHost, loadVmHostWith, VmDeadError } from "./host.ts";
import type { WebmushVmFactory } from "./module.ts";
import { b, PROBE_FACTORY, t, values } from "./testing.test.ts";

const DEEP_GSUB = `local function g(n) return (string.gsub("x", "x", function () return g(n + 1) end)) end
return g(1)`;

test("the production module cannot have its limits switched off", async () => {
  await assert.rejects(
    loadVmHostWith(
      createWebmushVM as WebmushVmFactory,
      {},
      {
        limitsOverride: { luaNesting: 50000 },
      },
    ),
    /only in the test build/,
  );
});

test("a browser stack overflow inside the module is a death, not an outcome", async () => {
  const reports: VmDeathReport[] = [];
  const h = await loadVmHostWith(
    PROBE_FACTORY,
    { onDeath: (r) => reports.push(r) },
    {
      limitsOverride: { luaNesting: 50000, parserNesting: 50000 },
    },
  );
  assert.equal(h.limits.luaNesting, 50000);
  const world = h.createState("world");
  const plugin = h.createState("plugin-1");
  assert.equal(h.run(plugin, b("x = 1"), b("=ok")).kind, "ok");

  let thrown: unknown = null;
  try {
    h.run(plugin, b(DEEP_GSUB), b("=deep"));
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown instanceof VmDeadError, `threw ${String(thrown)}`);
  // reported once, with the state and the call in progress
  assert.equal(reports.length, 1);
  const report = reports[0] as VmDeathReport;
  assert.equal(thrown.report, report);
  assert.equal(h.death, report);
  assert.equal(report.state, plugin);
  assert.equal(report.call.operation, "run");
  assert.equal(t(report.call.name as Uint8Array), "=deep");
  assert.equal(report.nesting.length, 1);
  assert.match(report.description, /RangeError|stack/i);

  // every later call is refused, on every state
  assert.throws(() => h.run(world, b("return 1"), b("=x")), VmDeadError);
  assert.throws(() => h.call(world, b("print")), VmDeadError);
  assert.throws(() => h.has(world, b("print")), VmDeadError);
  assert.throws(() => h.createState("again"), VmDeadError);
  assert.throws(() => h.closeState(world), VmDeadError);
  assert.throws(() => h.memory(), VmDeadError);
  assert.throws(() => h.requestStop(), VmDeadError);
  assert.throws(() => h.decodeImage(new Uint8Array(8), false), VmDeadError);
  assert.throws(() => h.metaphone(b("word"), 4), VmDeadError);
  assert.equal(reports.length, 1, "reported once");

  // a new instance works (the production module, with the table's limits)
  const fresh = await loadVmHost();
  const s = fresh.createState("world");
  assert.deepEqual(values(fresh.run(s, b("return 6 * 7"), b("=x"))), [42]);
  const nested = values(
    fresh.run(s, b(`local ok, e = pcall(function () ${DEEP_GSUB} end) return ok, e`), b("=x")),
  );
  assert.equal(nested[0], false);
  assert.match(t(nested[1] as Uint8Array), /C stack overflow/);
});
