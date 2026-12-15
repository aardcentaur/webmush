// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The independent reading of a MUD stream (telnet-frames.ts) against the
// decoder, on streams built at random from every kind of byte sequence the
// decoder handles, including sequences cut short by others and compressed
// streams that end and start again. They must agree byte for byte, and the
// decoder must give the same output in any chunking.

import assert from "node:assert/strict";
import { test } from "node:test";
import { accountForBytes, checkChunkings, rechunk } from "./replay.ts";
import { frameClient, frameMud, gmcpName } from "./telnet-frames.ts";
import { concat, latin1, zlib } from "./support.test.ts";

/** A small seeded generator, so a failure can be reproduced from its seed. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const IAC = 255,
  SB = 250,
  SE = 240;

/** One random piece of plain (uncompressed) MUD stream. */
function token(r: () => number): Uint8Array {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const n = (max: number) => Math.floor(r() * max);
  switch (n(22)) {
    case 0:
    case 1:
    case 2:
      return latin1(pick(["hello ", "a room", "> ", "x", "\t", "caf\xe9 ", "\x80\x9f"]));
    case 3:
      return latin1(pick(["\r\n", "\n", "\r", "\0", "\x07"]));
    case 4:
      return latin1(pick(["\x1b[0m", "\x1b[1;32m", "\x1b[38;5;196m", "\x1b[48;5;21m"]));
    case 5:
      return latin1(
        pick(["\x1b[38;2;10;20;30m", "\x1b[48:2:1:2:3m", "\x1b[38;7;1m", "\x1b[38;5;999m"]),
      );
    case 6:
      return latin1(pick(["\x1b[", "\x1b", "\x1b[12", "\x1bx", "\x1b[2J", "\x1b[38;"]));
    case 7:
      return Uint8Array.of(
        IAC,
        pick([251, 252, 253, 254]),
        pick([1, 3, 24, 25, 31, 42, 91, 102, 150, 201]),
      );
    case 8:
      return Uint8Array.of(IAC, pick([249, 239, 241, 242, 240, 100]));
    case 9:
      return Uint8Array.of(IAC, IAC);
    case 10: {
      const opt = pick([24, 42, 102, 150, 201, 31, 69]);
      const data = Array.from({ length: n(6) }, () => pick([1, 0, 65, 59, IAC, 13, 10, 27]));
      const body: number[] = [];
      for (const d of data) body.push(d, ...(d === IAC ? [IAC] : []));
      return Uint8Array.of(IAC, SB, opt, ...body, IAC, pick([SE, SE, SE, 65]));
    }
    case 11:
      // A sequence cut short by a line ending or another sequence.
      return Uint8Array.of(IAC, pick([251, 253]), pick([10, 13, 27, 0]));
    case 12:
      return Uint8Array.of(IAC, pick([10, 13, 27]));
    case 13:
      // Subnegotiations hold line endings and escapes without ending.
      return Uint8Array.of(IAC, SB, 201, 10, 13, 27, 65, IAC, SE);
    case 14:
      return Uint8Array.of(IAC, SB, 85, pick([251, 10, 65]));
    default:
      return latin1(pick(["The quick brown fox. ", "Exits: north south.\r\n", "HP: 100 "]));
  }
}

/** A random stream with compressed parts (MCCP 2, each a whole zlib stream, or cut off at the end). */
function stream(seed: number): Uint8Array[] {
  const r = rng(seed);
  const parts: Uint8Array[] = [];
  let plain: Uint8Array[] = [];
  const pieces = 20 + Math.floor(r() * 60);
  for (let i = 0; i < pieces; i++) {
    if (zlib && r() < 0.08) {
      parts.push(concat(plain), Uint8Array.of(IAC, 251, 86, IAC, SB, 86, IAC, SE));
      plain = [];
      const inside: Uint8Array[] = [];
      const k = 3 + Math.floor(r() * 15);
      for (let j = 0; j < k; j++) inside.push(token(r));
      const z = zlib.deflateSync(concat(inside));
      // Most compressed streams end; the last may be cut off, as at a disconnect.
      parts.push(i === pieces - 1 && r() < 0.5 ? z.subarray(0, z.length - 6) : z);
    } else plain.push(token(r));
  }
  parts.push(concat(plain));
  return parts;
}

test("the decoder and the independent reading agree on random streams", () => {
  for (let seed = 1; seed <= 300; seed++) {
    const chunks = stream(seed);
    const acc = accountForBytes(chunks);
    assert.deepEqual(acc.problems, [], `seed ${seed}`);
  }
});

test("random streams decode the same in random and fixed chunkings", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const all = concat(stream(seed));
    const r = rng(seed * 7919);
    const sizes = [1, 2, 3, 5, 7, 64, 1 + Math.floor(r() * 40)];
    const result = checkChunkings(rechunk(all, 13), sizes, { settings: { tabs: "pass" } });
    assert.deepEqual(result.differences, [], `seed ${seed}`);
    assert.equal(result.reference.threw, null);
  }
});

test("frameMud: categories, a doubled IAC, a subnegotiation, compression in the middle", () => {
  const z = zlib.deflateSync(latin1("in\r\n"));
  const f = frameMud([
    latin1("ab\xff\xff\x1b[1mc\r\n"),
    Uint8Array.of(IAC, 251, 86, IAC, SB, 86, IAC, SE, ...z.subarray(0, 3)),
    concat([z.subarray(3), latin1("out")]),
  ]);
  assert.equal(String.fromCharCode(...f.text), "ab\xffc\nin\nout");
  assert.deepEqual(
    f.frames.map((x) => `${x.kind}@${x.chunk}`),
    ["negotiation@1", "compression-start@1", "compression-end@2"],
  );
  assert.equal(f.counts.compressedBytes, z.length);
  assert.equal(f.counts.inflatedBytes, 4);
  assert.equal(f.counts.textBytes, 4 + 2 + 3);
  assert.equal(f.counts.lineFeeds, 2);
  assert.equal(f.counts.ignoredBytes, 2);
  assert.equal(f.counts.escapeBytes, 4);
  assert.equal(f.counts.telnetBytes, 1 + 3 + 5);
  assert.equal(f.openSequence, null);
  assert.equal(f.compressing, false);
});

test("frameClient: telnet sequences and how many bytes were text", () => {
  const f = frameClient([
    Uint8Array.of(42, 42, IAC, 253, 24, IAC, SB, 24, 0, 65),
    Uint8Array.of(IAC, IAC, 66, IAC, SE, 13, 10, IAC, IAC, IAC, 241),
  ]);
  assert.deepEqual(
    f.frames.map((x) =>
      x.kind === "subnegotiation"
        ? `sb ${x.option} ${Array.from(x.data)}@${x.chunk}`
        : x.kind === "negotiation"
          ? `${x.verb} ${x.option}@${x.chunk}`
          : `cmd ${x.command}@${x.chunk}`,
    ),
    ["DO 24@0", "sb 24 0,65,255,66@1", "cmd 241@1"],
  );
  assert.equal(f.textBytes, 2 + 2 + 1);
});

test("gmcpName: the name only, never the payload", () => {
  assert.equal(gmcpName(latin1('Char.Vitals {"hp":1}')), "Char.Vitals");
  assert.equal(gmcpName(latin1("Core.Ping")), "Core.Ping");
  assert.equal(gmcpName(latin1("comm.channel{}")), "comm.channel");
  assert.equal(gmcpName(latin1(" leading")), "");
});
