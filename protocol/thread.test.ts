// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The thread block (thread.ts): its layout, the wake cell, a result handed
// over in pieces with both ends in one thread (each end's sleep is where the
// other end acts, as engine/script/window-asker.test.ts does for the answer window), the
// page's mark for a worker that failed, the value lists, and the messages.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION as V } from "./envelope.ts";
import { checkMessage } from "./messages.ts";
import * as s from "./schema.ts";
import { ANSWER_WINDOW } from "./ask.ts";
import { FILE_WINDOW } from "./thread-files.ts";
import { STOP_SIGNAL } from "./stop.ts";
import {
  blockCells,
  decodeValueList,
  encodeValueList,
  endThread,
  giveResult,
  readEndedReason,
  runMessageFor,
  setThreadState,
  THREAD_BLOCK as B,
  THREAD_COLLECT,
  THREAD_STATE,
  type ThreadStartMessage,
  takeResult,
  threadDoneSchema,
  threadEndSchema,
  threadRunSchema,
  threadStartSchema,
} from "./thread.ts";

const bytes = (n: number, seed = 0): Uint8Array =>
  new Uint8Array(n).map((_, i) => (i * 7 + seed) & 0xff);

test("the block's layout: a header of 16 cells, then 64 KiB", () => {
  assert.equal(B.HEADER_BYTES, 64);
  assert.equal(B.DATA_BYTES, 65536);
  assert.equal(B.BYTES, 64 + 65536);
  assert.equal(B.CELLS * 4, B.HEADER_BYTES);
  const named = [B.STATE, B.COLLECT, B.PIECE, B.ACK, B.TOTAL, B.LENGTH, B.INTERRUPT];
  assert.equal(new Set(named).size, named.length);
  assert.ok(Math.max(...named) < B.CELLS);
  assert.equal(blockCells(new SharedArrayBuffer(B.BYTES)).length, B.CELLS);
  assert.deepEqual(Object.values(THREAD_STATE), [0, 1, 2, 3, 4]);
});

test("changing a state adds 1 to the wake cell and notifies it", () => {
  const block = new SharedArrayBuffer(B.BYTES);
  const wake = new SharedArrayBuffer(4);
  const cell = new Int32Array(wake);
  setThreadState(block, wake, THREAD_STATE.RUNNING);
  setThreadState(block, wake, THREAD_STATE.FINISHED);
  assert.equal(Atomics.load(blockCells(block), B.STATE), THREAD_STATE.FINISHED);
  assert.equal(cell[0], 2);
  // a sleeper that read the cell before the change wakes at once
  assert.equal(Atomics.wait(cell, 0, 1, 1), "not-equal");
});

/** The engine's part, played from inside the thread's sleep: reads the piece in the window and acknowledges it. */
function engineReading(block: SharedArrayBuffer) {
  const i32 = blockCells(block);
  const pieces: { sequence: number; length: number; total: number }[] = [];
  const got: Uint8Array[] = [];
  const wait = (_i32: Int32Array, index: number): void => {
    assert.equal(index, B.ACK, "the thread sleeps on the acknowledgement");
    const sequence = Atomics.load(i32, B.PIECE);
    const length = Atomics.load(i32, B.LENGTH);
    pieces.push({ sequence, length, total: Atomics.load(i32, B.TOTAL) });
    got.push(new Uint8Array(block, B.HEADER_BYTES, length).slice());
    Atomics.store(i32, B.ACK, sequence);
  };
  return { wait, pieces, got };
}

test("a result that fits is one piece, acknowledged; an empty one too", () => {
  for (const n of [1, 9, B.DATA_BYTES]) {
    const block = new SharedArrayBuffer(B.BYTES);
    const e = engineReading(block);
    const result = bytes(n);
    giveResult(block, result, e.wait);
    assert.deepEqual(e.pieces, [{ sequence: 1, length: n, total: n }]);
    assert.deepEqual(e.got[0], result);
  }
  const block = new SharedArrayBuffer(B.BYTES);
  const e = engineReading(block);
  giveResult(block, new Uint8Array(0), e.wait);
  assert.deepEqual(e.pieces, [{ sequence: 1, length: 0, total: 0 }]);
});

