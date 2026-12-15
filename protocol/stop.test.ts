// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The stop signal's layout and the page's one call.

import assert from "node:assert/strict";
import { test } from "node:test";
import { requestStop, STOP_DETAIL, STOP_SIGNAL } from "./stop.ts";

test("the layout: three 32-bit fields, twelve bytes", () => {
  assert.deepEqual(
    [STOP_SIGNAL.RUNNING, STOP_SIGNAL.REQUEST, STOP_SIGNAL.DETAIL, STOP_SIGNAL.BYTES],
    [0, 1, 2, 12],
  );
  assert.deepEqual([STOP_DETAIL.STOP, STOP_DETAIL.AND_DISABLE], [0, 1]);
});

test("requestStop names the run in progress and writes its detail", () => {
  const i32 = new Int32Array(new SharedArrayBuffer(STOP_SIGNAL.BYTES));
  Atomics.store(i32, STOP_SIGNAL.RUNNING, 7);
  assert.equal(requestStop(i32, true), 7);
  assert.deepEqual([...i32], [7, 7, STOP_DETAIL.AND_DISABLE]);
  Atomics.store(i32, STOP_SIGNAL.RUNNING, 8);
  assert.equal(requestStop(i32), 8);
  assert.deepEqual([...i32], [8, 8, STOP_DETAIL.STOP]);
  // nothing running: run 0, which never matches a run's id
  Atomics.store(i32, STOP_SIGNAL.RUNNING, 0);
  assert.equal(requestStop(i32, true), 0);
  assert.equal(Atomics.load(i32, STOP_SIGNAL.REQUEST), 0);
});
