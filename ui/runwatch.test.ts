// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { BUSY_MS, OPENING_BUSY_MS, RunWatch } from "./runwatch.ts";

test("a run that ends within a second never shows the bar", () => {
  const w = new RunWatch();
  assert.equal(w.sample(1, false, 0), false);
  assert.equal(w.sample(1, false, BUSY_MS - 1), false);
  assert.equal(w.sample(0, false, BUSY_MS), false);
});

test("the same run seen for a second shows the bar until it ends", () => {
  const w = new RunWatch();
  w.sample(7, false, 100);
  assert.equal(w.sample(7, false, 100 + BUSY_MS), true);
  assert.equal(w.sample(7, false, 5000), true);
  assert.equal(w.sample(0, false, 5100), false);
});

test("many short runs one after another are not one busy run", () => {
  const w = new RunWatch();
  let shown = false;
  for (let t = 0; t < 5000; t += 250) shown ||= w.sample(1 + t / 250, false, t);
  assert.equal(shown, false);
});

test("a script waiting in a dialog is not busy; once it resumes, the same run is busy again", () => {
  const w = new RunWatch();
  w.sample(3, false, 0);
  assert.equal(w.sample(3, true, 5000), false);
  assert.equal(w.sample(3, false, 5100), true, "still the same run: busy since it began");
});

test("while a world opens a run may go on for ten seconds; once open, a second, counted from the run's start", () => {
  const w = new RunWatch();
  w.sample(5, false, 0, true);
  assert.equal(w.sample(5, false, BUSY_MS, true), false, "a plugin loading: no bar");
  assert.equal(w.sample(5, false, OPENING_BUSY_MS - 1, true), false);
  assert.equal(w.sample(5, false, OPENING_BUSY_MS, true), true, "ten seconds is too long");
  // opening ends while the same run goes on: the second counts from when it began
  const v = new RunWatch();
  v.sample(9, false, 0, true);
  assert.equal(v.sample(9, false, 600, true), false);
  assert.equal(v.sample(9, false, 900, false), false);
  assert.equal(v.sample(9, false, BUSY_MS, false), true, "not restarted when opening ended");
  // a run that began after opening ended: the usual second
  assert.equal(v.sample(10, false, 2000, false), false);
  assert.equal(v.sample(10, false, 2000 + BUSY_MS, false), true);
});
