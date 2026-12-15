// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Unit tests of the host's pure parts: the encoding's exact bytes, result
// decoding, and the stop signal's run ids.

import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeResult, decodeValues, encodeCall, EncodingError } from "./encoding.ts";
import {
  DETAIL,
  DETAIL_AND_DISABLE,
  REQUEST,
  requestStopOn,
  RUNNING,
  STOP_SIGNAL_BYTES,
  StopSignal,
} from "./stop.ts";

test("encodeCall writes the bytes the module's value encoding specifies", () => {
  const got = encodeCall(new Uint8Array([0x66]), [
    null,
    false,
    true,
    1.5,
    new Uint8Array([0xff, 0x00]),
    { kind: "table", array: [7], keyed: [[new Uint8Array([0x6b]), null]] },
  ]);
  const f64 = (x: number) => {
    const v = new DataView(new ArrayBuffer(8));
    v.setFloat64(0, x, true);
    return [...new Uint8Array(v.buffer)];
  };
  assert.deepEqual(
    [...got],
    [
      ...[1, 0, 0, 0, 0x66], // name: u32 length, bytes
      ...[6, 0, 0, 0], // six arguments
      0, // nil
      1, // false
      2, // true
      3,
      ...f64(1.5), // number
      4,
      ...[2, 0, 0, 0],
      0xff,
      0x00, // string
      5,
      ...[1, 0, 0, 0],
      3,
      ...f64(7), // table: array part
      ...[1, 0, 0, 0],
      4,
      ...[1, 0, 0, 0],
      0x6b,
      0, // keyed part: "k" = nil
    ],
  );
  // the value list after the name decodes back
  const list = decodeValues(got.subarray(5));
  assert.equal(list.length, 6);
});

test("decodeResult reads each outcome and refuses malformed buffers", () => {
  assert.deepEqual(decodeResult(new Uint8Array([0, 0, 0, 0, 0])), { kind: "ok", values: [] });
  const err = decodeResult(new Uint8Array([2, 4, 1, 0, 0, 0, 0x78, 0]));
  assert.deepEqual(err, { kind: "error", message: new Uint8Array([0x78]), traceback: null });
  for (const [code, kind] of [
    [4, "memory"],
    [5, "handler"],
    [6, "stopped"],
    [7, "missing"],
  ]) {
    assert.deepEqual(decodeResult(new Uint8Array([code as number])), { kind });
  }
  assert.throws(() => decodeResult(new Uint8Array([9])), EncodingError);
  assert.throws(() => decodeResult(new Uint8Array([0, 5, 0, 0, 0])), EncodingError);
  assert.throws(() => decodeResult(new Uint8Array([6, 0])), EncodingError);
});

test("the stop signal stops only the run that was current when asked", () => {
  const buf = new SharedArrayBuffer(STOP_SIGNAL_BYTES);
  const s = new StopSignal(buf);
  assert.equal(s.poll(), 0, "nothing runs");
  s.begin();
  assert.equal(s.poll(), 0);
  requestStopOn(s.i32);
  assert.equal(s.poll(), 1);
  s.end();
  s.begin();
  assert.equal(s.poll(), 0, "a request for an ended run does not stop the next");
  s.end();
  requestStopOn(s.i32);
  s.begin();
  assert.equal(s.poll(), 0, "a request while nothing runs does not stop the next");
  s.end();
  // a buffer handed on from a dead host: its stale request is not reused
  const i32 = new Int32Array(buf);
  Atomics.store(i32, REQUEST, 5);
  Atomics.store(i32, RUNNING, 0);
  const again = new StopSignal(buf);
  for (let i = 0; i < 10; i++) {
    again.begin();
    assert.equal(again.poll(), 0);
    again.end();
  }
  assert.throws(() => new StopSignal(new ArrayBuffer(8)), RangeError);
});

test("the stop signal's detail: read when the stop is seen, kept until the next run", () => {
  const s = new StopSignal(new SharedArrayBuffer(STOP_SIGNAL_BYTES));
  assert.equal(STOP_SIGNAL_BYTES, 12);
  s.begin();
  assert.equal(s.requested(), null, "nothing asked");
  requestStopOn(s.i32, true);
  assert.equal(s.poll(), 1);
  // a later request for the same run does not change what was seen
  requestStopOn(s.i32, false);
  assert.equal(s.requested(), "stop-and-disable");
  s.end();
  assert.equal(s.requested(), "stop-and-disable", "still known after the run ended");
  s.begin();
  assert.equal(s.requested(), null, "a new run starts with none");
  // asked, but ended before any poll saw it: read at the end
  requestStopOn(s.i32, false);
  s.end();
  assert.equal(s.requested(), "stop");
  s.begin();
  requestStopOn(s.i32, true);
  assert.equal(s.requested(), "stop-and-disable", "read live while the run is in progress");
  s.end();
  // the detail is written before the request
  s.begin();
  const i32 = s.i32;
  Atomics.store(i32, DETAIL, DETAIL_AND_DISABLE);
  assert.equal(s.requested(), null, "a detail without a request is nothing");
  s.end();
});
