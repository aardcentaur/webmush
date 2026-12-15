// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The synthetic session recording (testdata/synthetic-session.jsonl, every
// byte invented by tools/record/synthetic.mjs) replayed through the decoder:
// the same output in any chunking, every byte accounted for, and the
// decoder's answers compared with what a MUSHclient-like client answered.
// Then negotiation at any time: options that arrive after the first line,
// in the middle of compressed output, after compression restarts.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { chunksFrom, parseRecording, type SessionRecording } from "./session-recording.ts";
import {
  accountForBytes,
  checkChunkings,
  chunkSizes,
  compareAnswers,
  join,
  rechunk,
  replay,
} from "./replay.ts";
import { latin1, zlib } from "./support.test.ts";

const FIXTURE = new URL("./testdata/synthetic-session.jsonl", import.meta.url);
const missing = !fs.existsSync(FIXTURE)
  ? "testdata/synthetic-session.jsonl is missing (node tools/record/synthetic.mjs writes it)"
  : false;

function load(): SessionRecording {
  return parseRecording(fs.readFileSync(FIXTURE, "utf8"));
}
const mudOf = (rec: SessionRecording) => chunksFrom(rec, "mud").map((c) => c.bytes);
const NAWS_ON = { settings: { naws: true, wrapColumn: 80, windowRows: 24 } };

test("the synthetic recording decodes the same in every chunking, 1 byte to all of it", {
  skip: missing,
}, () => {
  const mud = mudOf(load());
  const total = join(mud).length;
  for (const setup of [{}, NAWS_ON, { settings: { utf8: true, tabs: "pass" as const } }]) {
    const r = checkChunkings(mud, chunkSizes(total, total), setup);
    assert.deepEqual(r.differences, []);
    assert.equal(r.reference.failed, false);
    assert.equal(r.reference.threw, null);
    assert.ok(r.reference.log.length > 50, "a session's worth of events");
  }
});

test("every byte of the synthetic recording is accounted for", { skip: missing }, () => {
  const acc = accountForBytes(mudOf(load()));
  assert.deepEqual(acc.problems, []);
  assert.equal(acc.openSequence, null);
  const c = acc.counts;
  assert.equal(
    c["wire bytes"]! - c["compressed"]! + c["inflated"]!,
    c["text"]! + c["line feeds"]! + c["CR, NUL, BEL"]! + c["escape sequences"]! + c["telnet"]!,
  );
  assert.ok(c["compressed"]! > 0 && c["inflated"]! > 0);
});

test("the decoder's answers against the recorded client's, option by option", {
  skip: missing,
}, () => {
  const rows = compareAnswers(load(), NAWS_ON);
  const verdicts = Object.fromEntries(rows.map((r) => [r.option, r.verdict]));
  assert.deepEqual(verdicts, {
    1: "same", // echo off and on around the password
    3: "same",
    // Four rounds, then DONT and DO start the names again. The recorded client is MUSHclient;
    // this client's first answer of each round is its own name (checked below).
    24: "differs",
    25: "same",
    // The client resized its window while the password was typed: the client's own doing.
    31: "recorded has more",
    42: "same",
    77: "same",
    85: "same",
    86: "same", // offered again after a restart: no second answer
    91: "same",
    // The client's plugins sent an option toggle and GMCP messages; the decoder only answers.
    102: "recorded has more",
    150: "same",
    201: "recorded has more",
  });
  const ttype = rows.find((r) => r.option === 24)!;
  assert.deepEqual(
    ttype.ours.map((a) => a.what),
    [
      "WILL",
      "SB 00 57 65 62 4d 55 53 48",
      "SB 00 41 4e 53 49",
      "SB 00 4d 54 54 53 20 32 36 35",
      "SB 00 4d 54 54 53 20 32 36 35",
      "WONT",
      "WILL",
      "SB 00 57 65 62 4d 55 53 48",
    ],
  );
  // Every answer but those two is the recorded client's.
  const recorded = ttype.recorded.map((a) => a.what);
  assert.deepEqual(
    ttype.ours.map((a, i) => (a.what === recorded[i] ? "same" : `${recorded[i]} -> ${a.what}`)),
    [
      "same",
      "SB 00 6d 75 73 68 63 6c 69 65 6e 74 -> SB 00 57 65 62 4d 55 53 48",
      "same",
      "same",
      "same",
      "same",
      "same",
      "SB 00 6d 75 73 68 63 6c 69 65 6e 74 -> SB 00 57 65 62 4d 55 53 48",
    ],
  );
  // Each answer is timed at the chunk that asked, never before the question.
  for (const row of rows) {
    for (let i = 0; i < Math.min(row.ours.length, row.recorded.length); i++) {
      assert.ok(row.ours[i]!.t <= row.recorded[i]!.t, `${row.option} answer ${i + 1}`);
    }
  }
});

test("without NAWS agreed the window size is refused, and the rows say so", {
  skip: missing,
}, () => {
  const naws = compareAnswers(load()).find((r) => r.option === 31)!;
  assert.equal(naws.verdict, "differs");
  assert.deepEqual(
    naws.ours.map((a) => a.what),
    ["WONT"],
  );
});

