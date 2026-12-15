// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The input line a script took out of sight is shown to the player while it
// is masked for a password, and out of sight again once the mask goes off;
// a line in sight is left where it is; and what the page reports to the
// engine about the line's size does not change while the line is borrowed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { MaskedLinePlacement } from "./maskline.ts";
import { pageStateFrom } from "./startup.ts";

/** The page state as the page measures it, with the input line `formHeight` tall. */
const stateWith = (line: MaskedLinePlacement, formHeight: number) =>
  pageStateFrom({
    width: 800,
    height: 560,
    fontFamily: "monospace",
    fontSize: 14,
    charWidth: 8,
    lineHeight: 16,
    focused: true,
    dark: false,
    devicePixelRatio: 1,
    frame: { width: 800, height: 560 + line.reportedHeight(formHeight) },
  });

test("a line a script hid is shown while masked and hidden again when the mask goes off", () => {
  const line = new MaskedLinePlacement();
  assert.equal(line.placement, "shown");
  assert.equal(line.setHeight(0), "hidden");
  assert.equal(line.setMasked(true), "borrowed");
  assert.equal(line.setMasked(false), "hidden");
  // Hidden while masked: borrowed at once; given a height again: in the layout.
  line.setMasked(true);
  assert.equal(line.setHeight(0), "borrowed");
  assert.equal(line.setHeight(40), "shown");
  assert.equal(line.setHeight(0), "borrowed");
  assert.equal(line.setMasked(false), "hidden");
});

test("a line in sight stays as it is while masked", () => {
  const line = new MaskedLinePlacement();
  assert.equal(line.setMasked(true), "shown");
  assert.equal(line.setMasked(false), "shown");
  assert.equal(line.setHeight(30), "shown");
  assert.equal(line.setMasked(true), "shown");
  // In sight, the size reported is the size measured.
  assert.equal(line.reportedHeight(30), 30);
});

test("the state reported to the engine is the same while the line is borrowed", () => {
  const line = new MaskedLinePlacement();
  line.setHeight(0);
  // Out of sight the line measures 1 pixel (its clipped box).
  const hidden = stateWith(line, 1);
  line.setMasked(true);
  // Borrowed, the line measures its own height over the output; the report does not change.
  const borrowed = stateWith(line, 31);
  assert.deepEqual(borrowed, hidden);
  assert.equal(line.reportedHeight(33), 1);
  line.setMasked(false);
  assert.deepEqual(stateWith(line, 1), hidden);
});