test("a result larger than the data area goes in pieces, each acknowledged before the next", () => {
  const block = new SharedArrayBuffer(B.BYTES);
  const e = engineReading(block);
  const result = bytes(B.DATA_BYTES * 2 + 1234, 3);
  giveResult(block, result, e.wait);
  assert.deepEqual(
    e.pieces.map((p) => [p.sequence, p.length, p.total]),
    [
      [1, B.DATA_BYTES, result.length],
      [2, B.DATA_BYTES, result.length],
      [3, 1234, result.length],
    ],
  );
  const whole = new Uint8Array(result.length);
  let at = 0;
  for (const part of e.got) {
    whole.set(part, at);
    at += part.length;
  }
  assert.deepEqual(whole, result);
});

/** The thread's part, played from inside the engine's sleep: writes the next piece. */
function threadWriting(block: SharedArrayBuffer, result: Uint8Array, after?: () => void) {
  const i32 = blockCells(block);
  let at = 0;
  let sequence = 0;
  const waits: (number | undefined)[] = [];
  const wait = (_i32: Int32Array, index: number, value: number, timeoutMs?: number): void => {
    assert.equal(index, B.PIECE, "the engine sleeps on the piece cell");
    assert.equal(value, sequence, "and only while no new piece has come");
    waits.push(timeoutMs);
    if (after !== undefined) return after();
    // the engine asked for the result before it first slept
    assert.equal(Atomics.load(i32, B.COLLECT), THREAD_COLLECT.SEND);
    const n = Math.min(B.DATA_BYTES, result.length - at);
    new Uint8Array(block, B.HEADER_BYTES, n).set(result.subarray(at, at + n));
    at += n;
    Atomics.store(i32, B.TOTAL, result.length);
    Atomics.store(i32, B.LENGTH, n);
    Atomics.store(i32, B.PIECE, ++sequence);
    // the engine acknowledges before the thread sends the next: it has by the time this runs again
    if (sequence > 1) assert.equal(Atomics.load(i32, B.ACK), sequence - 1);
  };
  return { wait, waits };
}

test("the engine asks for the result, reads each piece, acknowledges it, and has the whole", () => {
  const block = new SharedArrayBuffer(B.BYTES);
  const result = bytes(B.DATA_BYTES + 5000, 9);
  const t = threadWriting(block, result);
  const taken = takeResult(block, t.wait);
  assert.equal(taken.kind, "result");
  assert.deepEqual((taken as { bytes: Uint8Array }).bytes, result);
  assert.equal(Atomics.load(blockCells(block), B.ACK), 2);
  assert.ok(
    t.waits.every((w) => w !== undefined && w > 0),
    "each sleep has a timeout",
  );
});

test("a thread whose worker ended gives the engine the page's reason instead", () => {
  const block = new SharedArrayBuffer(B.BYTES);
  const wake = new SharedArrayBuffer(4);
  const t = threadWriting(block, new Uint8Array(0), () =>
    endThread(block, wake, new TextEncoder().encode("the thread's worker failed: out of memory")),
  );
  const taken = takeResult(block, t.wait);
  assert.equal(taken.kind, "ended");
  assert.equal(
    new TextDecoder().decode((taken as { reason: Uint8Array }).reason),
    "the thread's worker failed: out of memory",
  );
});

test("the first reason stands, a long one is cut to the data area, and a finished state is overwritten", () => {
  const block = new SharedArrayBuffer(B.BYTES);
  const wake = new SharedArrayBuffer(4);
  setThreadState(block, wake, THREAD_STATE.FINISHED);
  endThread(block, wake, new TextEncoder().encode("first"));
  endThread(block, wake, new TextEncoder().encode("second"));
  assert.equal(Atomics.load(blockCells(block), B.STATE), THREAD_STATE.ENDED);
  assert.equal(new TextDecoder().decode(readEndedReason(block)), "first");
  const long = new SharedArrayBuffer(B.BYTES);
  endThread(long, wake, new Uint8Array(B.DATA_BYTES + 100).fill(65));
  assert.equal(readEndedReason(long).length, B.DATA_BYTES);
});

