// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The browser measurement run's plan: its page loads, their builds and the
// values each sweep tries, per column of the limits table.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CEILING,
  type MeasureLimits,
  measurePlan,
  reentryKs,
  reentrySweeps,
  REPEATS,
  secondsLeft,
  type SweepSpec,
  sweepValues,
  viewsAllowed,
  viewsColdLadder,
} from "./measure-plan.ts";

const CHROMIUM: MeasureLimits = {
  column: "chromium",
  luaNesting: 200,
  parserNesting: 200,
  sqliteExpressionDepth: 249,
  lpegCaptureNesting: 200,
  reentryWeight: 4,
  reentryCap: 16,
};
const OTHER: MeasureLimits = {
  column: "other",
  luaNesting: 30,
  parserNesting: 79,
  sqliteExpressionDepth: 79,
  lpegCaptureNesting: 40,
  reentryWeight: 4,
  reentryCap: 6,
};

const sweeps = (l: MeasureLimits): SweepSpec[] =>
  measurePlan(l).flatMap((x) => x.tasks.filter((t): t is SweepSpec => t !== "attacks"));

test("the kill attempts come first on the production module, then fresh loads per repeat", () => {
  const plan = measurePlan(CHROMIUM);
  assert.deepEqual(plan[0]?.build, "module");
  assert.deepEqual(plan[0]?.tasks, ["attacks"]);
  const ids = plan.map((x) => x.id);
  assert.deepEqual(ids.slice(1, 1 + 2 * REPEATS), [
    "pcall#1",
    "lpeg#1",
    "pcall#2",
    "lpeg#2",
    "pcall#3",
    "lpeg#3",
    "pcall#4",
    "lpeg#4",
    "pcall#5",
    "lpeg#5",
  ]);
  assert.deepEqual(ids.slice(-2), ["views", "reentry"]);
  assert.ok(ids.includes("sqlite"));
  assert.deepEqual(
    ids.filter((x) => x.startsWith("views-cold-")),
    viewsColdLadder(CHROMIUM).map((x) => x.key),
    "one fresh load per cold value",
  );
  // the builds: the Lua nesting limit and re-entry cap lifted at load time
  // only where those are measured
  for (const load of plan) {
    const kinds = load.tasks.map((t) => (t === "attacks" ? "attacks" : t.kind));
    if (load.build === "killable") {
      assert.ok(load.id === "reentry" || kinds.every((k) => k === "pcall"), load.id);
    }
  }
  assert.equal(plan.find((x) => x.id === "reentry")?.tasks.length, 0, "filled in later");
});

test("each sweep starts at the production limit it measures", () => {
  const byKey = new Map(sweeps(CHROMIUM).map((s) => [s.key, s]));
  assert.equal(byKey.get("pcall#1")?.from, 200);
  assert.equal(byKey.get("lpeg#3")?.from, 200);
  assert.equal(byKey.get("lpeg#3")?.where, "deep");
  assert.equal(byKey.get("like-deep")?.from, 249, "wildcards the 498-byte limit admits");
  assert.equal(byKey.get("expr-deep")?.from, 249);
  assert.equal(byKey.get("dbexpr-deep")?.from, 249);
  assert.equal(byKey.get("parser-deep")?.from, 200);
  assert.equal(byKey.get("json-shallow")?.to, CEILING.json);
  const other = new Map(sweeps(OTHER).map((s) => [s.key, s]));
  assert.equal(other.get("pcall#1")?.from, 30);
  assert.equal(other.get("pcall#1")?.step, 2, "finer steps for the shallow column");
  assert.equal(other.get("lpeg#1")?.from, 40);
  assert.equal(other.get("expr-deep")?.from, 79);
  assert.equal(other.get("parser-deep")?.from, 79);
});

test("sweep keys are unique and every sweep goes to a measurement row", () => {
  for (const l of [CHROMIUM, OTHER]) {
    const all = [...sweeps(l), ...reentrySweeps(reentryKs([830]))];
    assert.equal(new Set(all.map((s) => s.key)).size, all.length);
    assert.ok(all.every((s) => /^(pcall|lpeg|like|json|expr|reentry|parser|views)$/.test(s.row)));
  }
});

test("stacked views: the cold ladder, one value per load, and the production allowance", () => {
  const cold = viewsColdLadder(CHROMIUM);
  assert.ok(cold.every((s) => s.cold === true && s.from === s.to && s.where === "deep"));
  assert.ok(
    cold.every((s, i) => i === 0 || s.from > (cold[i - 1]?.from ?? 0)),
    "rising",
  );
  assert.equal(viewsAllowed(CHROMIUM), 123);
  assert.equal(viewsAllowed(OTHER), 38);
  assert.ok((viewsColdLadder(OTHER)[0]?.from ?? 0) < (viewsColdLadder(CHROMIUM)[0]?.from ?? 0));
});

test("the re-entry k values come from the smallest pcall death", () => {
  assert.deepEqual(reentryKs([830, 720, 835]), [7, 28]);
  assert.deepEqual(reentryKs([73, 109]), [1, 4]);
  assert.deepEqual(reentryKs([]), [2, 8]);
  const r = reentrySweeps([8, 32]);
  assert.deepEqual(
    r.map((s) => s.k),
    [0, 8, 32],
  );
  assert.ok(r.every((s) => s.from === 1 && s.step === 1));
});

test("the values a sweep tries, and the time left", () => {
  assert.deepEqual(sweepValues({ from: 200, step: 5, to: 215 }), [200, 205, 210, 215]);
  assert.deepEqual(sweepValues({ from: 10, step: 10, to: 5 }), []);
  const plan = measurePlan(CHROMIUM);
  const all = plan.reduce((a, x) => a + x.estimateS, 0);
  assert.equal(secondsLeft(plan, 0, []), all);
  // the first load took twice its estimate: what is left is scaled by two
  const first = plan[0]?.estimateS ?? 0;
  assert.equal(secondsLeft(plan, 1, [2 * first]), 2 * (all - first));
  assert.equal(secondsLeft(plan, plan.length, []), 0);
});
