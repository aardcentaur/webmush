// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The answer value's bytes follow the table in ask.ts row by row, decode back
// to the same value, refuse what is not one value; and the worker's side of
// the window takes a piece once.

import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeAnswer, encodeAnswer, takePiece } from "./answer.ts";
import type { AnswerValue } from "./ask.ts";
import { ANSWER_STATUS, ANSWER_VALUE_TAG as T, ANSWER_WINDOW as W } from "./ask.ts";

const b = (text: string): Uint8Array => new Uint8Array([...text].map((c) => c.charCodeAt(0)));

test("each tag of the documented format, little-endian", () => {
  assert.deepEqual([T.NIL, T.FALSE, T.TRUE, T.NUMBER, T.BYTES, T.TABLE], [0, 1, 2, 3, 4, 5]);
  assert.deepEqual([...encodeAnswer(null)], [0]);
  assert.deepEqual([...encodeAnswer(false)], [1]);
  assert.deepEqual([...encodeAnswer(true)], [2]);
  // 1.0 as an IEEE double is 3FF0000000000000.
  assert.deepEqual([...encodeAnswer(1)], [3, 0, 0, 0, 0, 0, 0, 0xf0, 0x3f]);
  assert.deepEqual([...encodeAnswer(b("hi"))], [4, 2, 0, 0, 0, 0x68, 0x69]);
  // A table: n, the array values, m, then each key before its value.
  const table: AnswerValue = { kind: "table", array: [false, true], keyed: [[b("k"), null]] };
  assert.deepEqual(
    [...encodeAnswer(table)],
    [5, 2, 0, 0, 0, 1, 2, 1, 0, 0, 0, 4, 1, 0, 0, 0, 0x6b, 0],
  );
});

test("values round-trip, nested tables and 256-byte lengths included", () => {
  const long = new Uint8Array(300).map((_, i) => i & 0xff);
  const values: AnswerValue[] = [
    null,
    true,
    -0.5,
    Number.MAX_SAFE_INTEGER,
    b(""),
    long,
    { kind: "table", array: [], keyed: [] },
    {
      kind: "table",
      array: [b("a"), { kind: "table", array: [1], keyed: [[2, b("two")]] }],
      keyed: [
        [b("k"), 2.5],
        [7, false],
      ],
    },
  ];
  for (const v of values) assert.deepEqual(decodeAnswer(encodeAnswer(v)), v);
  assert.equal(encodeAnswer(long)[2], 1, "the length 300 is 2C 01 00 00");
});

test("bytes that are not exactly one value are refused", () => {
  assert.throws(() => decodeAnswer(new Uint8Array([9])), /unknown tag/);
  assert.throws(() => decodeAnswer(new Uint8Array([0, 0])), /left over/);
  assert.throws(() => decodeAnswer(new Uint8Array([])), /ran out/);
  assert.throws(() => decodeAnswer(new Uint8Array([3, 0, 0])), /ran out/);
  assert.throws(() => decodeAnswer(new Uint8Array([4, 5, 0, 0, 0, 0x61])), /ran out/);
});

test("a decoded value does not share the window's memory", () => {
  const encoded = encodeAnswer(b("abc"));
  const bigger = new Uint8Array(encoded.length + 4);
  bigger.set(encoded, 2);
  const got = decodeAnswer(bigger.subarray(2, 2 + encoded.length)) as Uint8Array;
  bigger.fill(0);
  assert.deepEqual([...got], [0x61, 0x62, 0x63]);
});

test("taking a piece copies it and marks the window empty; an empty window gives nothing", () => {
  const window = new SharedArrayBuffer(W.BYTES);
  const h = new Int32Array(window, 0, W.HEADER_BYTES / 4);
  assert.equal(takePiece(window), null);
  new Uint8Array(window, W.HEADER_BYTES, 3).set([7, 8, 9]);
  h[W.ASK] = 4;
  h[W.STATUS] = ANSWER_STATUS.answered;
  h[W.TOTAL] = 10;
  h[W.OFFSET] = 0;
  h[W.LENGTH] = 3;
  h[W.SIGNAL] = W.SIGNAL_READY;
  const piece = takePiece(window);
  assert.deepEqual(piece && { ...piece, bytes: [...piece.bytes] }, {
    ask: 4,
    status: "answered",
    total: 10,
    offset: 0,
    bytes: [7, 8, 9],
  });
  assert.equal(h[W.SIGNAL], W.SIGNAL_EMPTY);
  assert.equal(takePiece(window), null);
  h[W.STATUS] = 99;
  h[W.SIGNAL] = W.SIGNAL_READY;
  assert.throws(() => takePiece(window), /bad status/);
});
