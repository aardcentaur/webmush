// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Whole scripted MUD sessions through the decoder: MCCP starting with
// compressed data in the same chunk as its start marker, telnet commands and
// GMCP split across one-byte chunks and across separately flushed pieces of
// the compressed stream, a compressed stream ending mid-chunk with plain
// telnet after it and compression starting again, and a 4 MB compressed
// burst. Each session is fed whole, in the pieces it was written in, one byte
// at a time, and (except the burst) split in two at every byte position; all
// must give the same events, and the text, subnegotiations and replies the
// script expects. Node's zlib compresses; the decoder's own inflater
// decompresses.

import assert from "node:assert/strict";
import { test } from "node:test";
import { recordDecoder, type Recording } from "./decoder-recorder.ts";
import { latin1, Script, zlib } from "./support.test.ts";

const IAC = 255,
  GA = 249,
  EOR = 239,
  NOP = 241,
  SE = 240;
const MCCP1 = 85,
  MCCP2 = 86,
  GMCP = 201,
  AARD = 102,
  TTYPE = 24,
  ECHO = 1,
  SGA = 3;

const agree = (option: number) => option === GMCP;

function run(chunks: readonly Uint8Array[]): Recording {
  const r = recordDecoder({}, agree);
  for (const c of chunks) r.decoder.feed(c);
  return r;
}

function check(r: Recording, s: Script, how: string): void {
  assert.deepEqual(Array.from(r.text()), s.visible, `${how}: text`);
  assert.deepEqual(
    r.subnegotiations.map((x) => `${x.option} ${String.fromCharCode(...x.data)}`),
    s.subnegotiations,
    `${how}: subnegotiations`,
  );
  assert.deepEqual(Array.from(r.sentBytes()), s.replies, `${how}: replies`);
  assert.equal(r.decoder.failed, false, `${how}: no error`);
}

/** Feeds the script every way and checks each against the whole-input run. */
function everyWay(s: Script, splitEverywhere = true): Recording {
  const all = s.bytes();
  const whole = run([all]);
  check(whole, s, "whole");
  const ways: [string, Uint8Array[]][] = [
    ["as written", s.pieces],
    ["one byte at a time", Array.from(all, (_, i) => all.subarray(i, i + 1))],
  ];
  for (const [how, chunks] of ways) {
    const r = run(chunks);
    assert.deepEqual(r.log, whole.log, how);
    check(r, s, how);
  }
  if (splitEverywhere) {
    for (let cut = 1; cut < all.length; cut++) {
      const r = run([all.subarray(0, cut), all.subarray(cut)]);
      assert.deepEqual(r.log, whole.log, `split at ${cut}`);
    }
  }
  return whole;
}

const count = (log: string[], entry: string) => log.filter((l) => l === entry).length;

/** The standard opening: a line, then MCCP 2 and GMCP offered. */
async function opening(s: Script, name: string): Promise<void> {
  await s.write(s.text(`FakeMUD scenario ${name}\r\n`), s.will(MCCP2), s.will(GMCP));
}

test("compressed data in the same chunk as the start marker; ANSI, GA, EOR", async () => {
  const s = new Script(zlib);
  await opening(s, "basic");
  await s.startMccp();
  await s.write(s.text("\x1b[1;32mYou are standing in a field.\x1b[0m\r\n"));
  await s.write(s.gmcp('Room.Info {"num":1234,"name":"A field","exits":{"n":1235,"s":1233}}'));
  await s.write(
    s.text("\x1b[33mA goblin is here.\x1b[0m\r\n"),
    s.text("<100hp 50mn> "),
    s.command(GA),
  );
  await s.write(s.gmcp('Char.Vitals {"hp":100,"mana":50,"moves":200}'));
  await s.write(
    s.text("\x1b[31mThe goblin hits you.\x1b[0m\r\n"),
    s.text("<93hp 50mn> "),
    s.command(EOR),
  );
  await s.write(s.gmcp('Comm.Channel {"chan":"gossip","msg":"hello \\u00e9 é","player":"Bob"}'));
  await s.write(s.textUtf8("Unicode: café ☃\r\n"));
  const r = everyWay(s);
  assert.deepEqual(
    r.log.filter((l) => l.startsWith("compress") || l.startsWith("goahead")),
    ["compress start 2", "goahead GA", "goahead EOR"],
  );
  assert.equal(r.decoder.compressing, true);
  assert.ok(
    r.log.includes(
      `line newline "You are standing in a field." [28:00ff00/000000/001 0:c0c0c0/000000/000]`,
    ),
  );
});

