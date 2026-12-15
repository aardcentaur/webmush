// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The wrap column worked out again when a script calls TextRectangle.

import assert from "node:assert/strict";
import { test } from "node:test";
import { harness } from "./testing.test.ts";

function setUp(autoWrap: boolean) {
  const h = harness({
    world(core) {
      core.model.options.setNumber("wrap_column", 80);
      core.model.options.setNumber("auto_wrap_window_width", autoWrap ? 1 : 0);
    },
  });
  const d = h.decoders[0];
  if (d === undefined) throw new Error("no decoder");
  const sizes: [number, number][] = [];
  (d as unknown as { windowSize: (w: number, r: number) => void }).windowSize = (w, r) =>
    void sizes.push([w, r]);
  return { h, d, sizes };
}

test("auto wrap turned on, then TextRectangle with the width unchanged: the column follows at once", () => {
  const { h, d, sizes } = setUp(false);
  const o = h.core.model.options;
  h.core.setWindowSize(120, 40);
  assert.equal(o.getNumber("wrap_column"), 80);
  o.setNumber("auto_wrap_window_width", 1);
  sizes.length = 0;
  h.core.textRectangleChanged();
  assert.equal(o.getNumber("wrap_column"), 120);
  // The changed column reached the decoder through the option, which sends the size itself.
  assert.equal(d.settings.wrapColumn, 120);
  assert.deepEqual(sizes, []);
  // Called again with nothing changed, the size is still sent, as SendWindowSizes is.
  h.core.textRectangleChanged();
  assert.deepEqual(sizes, [[120, 40]]);
});

test("TextRectangle with auto wrap off leaves the column and sends the size", () => {
  const { h, sizes } = setUp(false);
  h.core.setWindowSize(120, 40);
  sizes.length = 0;
  h.core.textRectangleChanged();
  assert.equal(h.core.model.options.getNumber("wrap_column"), 80);
  assert.deepEqual(sizes, [[80, 40]]);
});

test("TextRectangle before the page has reported a size does nothing", () => {
  const { h, sizes } = setUp(true);
  h.core.textRectangleChanged();
  assert.equal(h.core.model.options.getNumber("wrap_column"), 80);
  assert.deepEqual(sizes, []);
});
