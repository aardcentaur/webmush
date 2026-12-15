// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { chunksFrom, parseRecording } from "./session-recording.ts";

const HEADER = JSON.stringify({
  format: "webmush-session-recording",
  version: 1,
  started: "2026-01-01T00:00:00.000Z",
  mud: "mud.invalid:23",
  clientText: "masked",
  mask: 42,
});

test("a recording: header, chunks both ways, events", () => {
  const rec = parseRecording(
    [
      HEADER,
      '{"t":0,"event":"client connected"}',
      `{"t":5,"from":"mud","b64":"${btoa("hi\r\n\xff\xfb\x56")}"}`,
      `{"t":9,"from":"client","b64":"${btoa("\xff\xfd\x56***\r\n")}"}`,
      "",
    ].join("\n"),
  );
  assert.equal(rec.complete, true);
  assert.equal(rec.header.mud, "mud.invalid:23");
  assert.deepEqual(rec.events, [{ t: 0, event: "client connected" }]);
  assert.deepEqual(Array.from(chunksFrom(rec, "mud")[0]!.bytes), [104, 105, 13, 10, 255, 251, 86]);
  assert.equal(chunksFrom(rec, "client")[0]!.t, 9);
  assert.equal(rec.chunks.length, 2);
});

test("a recording cut short in the middle of its last line is read, and marked", () => {
  const rec = parseRecording(`${HEADER}\n{"t":1,"from":"mud","b64":"aGk="}\n{"t":2,"fro`);
  assert.equal(rec.complete, false);
  assert.equal(rec.chunks.length, 1);
  // Without the final line feed but whole: complete.
  assert.equal(parseRecording(`${HEADER}\n{"t":1,"event":"x"}`).complete, true);
});

test("anything else is refused, naming the line", () => {
  assert.throws(() => parseRecording(""), /line 1/);
  assert.throws(
    () => parseRecording('{"format":"other","version":1}\n'),
    /not a webmush-session-recording/,
  );
  assert.throws(() => parseRecording(HEADER.replace('"version":1', '"version":2')), /version 2/);
  assert.throws(() => parseRecording(`${HEADER}\n{"t":1}\n{"t":2,"event":"x"}\n`), /line 2/);
  assert.throws(
    () => parseRecording(`${HEADER}\nnot json\n{"t":2,"event":"x"}\n`),
    /line 2: not JSON/,
  );
});