test("commands, GMCP and IAC IAC split across 1-byte chunks and across inflate outputs", async () => {
  const s = new Script(zlib);
  await s.write(s.text("splits\r\n"), s.will(MCCP2), s.will(GMCP));
  await s.write(s.text("caf\xff-split\r\n"));
  await s.startMccp();
  await s.write(s.text("first compressed line\r\n"));
  await s.write(s.gmcp('Char.Base {"name":"Tester","class":"Mage"}'));
  // One GMCP message cut into separately flushed pieces of the compressed stream.
  const g = s.gmcp('Room.Info {"num":42,"name":"Split \\"room\\"","zone":"test"}');
  for (const [a, z] of [
    [0, 1],
    [1, 2],
    [2, 17],
    [17, g.length - 1],
    [g.length - 1, g.length],
  ]) {
    await s.write(g.subarray(a, z));
  }
  const t = s.text("pay \xff\xff twice and \xff once\r\n");
  const ff = t.indexOf(0xff);
  await s.write(t.subarray(0, ff + 1)); // ends on the first half of an IAC IAC pair
  await s.write(t.subarray(ff + 1));
  const p = Uint8Array.from([...s.text("<prompt> "), IAC, GA]);
  await s.write(p.subarray(0, p.length - 1));
  await s.write(p.subarray(p.length - 1));
  const sn = s.subneg(AARD, [1, 0xff, 2]);
  await s.write(sn.subarray(0, 5)); // IAC SB 102 01 IAC
  await s.write(sn.subarray(5)); // IAC 02 IAC SE
  await s.write(s.gmcp(Uint8Array.from([...latin1('Test.Raw {"s":"a'), 0xff, ...latin1('b"}')])));
  const blue = s.text("\x1b[1;34mblue\x1b[0m\r\n"); // an escape sequence cut between two pieces
  await s.write(blue.subarray(0, 5));
  await s.write(blue.subarray(5));
  for (let i = 0; i < 20; i++) {
    await s.write(
      s.text(`line ${i} \x1b[3${i % 8}mcolour\x1b[0m\r\n`),
      s.gmcp(`Test.N {"i":${i}}`),
    );
  }
  const r = everyWay(s);
  assert.equal(count(r.log, "goahead GA"), 1);
  // The prompt was not ended by its GA, so the next text joins its line.
  assert.ok(
    r.log.includes(
      `line newline "<prompt> blue" [9:c0c0c0/000000/000 4:ff0000/000000/001 0:c0c0c0/000000/000]`,
    ),
  );
});

