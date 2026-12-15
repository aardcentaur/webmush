// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { KeptSelection, type ShownSelection } from "./keptselection.ts";

const sel = (line: number, from: number, to: number): ShownSelection => ({
  start: { line, offset: from },
  end: { line, offset: to },
});

test("the output's selection taken by the input line is kept, drawn and still reported", () => {
  const k = new KeptSelection(true);
  const a = sel(3, 0, 5);
  assert.deepEqual(k.selectionChanged(a), { report: a, draw: undefined });
  // A command sent: the input's text is selected and the page's selection leaves the output.
  assert.deepEqual(k.selectionChanged(null), { report: a, draw: a });
  assert.deepEqual(k.kept, a);
  // Further changes inside the input line leave it as it is.
  assert.deepEqual(k.selectionChanged(null), { report: a, draw: undefined });
});

test("a new selection in the output replaces the kept one", () => {
  const k = new KeptSelection(true);
  k.selectionChanged(sel(1, 0, 2));
  k.selectionChanged(null);
  const b = sel(2, 1, 4);
  assert.deepEqual(k.selectionChanged(b), { report: b, draw: null });
  assert.equal(k.kept, null);
});

test("a press in the output outside the kept selection drops it; one inside leaves it", () => {
  const k = new KeptSelection(true);
  k.selectionChanged(sel(1, 0, 2));
  k.selectionChanged(null);
  assert.equal(k.pressed(true), false);
  assert.notEqual(k.kept, null);
  assert.equal(k.pressed(false), true);
  assert.equal(k.kept, null);
  // The click's empty selection is reported as nothing selected, and nothing comes back.
  assert.deepEqual(k.selectionChanged(null), { report: null, draw: undefined });
});

test("a click in the output with nothing kept clears what was last seen", () => {
  const k = new KeptSelection(true);
  k.selectionChanged(sel(1, 0, 2));
  assert.equal(k.pressed(false), false);
  assert.deepEqual(k.selectionChanged(null), { report: null, draw: undefined });
  assert.equal(k.kept, null);
});

test("without a way to draw it nothing is kept", () => {
  const k = new KeptSelection(false);
  k.selectionChanged(sel(1, 0, 2));
  assert.deepEqual(k.selectionChanged(null), { report: null, draw: undefined });
  assert.equal(k.kept, null);
});

test("copying: the output's own selection, else the kept one unless the input has its own", () => {
  const k = new KeptSelection(true);
  assert.equal(k.copySource(false, false), "none");
  k.selectionChanged(sel(1, 0, 2));
  k.selectionChanged(null);
  assert.equal(k.copySource(true, true), "output");
  assert.equal(k.copySource(false, false), "kept");
  assert.equal(k.copySource(false, true), "none");
  assert.equal(k.drop(), true);
  assert.equal(k.copySource(false, false), "none");
  assert.equal(k.drop(), false);
});
