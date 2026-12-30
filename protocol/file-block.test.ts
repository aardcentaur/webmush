// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file block's layout and what it carries: text, and an error with its
// name and message as they were.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  closeFileBlock,
  errorFrom,
  errorText,
  FILE_BLOCK,
  FILE_BLOCK_OP,
  FILE_BLOCK_STATE,
  fileBlock,
  getText,
  putText,
} from "./file-block.ts";

test("the block's three views lie where the layout says and do not overlap", () => {
  const b = fileBlock(new SharedArrayBuffer(FILE_BLOCK.BYTES));
  assert.equal(b.i32.length, FILE_BLOCK.CELLS);
  assert.equal(b.f64.byteOffset, FILE_BLOCK.NUMBERS_AT);
  assert.ok(b.i32.byteLength <= FILE_BLOCK.NUMBERS_AT);
  assert.ok(b.f64.byteOffset + b.f64.byteLength <= FILE_BLOCK.HEADER_BYTES);
  assert.equal(b.data.byteOffset, FILE_BLOCK.HEADER_BYTES);
  assert.equal(b.data.length, FILE_BLOCK.DATA_BYTES);
  assert.equal(new Set(Object.values(FILE_BLOCK_OP)).size, Object.keys(FILE_BLOCK_OP).length);
});

test("text goes in and comes out, any character, any length that fits", () => {
  const { data } = fileBlock(new SharedArrayBuffer(FILE_BLOCK.BYTES));
  for (const text of ["", "s000123", "naïve \u2603 \ud83d\ude00", "x".repeat(10000)]) {
    const bytes = putText(data, text);
    assert.equal(bytes, text.length * 2);
    assert.equal(getText(data, bytes), text);
  }
  assert.equal(putText(data.subarray(0, 6), "four"), -1);
});

test("an error crosses with its name and its message", () => {
  const thrown = new Error("Invalid platform file handle");
  thrown.name = "UnknownError";
  const back = errorFrom(errorText(thrown));
  assert.equal(back.name, "UnknownError");
  assert.equal(back.message, "Invalid platform file handle");
  assert.equal(errorFrom(errorText("just words")).message, "just words");
  assert.equal(errorFrom(errorText(null)).name, "Error");
  assert.equal(errorFrom("not what errorText writes").message, "not what errorText writes");
});

/** `Atomics.waitAsync`: a sleeper on a cell that does not block this thread. */
type WaitAsync = (
  i32: Int32Array,
  index: number,
  value: number,
  timeoutMs: number,
) => { async: boolean; value: Promise<string> | string };

test("closing the block wakes a sleeper, which then finds it closed", async () => {
  const buffer = new SharedArrayBuffer(FILE_BLOCK.BYTES);
  const { i32 } = fileBlock(buffer);
  const waitAsync = (Atomics as unknown as { waitAsync: WaitAsync }).waitAsync;
  const sleeper = waitAsync(i32, FILE_BLOCK.STATE, FILE_BLOCK_STATE.IDLE, 5000);
  assert.equal(sleeper.async, true, "the sleeper is asleep before the block is closed");
  closeFileBlock(buffer);
  assert.equal(await sleeper.value, "ok", "woken, not timed out");
  assert.equal(Atomics.load(i32, FILE_BLOCK.STATE), FILE_BLOCK_STATE.CLOSED);
  // and nobody falls asleep on a closed block
  assert.equal(Atomics.wait(i32, FILE_BLOCK.STATE, FILE_BLOCK_STATE.IDLE, 0), "not-equal");
});