test("a compressed stream ends mid-chunk, plain telnet follows, compression starts again", async () => {
  const s = new Script(zlib);
  await opening(s, "stream-end");
  await s.startMccp();
  await s.write(s.text("compressed part 1\r\n"), s.gmcp('Room.Info {"num":1}'));
  await s.write(s.text("more compressed\r\n"));
  await s.endMccp();
  await s.write(
    s.text("plain after end\r\n"),
    s.command(GA),
    s.gmcp('Char.Vitals {"hp":1}'),
    s.text("plain \xff\xff tail\r\n"),
  );
  await s.write(s.text("plain segment\r\n"));
  await s.startMccp();
  await s.write(s.text("compressed part 2\r\n"), s.gmcp('Room.Info {"num":2}'));
  await s.write(s.text("last of stream 2\r\n"));
  await s.endMccp();
  await s.write(s.text("plain between\r\n"), s.command(EOR));
  await s.startMccp();
  await s.write(s.text("compressed part 3\r\n"), s.gmcp('Room.Info {"num":3}'));
  // An IAC at the very end of a compressed stream, its command byte in the plain data after it.
  await s.write(s.text("prompt3> "), Uint8Array.from([IAC]));
  await s.endMccp();
  await s.write(Uint8Array.from([GA]), s.text("plain after split GA\r\n"));
  await s.startMccp();
  await s.write(s.text("compressed part 4\r\n"));
  await s.endMccp();
  await s.write(s.text("final plain\r\n"));
  const r = everyWay(s);
  assert.deepEqual(
    r.log.filter((l) => /^(compress|goahead)/.test(l)),
    [
      "compress start 2",
      "compress end",
      "goahead GA",
      "compress start 2",
      "compress end",
      "goahead EOR",
      "compress start 2",
      "compress end",
      "goahead GA",
      "compress start 2",
      "compress end",
    ],
  );
  assert.equal(r.decoder.compressing, false);
  const st = r.decoder.stats;
  assert.equal(st.mccpVersion, 2);
  assert.ok(st.compressedBytes > 0 && st.inflatedBytes > st.compressedBytes / 2);
});

test("MCCP version 1 keeps the first decompressed byte", () => {
  // Version 1 starts with IAC SB 85 WILL SE. The first decompressed byte is
  // ordinary text, even when it has the value of SE.
  const z = zlib;
  const start = Uint8Array.from([IAC, 251, MCCP1, IAC, 250, MCCP1, 251, SE]);
  for (const [text, shown] of [
    [latin1("Xhello\n"), "Xhello"],
    [latin1("\nhello\n"), ""],
    [Uint8Array.from([0xf0, ...latin1("hello\n")]), "\u00f0hello"],
  ] as const) {
    const all = Uint8Array.from([...start, ...z.deflateSync(text), ...latin1("plain\n")]);
    const r = run([all]);
    assert.deepEqual(r.log.slice(0, 4), [
      "recv WILL 85",
      "send ff fd 55",
      "compress start 1",
      `line newline ${JSON.stringify(shown)} [${shown.length}:c0c0c0/000000/000]`,
    ]);
    assert.equal(r.decoder.stats.mccpVersion, 1);
    for (let cut = 1; cut < all.length; cut++) {
      assert.deepEqual(
        run([all.subarray(0, cut), all.subarray(cut)]).log,
        r.log,
        `split at ${cut}`,
      );
    }
  }
});

test("negotiation replies, de-duplicated, and terminal type", async () => {
  const s = new Script(zlib);
  await s.write(
    s.text("client-send\r\n"),
    s.will(MCCP2),
    s.will(GMCP),
    s.will(MCCP2),
    s.will(MCCP1),
    s.will(25),
    s.do(TTYPE),
    s.do(31),
    s.will(AARD),
    s.dont(ECHO),
  );
  await s.write(s.subneg(TTYPE, [1]));
  await s.write(s.subneg(TTYPE, [1]), s.subneg(TTYPE, [1]), s.subneg(TTYPE, [1]));
  await s.startMccp();
  await s.write(s.text("Say something.\r\n"), s.do(TTYPE), s.subneg(TTYPE, [1]));
  await s.write(s.text("ok\r\n"));
  everyWay(s);
});

