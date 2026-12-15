// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chunksFrom, parseRecording } from "../../engine/net/session-recording.ts";
import { replay } from "../../engine/net/replay.ts";
import { analyse, formatReport, formatSummary } from "./report.mjs";
import { parseArgs, replayRecording } from "./replay.mjs";
import { SYNTHETIC_FILE, writeSynthetic } from "./synthetic.mjs";

const fixture = () => parseRecording(readFileSync(SYNTHETIC_FILE, "utf8"));

test("the report prints the negotiation, compression, GMCP names and totals", () => {
  const report = formatReport(analyse(fixture()));
  for (const line of [
    "MUD: fakemud.invalid:4000",
    "  From the MUD: 541 bytes in 12 chunks",
    "       0.020  MUD     WILL 86 MCCP2",
    "       0.045  client  DO 86 MCCP2",
    "       0.080  compression starts (MCCP version 2)",
    "       7.000  compressed stream ends; plain data follows",
    "       4.200  MUD     WILL 102 AARDWOLF",
    "       6.001  MUD     WILL 150 unknown",
    "       6.010  client  SB 42 CHARSET: 02 55 53 2d 41 53 43 49 49",
    "        2  first at      4.200 s  Char.Vitals",
    "        1  first at      4.211 s  Char.Login",
    "  MUD     IAC 249 GA: 3",
    "    typed bytes (recorded masked) 20",
  ]) {
    assert.ok(report.includes(line), `missing: ${line}\n${report}`);
  }
});

test("the report holds nothing typed, no MUD text and no GMCP payload", () => {
  const rec = fixture();
  const report = formatReport(analyse(rec)) + formatSummary(analyse(rec));
  // Words from the MUD's text, the GMCP payloads both ways, and what was typed.
  for (const word of [
    "Synth",
    "hunter",
    "Welcome",
    "Password",
    "test room",
    "gossip",
    "hello",
    '"hp"',
    "mana",
    'MUSHclient"',
    "5.07",
    "password",
    "hungry",
  ]) {
    assert.ok(!report.includes(word), `the report shows "${word}"`);
  }
  // The MUD's text really does hold the name (so the check above means something).
  const out = replay(chunksFrom(rec, "mud").map((c) => c.bytes));
  assert.ok(out.log.some((l) => l.includes("Synthname")));
});

test("the relay's summary: duration, bytes, compression, negotiation in order", () => {
  const s = formatSummary(analyse(fixture()));
  assert.match(s, /^Duration: 8\.001 s$/m);
  assert.match(s, /^Bytes: 541 from the MUD \(12 chunks\), 343 from the client \(14 chunks\)$/m);
  assert.match(s, /^Compression: started 2 time\(s\), first at 0\.080 s$/m);
  const neg = s.split("\n").filter((l) => /^\s+\d/.test(l));
  assert.equal(neg[0], "       0.020  MUD     WILL 86 MCCP2");
  assert.ok(neg.length > 30);
});

test("the synthetic fixture is what the generator writes (apart from zlib's exact bytes)", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "webmush-synthetic-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fresh = parseRecording(
    readFileSync(await writeSynthetic(path.join(dir, "s.jsonl")), "utf8"),
  );
  const old = fixture();
  assert.deepEqual(fresh.header, old.header);
  assert.deepEqual(fresh.events, old.events);
  const client = (r) => chunksFrom(r, "client").map((c) => [c.t, Array.from(c.bytes)]);
  assert.deepEqual(client(fresh), client(old));
  const decoded = (r) => replay(chunksFrom(r, "mud").map((c) => c.bytes)).log;
  assert.deepEqual(decoded(fresh), decoded(old));
  assert.deepEqual(
    chunksFrom(fresh, "mud").map((c) => c.t),
    chunksFrom(old, "mud").map((c) => c.t),
  );
});

test("make replay's checks on the synthetic recording pass, and print no session text", () => {
  const { setup, quick, files } = parseArgs(["--naws", "--agree", "201", "--quick", "x.jsonl"]);
  assert.deepEqual(files, ["x.jsonl"]);
  assert.equal(quick, true);
  const r = replayRecording(fixture(), setup, quick);
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /same output every time/);
  assert.match(r.text, /the decoder agrees with the independent reading/);
  // The recorded client is MUSHclient. This client names itself in the first terminal-type
  // answer of each round ("WebMUSH" where MUSHclient sent "mushclient"); every other answer is
  // the same. The recording restarts the rounds once, so two answers differ.
  const ttype = /^24 TTYPE: differs\n(?:.+\n)+/m.exec(r.text)?.[0] ?? "";
  const marked = ttype.split("\n").filter((l) => l.startsWith("*"));
  assert.equal(marked.length, 2, ttype);
  for (const l of marked) {
    assert.match(
      l,
      /^\*\s+\d+\s+SB 00 6d 75 73 68 63 6c 69 65 6e 74\s+\d+\s+SB 00 57 65 62 4d 55 53 48\s/,
    );
  }
  assert.match(r.text, /^31 NAWS: recorded has more$/m);
  assert.ok(!r.text.includes("Synth") && !r.text.includes("hunter"));
  assert.throws(() => parseArgs(["--nope"]), /unknown option/);
});
