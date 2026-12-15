// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The line record's run-time check: where the engine wrapped a line.

import assert from "node:assert/strict";
import { test } from "node:test";
import { lineSchema, linesSchema } from "./lines.ts";
import * as s from "./schema.ts";

const text = Uint8Array.from("the quick brown fox jumps", (c) => c.charCodeAt(0));

const line = (breaks?: unknown): Record<string, unknown> => ({
  id: 1,
  kind: "mud",
  text,
  runs: [{ length: text.length, fore: 0xc0c0c0, back: 0, flags: 0, link: null }],
  ...(breaks === undefined ? {} : { breaks }),
  ended: true,
  time: 0,
});

test("a line with no breaks, one or several in rising order inside the text is accepted", () => {
  assert.deepEqual(s.check(lineSchema, line()), []);
  assert.deepEqual(s.check(lineSchema, line([19])), []);
  assert.deepEqual(s.check(lineSchema, line([1, 9, 19, 24])), []);
});

test("breaks out of order, at either end, past the text or not whole numbers are refused", () => {
  assert.deepEqual(s.check(lineSchema, line([19, 9])), ["$.breaks[1]: 9 does not come after 19"]);
  assert.deepEqual(s.check(lineSchema, line([9, 9])), ["$.breaks[1]: 9 does not come after 9"]);
  assert.deepEqual(s.check(lineSchema, line([0])), [
    "$.breaks[0]: 0 is not inside the text of 25 bytes",
  ]);
  assert.deepEqual(s.check(lineSchema, line([25])), [
    "$.breaks[0]: 25 is not inside the text of 25 bytes",
  ]);
  assert.deepEqual(s.check(lineSchema, line([30])), [
    "$.breaks[0]: 30 is not inside the text of 25 bytes",
  ]);
  assert.deepEqual(s.check(lineSchema, line([-1])), [
    "$.breaks[0]: -1 is not inside the text of 25 bytes",
  ]);
  assert.deepEqual(s.check(lineSchema, line([4.5])), ["$.breaks[0]: expected a whole number"]);
  assert.deepEqual(s.check(lineSchema, line(19)), ["$.breaks: expected an array"]);
});

test("a line's other fields are still checked, and a bad break is named in a batch by its path", () => {
  assert.deepEqual(s.check(lineSchema, { ...line(), id: "1" }), ["$.id: expected a whole number"]);
  const batch = {
    version: 1,
    kind: "lines",
    changes: [{ op: "finish", line: line([3, 2]) }],
  };
  assert.deepEqual(s.check(linesSchema, batch), [
    "$.changes[0].line.breaks[1]: 2 does not come after 3",
  ]);
});