/** The log of a whole replay, and the index of the first entry matching. */
function logOf(setup = NAWS_ON): string[] {
  return [...replay(mudOf(load()), setup).log];
}
function after(log: string[], entry: string, from = 0): number {
  const i = log.indexOf(entry, from);
  assert.ok(i >= 0, `expected ${entry} after event ${from}`);
  return i;
}

test("options offered long after the first line, inside compressed output, are answered at once", {
  skip: missing,
}, () => {
  const log = logOf();
  const start = after(log, "compress start 2");
  assert.ok(
    log.slice(0, start).some((l) => l.startsWith("line newline")),
    "a line came first",
  );
  // Each question inside the compressed stream: the answer follows it directly.
  for (const [question, answer] of [
    ["recv WILL 1", "echo off"],
    ["echo off", "send ff fd 01"],
    ["recv WONT 1", "echo on"],
    ["echo on", "send ff fe 01"],
    ["recv WILL 102", "send ff fd 66"],
    ["recv DO 42", "send ff fb 2a"],
    ["recv WILL 91", "send ff fe 5b"],
    ["recv WILL 150", "request 150 WILL"],
    ["recv DO 77", "request 77 DO"],
    ["recv WILL 25", "send ff fe 19"],
    ["recv WILL 3", "send ff fd 03"],
  ] as const) {
    const q = after(log, question, start);
    assert.equal(log[q + 1], answer, question);
  }
  // Unknown options are asked about, then refused.
  const q150 = after(log, "request 150 WILL", start);
  assert.equal(log[q150 + 1], "send ff fe 96");
  const q77 = after(log, "request 77 DO", start);
  assert.equal(log[q77 + 1], "send ff fc 4d");
});

test("terminal-type rounds continue across the start of compression and restart on DONT and DO", {
  skip: missing,
}, () => {
  const log = logOf();
  const sends = log.filter((l) => l.startsWith("send ff fa 18"));
  const names = sends.map((l) =>
    String.fromCharCode(
      ...l
        .slice(5)
        .split(" ")
        .map((h) => parseInt(h, 16))
        .slice(4, -2),
    ),
  );
  assert.deepEqual(names, ["WebMUSH", "ANSI", "MTTS 265", "MTTS 265", "WebMUSH"]);
});

test("option state survives compression ending and starting again", { skip: missing }, () => {
  const log = logOf();
  const end = after(log, "compress end");
  const restart = after(log, "compress start 2", end);
  // MCCP 2 offered again in the plain data between: already agreed, so no answer.
  const offer = after(log, "recv WILL 86", end);
  assert.ok(offer < restart);
  assert.ok(!log.slice(offer + 1, restart).some((l) => l.startsWith("send ")));
  // GMCP after the restart is still delivered (the agreement was kept).
  assert.ok(log.slice(restart).some((l) => l.startsWith("sb 201 ")));
  // And the text after the restart is decoded.
  assert.ok(log.slice(restart).some((l) => l.includes("Compression resumed.")));
});

test("window size: sent with the agreement, before any line has ended", { skip: missing }, () => {
  const log = logOf();
  const will = after(log, "send ff fb 1f");
  assert.equal(log[will + 1], "send ff fa 1f 00 50 00 18 ff f0");
  const firstLine = log.findIndex((l) => l.startsWith("line "));
  assert.ok(will > firstLine, "the MUD's first line came before the request in this session");
});

test("answers to options sent before the first line are not held back", () => {
  // The MUD's very first bytes are negotiation, with no text at all yet.
  const r = replay([Uint8Array.of(255, 253, 24, 255, 251, 201, 255, 253, 31)], NAWS_ON);
  assert.deepEqual(r.log, [
    "recv DO 24",
    "send ff fb 18",
    "recv WILL 201",
    "request 201 WILL yes",
    "send ff fd c9",
    "request 201 SENT_DO",
    "recv DO 31",
    "send ff fb 1f",
    "send ff fa 1f 00 50 00 18 ff f0",
  ]);
});

test("a decoder per connection: a new connection answers every option again", () => {
  const offer = Uint8Array.of(255, 251, 86, 255, 251, 201, 255, 253, 24);
  const first = replay([offer]).log.filter((l) => l.startsWith("send "));
  const second = replay([offer]).log.filter((l) => l.startsWith("send "));
  assert.deepEqual(second, first);
  assert.equal(first.length, 3);
});

test("an option offered after a megabyte of compressed output is answered in its place", () => {
  const text = latin1("A long line of room description, again and again.\r\n".repeat(20000));
  const z = zlib.deflateSync(
    join([text, Uint8Array.of(255, 251, 102, 255, 253, 24), latin1("after\r\n")]),
  );
  const chunks = [Uint8Array.of(255, 251, 86, 255, 250, 86, 255, 240), ...rechunk(z, 1460)];
  const log = replay(chunks).log;
  const lines = log.filter((l) => l.startsWith("line "));
  assert.equal(lines.length, 20001);
  const will = log.indexOf("recv WILL 102");
  assert.equal(log[will + 1], "send ff fd 66");
  assert.equal(log[will + 2], "recv DO 24");
  assert.equal(log[will + 3], "send ff fb 18");
  // Every line before it came first; the line after it, after.
  assert.equal(log.slice(0, will).filter((l) => l.startsWith("line ")).length, 20000);
  assert.ok(lines[lines.length - 1]!.includes('"after"'));
  assert.equal(log[log.length - 1], "compress end");
});
