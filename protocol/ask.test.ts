// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The answer window's layout and the stop signal's helper.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER_STATUS, ANSWER_VALUE_TAG, ANSWER_WINDOW } from "./ask.ts";
import { requestStop, STOP_SIGNAL } from "./stop.ts";

test("the answer window's layout: a 64-byte header and a 64 KiB window", () => {
  assert.equal(ANSWER_WINDOW.HEADER_BYTES, 64);
  assert.equal(ANSWER_WINDOW.DATA_BYTES, 65536);
  assert.equal(ANSWER_WINDOW.BYTES, ANSWER_WINDOW.HEADER_BYTES + ANSWER_WINDOW.DATA_BYTES);
  const fields = [
    ANSWER_WINDOW.SIGNAL,
    ANSWER_WINDOW.ASK,
    ANSWER_WINDOW.STATUS,
    ANSWER_WINDOW.TOTAL,
    ANSWER_WINDOW.OFFSET,
    ANSWER_WINDOW.LENGTH,
  ];
  assert.equal(new Set(fields).size, fields.length);
  for (const f of fields) assert.ok(f >= 0 && f < ANSWER_WINDOW.HEADER_BYTES / 4);
  const statuses = Object.values(ANSWER_STATUS);
  assert.equal(new Set(statuses).size, 3);
  assert.ok(
    statuses.every((v) => (v as number) !== 0),
    "0 is never a status, so a zeroed header is not an answer",
  );
  assert.equal(new Set(Object.values(ANSWER_VALUE_TAG)).size, 6);
  assert.equal(ANSWER_WINDOW.BYTES, 65600);
});

test("requestStop asks the run in progress to stop, as engine/vm-host's requestStopOn does", () => {
  assert.equal(STOP_SIGNAL.RUNNING, 0);
  assert.equal(STOP_SIGNAL.REQUEST, 1);
  assert.equal(STOP_SIGNAL.DETAIL, 2);
  assert.equal(STOP_SIGNAL.BYTES, 12);
  const i32 = new Int32Array(new SharedArrayBuffer(STOP_SIGNAL.BYTES));
  assert.equal(requestStop(i32), 0, "nothing running");
  Atomics.store(i32, STOP_SIGNAL.RUNNING, 41);
  assert.equal(requestStop(i32), 41);
  assert.equal(Atomics.load(i32, STOP_SIGNAL.REQUEST), 41);
});