test("a stop asked before the first piece ends the wait, and the collection can be asked for again", () => {
  const block = new SharedArrayBuffer(B.BYTES);
  let asked = 0;
  const idle = takeResult(
    block,
    () => {},
    () => ++asked > 2,
  );
  assert.equal(idle.kind, "stopped");
  assert.equal(Atomics.load(blockCells(block), B.COLLECT), THREAD_COLLECT.SEND);
  // nothing was taken, so the second ask is clean
  const result = bytes(100);
  const taken = takeResult(block, threadWriting(block, result).wait);
  assert.deepEqual((taken as { bytes: Uint8Array }).bytes, result);
});

test("value lists: nil in the middle, trailing nil, tables, bytes; anything that is not a list is refused", () => {
  const list = [
    null,
    1.5,
    new Uint8Array([0, 255]),
    true,
    { kind: "table" as const, array: [1, null], keyed: [[new Uint8Array([107]), false] as const] },
    null,
  ];
  const back = decodeValueList(encodeValueList(list));
  assert.deepEqual(back, list);
  assert.equal(back.length, 6, "a trailing nil keeps the count");
  assert.deepEqual(decodeValueList(encodeValueList([])), []);
  assert.throws(() => decodeValueList(new Uint8Array([4, 1, 0, 0, 0, 65])), /not a list/);
  // a table with a keyed part is a value, not a list
  assert.throws(() => decodeValueList(encodeValueList([]).map((x, i) => (i === 5 ? 1 : x))), /./);
});

// ------------------------------------------------------------ messages

function startMessage(overrides: Partial<ThreadStartMessage> = {}): ThreadStartMessage {
  return {
    version: V,
    kind: "threadStart",
    id: 3,
    owner: "world",
    code: new Uint8Array([114]),
    args: encodeValueList([]),
    block: new SharedArrayBuffer(B.BYTES),
    wake: new SharedArrayBuffer(4),
    stop: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
    answer: new SharedArrayBuffer(ANSWER_WINDOW.BYTES),
    files: new SharedArrayBuffer(FILE_WINDOW.BYTES),
    joinable: true,
    ...overrides,
  };
}

test("the messages are checked: fields, kinds, and the sizes of the three buffers", () => {
  const m = startMessage();
  assert.deepEqual(checkMessage("engine", m), []);
  assert.deepEqual(checkMessage("engine", { version: V, kind: "threadEnd", id: 3 }), []);
  assert.deepEqual(s.check(threadEndSchema, { version: V, kind: "threadEnd", id: 3 }), []);
  assert.deepEqual(s.check(threadRunSchema, runMessageFor(m)), []);
  assert.equal(runMessageFor(m).kind, "threadRun");
  assert.deepEqual(s.check(threadDoneSchema, { version: V, kind: "threadDone", id: 1 }), []);
  assert.deepEqual(
    s.check(threadDoneSchema, { version: V, kind: "threadDone", id: 1, failure: "no VM" }),
    [],
  );
  assert.match(
    s.check(threadDoneSchema, { version: V, kind: "threadDone", id: 1, failure: 4 }).join(),
    /expected a string/,
  );
  assert.match(
    checkMessage("engine", startMessage({ block: new SharedArrayBuffer(100) })).join(),
    /\$\.block: needs at least 65600 bytes, has 100/,
  );
  assert.match(
    checkMessage("engine", startMessage({ stop: new SharedArrayBuffer(4) })).join(),
    /\$\.stop: needs at least 12 bytes/,
  );
  assert.match(
    checkMessage("engine", { ...m, block: new ArrayBuffer(B.BYTES) }).join(),
    /expected a SharedArrayBuffer/,
  );
  assert.match(checkMessage("engine", { ...m, extra: 1 }).join(), /not a field/);
  assert.match(
    s.check(threadStartSchema, { ...m, joinable: "yes" }).join(),
    /joinable: expected a boolean/,
  );
});