test("NOP, stray SE, unknown commands, a subnegotiation ended by IAC and a non-SE byte, NUL, lone CR", async () => {
  const s = new Script(zlib);
  await s.write(
    s.text("edge\r\n"),
    s.command(NOP),
    s.text("after nop\r\n"),
    s.command(SE),
    s.command(200),
    s.subneg(AARD, [5, 6], 0x41),
    s.text("after bad SB\r\n"),
    s.wont(ECHO),
    s.dont(SGA),
    s.text("nul:\x00 cr:\r lf\n"),
    s.text("ff:\xff\r\n"),
    s.text("prompt> "),
    s.command(GA),
  );
  const r = everyWay(s);
  assert.deepEqual(
    r.log.filter((l) => l.startsWith("echo") || l.startsWith("goahead")),
    ["echo on", "goahead GA"],
  );
  assert.deepEqual(
    r.opens.map((l) => String.fromCharCode(...l.text)),
    ["prompt> "],
  );
});

function prng(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x;
  };
}
const WORDS = (
  "the a goblin hits you misses dodges parries orc sword fire ice room north south " +
  "east west tavern guard gold coins dragon breathes slays heals"
).split(" ");

test("a 4 MB compressed burst", { timeout: 120000 }, async (t) => {
  const s = new Script(zlib);
  await opening(s, "burst");
  await s.startMccp();
  const rnd = prng(12345);
  let batch: Uint8Array[] = [];
  let size = 0;
  let lines = 0;
  while (s.visible.length < 4 * 1024 * 1024) {
    const words: string[] = [];
    for (let k = 6 + (rnd() % 10); k > 0; k--) words.push(WORDS[rnd() % WORDS.length]!);
    const tail = lines % 97 === 0 ? " \xff" : "";
    batch.push(s.text(`\x1b[${30 + (rnd() % 8)}m${lines}: ${words.join(" ")}\x1b[0m${tail}\r\n`));
    if (lines % 200 === 0) batch.push(s.gmcp(`Char.Vitals {"hp":${rnd() % 1000},"line":${lines}}`));
    lines++;
    size += batch.at(-1)!.length;
    if (size >= 8192) {
      await s.write(...batch);
      batch = [];
      size = 0;
    }
  }
  if (batch.length) await s.write(...batch);
  await s.endMccp();
  await s.write(s.text("burst done\r\n"));

  const all = s.bytes();
  const t0 = performance.now();
  const whole = run([all]);
  const ms = performance.now() - t0;
  check(whole, s, "whole");
  assert.equal(whole.lines.length, lines + 2);
  const asWritten = run(s.pieces);
  assert.deepEqual(asWritten.log, whole.log, "as written");
  const rnd2 = prng(99);
  const chunks: Uint8Array[] = [];
  for (let p = 0; p < all.length; ) {
    const n = 1 + (rnd2() % 3000);
    chunks.push(all.subarray(p, p + n));
    p += n;
  }
  const random = run(chunks);
  assert.deepEqual(random.log, whole.log, "random chunks");
  (t as unknown as { diagnostic(m: string): void }).diagnostic(
    `burst: ${all.length} bytes on the wire, ${s.visible.length} bytes of text, ${lines} lines; ` +
      `decoded whole (with the test's event recording) in ${ms.toFixed(0)} ms (information only)`,
  );
});

test("corrupt compressed data stops the decoder with an error event", () => {
  const comp = zlib.deflateSync(latin1("first line\nsecond line\n"));
  const bad = Uint8Array.from(comp);
  bad[bad.length - 1]! ^= 0x40; // a wrong check value
  const all = Uint8Array.from([
    255,
    251,
    MCCP2,
    255,
    250,
    MCCP2,
    255,
    SE,
    ...bad,
    ...latin1("plain\n"),
  ]);
  const r = run([all]);
  r.decoder.feed(latin1("ignored\n"));
  assert.deepEqual(r.log, [
    "recv WILL 86",
    "send ff fd 56",
    "compress start 2",
    `line newline "first line" [10:c0c0c0/000000/000]`,
    `line newline "second line" [11:c0c0c0/000000/000]`,
    "error compressed-data incorrect data check",
  ]);
  assert.equal(r.decoder.failed, true);
  for (let cut = 1; cut < all.length; cut++) {
    assert.deepEqual(run([all.subarray(0, cut), all.subarray(cut)]).log, r.log.slice(0, 6));
  }
});
