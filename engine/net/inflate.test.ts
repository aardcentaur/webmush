// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The inflater against Node's zlib as an oracle: random and structured
// inputs compressed every way zlib can (stored, fixed and dynamic blocks,
// every window size, flushes inside the stream), fed whole and in pieces of
// every size; the end of the stream found exactly at every bit alignment of
// its last block and at every split of the input; corrupt streams refused
// where zlib refuses them. Then its throughput on text-like data, reported
// as information.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Inflater, type InflateResult } from "./inflate.ts";
import { concat, Deflater, latin1, zlib } from "./support.test.ts";
import type { ZlibOptions } from "node:zlib";

interface Outcome {
  readonly status: InflateResult["status"];
  readonly next: number; // index in the whole input where the stream ended (for "end")
  readonly out: Uint8Array;
  readonly message?: string;
}

/** Inflates `input` fed in pieces of the given sizes (cycled); the whole input if none. */
function inflate(input: Uint8Array, sizes: readonly number[] = [input.length || 1]): Outcome {
  const out: Uint8Array[] = [];
  const inf = new Inflater((b) => out.push(b));
  let p = 0;
  let k = 0;
  let r: InflateResult = { status: "more", next: 0 };
  while (p < input.length) {
    const end = Math.min(input.length, p + sizes[k++ % sizes.length]!);
    r = inf.push(input, p, end);
    if (r.status !== "more") break;
    p = end;
  }
  const res = { status: r.status, next: r.next, out: concat(out) };
  return r.message === undefined ? res : { ...res, message: r.message };
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function prng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x;
  };
}

function randomBytes(n: number, seed: number): Uint8Array {
  const r = prng(seed);
  return Uint8Array.from({ length: n }, () => r() & 0xff);
}

const WORDS = (
  "the a goblin hits you misses dodges parries orc sword fire ice room north south " +
  "east west tavern guard gold coins dragon breathes slays heals"
).split(" ");

/** MUD-like text: coloured lines of words. */
function textLike(n: number, seed: number): Uint8Array {
  const r = prng(seed);
  let s = "";
  let line = 0;
  while (s.length < n) {
    const w: string[] = [];
    for (let k = 4 + (r() % 12); k > 0; k--) w.push(WORDS[r() % WORDS.length]!);
    s += `\x1b[${30 + (r() % 8)}m${line++}: ${w.join(" ")}\x1b[0m\r\n`;
  }
  return latin1(s.slice(0, n));
}

function inputs(): [string, Uint8Array][] {
  const rep = randomBytes(32768, 5);
  return [
    ["empty", new Uint8Array(0)],
    ["one byte", Uint8Array.of(65)],
    ["random 1000", randomBytes(1000, 1)],
    ["random 70000", randomBytes(70000, 2)],
    ["text 200000", textLike(200000, 3)],
    ["one byte repeated 100000 times", new Uint8Array(100000).fill(0x61)],
    ["32 KiB repeated at the longest distance", concat([rep, rep, rep.subarray(0, 1000)])],
    ["every byte value", Uint8Array.from({ length: 2560 }, (_, i) => i & 0xff)],
  ];
}

function deflateOptions(): [string, ZlibOptions][] {
  const c = zlib.constants;
  const out: [string, ZlibOptions][] = [
    ["stored (level 0)", { level: 0 }],
    ["level 1", { level: 1 }],
    ["level 6", { level: 6 }],
    ["level 9", { level: 9 }],
    ["fixed codes only", { strategy: c.Z_FIXED }],
    ["Huffman only", { strategy: c.Z_HUFFMAN_ONLY }],
    ["run-length", { strategy: c.Z_RLE }],
    ["filtered", { strategy: c.Z_FILTERED }],
    ["memLevel 1", { memLevel: 1 }],
  ];
  for (let w = 9; w <= 15; w++) out.push([`window ${w}`, { windowBits: w }]);
  return out;
}

const TRAILER = Uint8Array.of(0xff, 0xfb, 0x56, 0x0d, 0x0a); // plain telnet after the stream

test("every block type and window size, fed whole and in pieces, ends exactly", () => {
  const z = zlib;
  const types = new Set<number>();
  for (const [what, data] of inputs()) {
    for (const [how, opts] of deflateOptions()) {
      const comp = z.deflateSync(data, opts);
      types.add((comp[2]! >> 1) & 3);
      const input = concat([comp, TRAILER]);
      for (const sizes of [[input.length], [1], [7, 1, 300, 2], [4096]]) {
        const r = inflate(input, sizes);
        const label = `${what}, ${how}, pieces ${sizes.join(",")}`;
        assert.equal(r.status, "end", `${label}: ${r.message ?? ""}`);
        assert.equal(r.next, comp.length, `${label}: end position`);
        assert.ok(same(r.out, data), `${label}: output`);
      }
    }
  }
  assert.deepEqual(
    [...types].sort(),
    [0, 1, 2],
    "stored, fixed and dynamic first blocks were all seen",
  );
});

test("streams flushed piece by piece, as MCCP servers send them", async () => {
  const z = zlib;
  for (const flush of [z.constants.Z_SYNC_FLUSH, z.constants.Z_FULL_FLUSH]) {
    const d = new Deflater(z);
    const pieces: Uint8Array[] = [];
    const plain: Uint8Array[] = [];
    const r = prng(7);
    for (let i = 0; i < 300; i++) {
      const p = i % 3 === 0 ? textLike(1 + (r() % 2000), i) : randomBytes(r() % 50, i);
      plain.push(p);
      pieces.push(await d.write(p, flush));
    }
    pieces.push(await d.end());
    const comp = concat(pieces);
    const input = concat([comp, TRAILER]);
    // Fed exactly as flushed: every piece's output is complete when its push returns.
    const out: Uint8Array[] = [];
    const inf = new Inflater((b) => out.push(b));
    let at = 0;
    for (let i = 0; i < pieces.length; i++) {
      const res = inf.push(input, at, at + pieces[i]!.length);
      at += pieces[i]!.length;
      assert.equal(res.status, i === pieces.length - 1 ? "end" : "more");
      if (i < plain.length) {
        assert.ok(same(concat(out), concat(plain.slice(0, i + 1))));
      }
    }
    const whole = inflate(input);
    assert.equal(whole.status, "end");
    assert.equal(whole.next, comp.length);
  }
});

test("the end is found exactly at every bit alignment and every split", () => {
  const z = zlib;
  const seen = new Map<number, Uint8Array>(); // padding bits -> a stream ending that way
  for (let n = 0; seen.size < 8 && n < 400; n++) {
    for (const opts of [{ strategy: z.constants.Z_FIXED }, { level: 6 }]) {
      const comp = z.deflateSync(textLike(n, n), opts);
      const inf = new Inflater(() => {});
      assert.equal(inf.push(comp).status, "end");
      if (!seen.has(inf.paddingBits)) seen.set(inf.paddingBits, comp);
    }
  }
  assert.deepEqual([...seen.keys()].sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
  for (const [padding, comp] of seen) {
    const input = concat([comp, TRAILER]);
    const want = z.inflateSync(comp);
    for (let cut = 1; cut < input.length; cut++) {
      const out: Uint8Array[] = [];
      const inf = new Inflater((b) => out.push(b));
      const a = inf.push(input, 0, cut);
      let next: number;
      if (a.status === "end") {
        next = a.next;
      } else {
        assert.equal(a.status, "more");
        const b = inf.push(input, cut);
        assert.equal(b.status, "end", `padding ${padding}, cut ${cut}`);
        next = b.next;
      }
      assert.equal(next, comp.length, `padding ${padding}, cut ${cut}`);
      assert.ok(same(concat(out), want));
    }
  }
});

test("hand-made faults are refused", () => {
  const good = zlib.deflateSync(latin1("hello, hello, hello world"));
  const badCheck = Uint8Array.from(good);
  badCheck[badCheck.length - 1]! ^= 1;
  const cases: [string, number[] | Uint8Array, RegExp][] = [
    ["header check", [0x78, 0x9d], /header check/],
    ["compression method", [0x79, 0x18], /compression method/],
    ["window size", [0x88, 0x1c], /window size/],
    ["preset dictionary", [0x78, 0x20, 0, 0, 0, 1], /dictionary/],
    ["block type 3", [0x78, 0x9c, 0x07], /block type/],
    ["stored lengths", [0x78, 0x9c, 0x01, 0x05, 0x00, 0x00, 0x00], /stored block lengths/],
    ["distance too far back", [0x78, 0x9c, 0x03, 0x02, 0, 0, 0, 0], /too far back/],
    ["check value", badCheck, /data check/],
  ];
  for (const [what, bytes, message] of cases) {
    const input = Uint8Array.from(bytes);
    assert.throws(() => zlib.inflateSync(input), Error, `zlib refuses ${what}`);
    const r = inflate(input);
    assert.equal(r.status, "error", what);
    assert.match(r.message ?? "", message, what);
    // Further input changes nothing.
    const inf = new Inflater(() => {});
    inf.push(input);
    assert.equal(inf.push(Uint8Array.of(1, 2, 3)).status, "error");
  }
});

test("corrupt streams: refused exactly when zlib refuses them, otherwise the same output", () => {
  const z = zlib;
  const sync = { finishFlush: z.constants.Z_SYNC_FLUSH }; // tolerate truncation, as a stream in progress
  const r = prng(2024);
  const sources = [
    z.deflateSync(textLike(3000, 1)),
    z.deflateSync(textLike(3000, 2), { strategy: z.constants.Z_FIXED }),
    z.deflateSync(randomBytes(500, 3), { level: 0 }),
    z.deflateSync(textLike(20000, 4), { level: 9 }),
  ];
  let refused = 0;
  for (let trial = 0; trial < 4000; trial++) {
    const src = sources[trial % sources.length]!;
    let bad: Uint8Array = Uint8Array.from(src);
    const kind = r() % 4;
    const at = r() % bad.length;
    if (kind === 0) bad[at]! ^= 1 << (r() % 8);
    else if (kind === 1) bad[at] = r() & 0xff;
    else if (kind === 2) {
      bad = concat([bad.subarray(0, at), Uint8Array.of(r() & 0xff), bad.subarray(at)]);
    } else bad = concat([bad.subarray(0, at), bad.subarray(at + 1)]);
    let want: Uint8Array | null;
    try {
      want = z.inflateSync(bad, sync);
    } catch {
      want = null;
    }
    const got = inflate(bad);
    const label = `trial ${trial} (change ${kind} at ${at})`;
    if (want === null) {
      refused++;
      assert.equal(got.status, "error", label);
    } else {
      assert.notEqual(got.status, "error", `${label}: ${got.message ?? ""}`);
      assert.ok(same(got.out, want), `${label}: output`);
    }
  }
  assert.ok(refused > 1000, `most corruptions are refused (${refused})`);
});

test("throughput on text-like data (information, not a gate)", (t) => {
  const z = zlib;
  const data = textLike(4 * 1024 * 1024, 11);
  const comp = z.deflateSync(data, { level: 6 });
  const rates = (pieceSize: number) => {
    const out: number[] = [];
    for (let i = 0; i < 9; i++) {
      let total = 0;
      const inf = new Inflater((b) => (total += b.length));
      const t0 = performance.now();
      for (let p = 0; p < comp.length; p += pieceSize) {
        inf.push(comp, p, Math.min(comp.length, p + pieceSize));
      }
      const ms = performance.now() - t0;
      assert.equal(total, data.length);
      out.push(data.length / 1e6 / (ms / 1000));
    }
    out.sort((a, b) => a - b);
    return `median ${out[4]!.toFixed(0)} MB/s (min ${out[0]!.toFixed(0)}, max ${out[8]!.toFixed(
      0,
    )})`;
  };
  (t as unknown as { diagnostic(m: string): void }).diagnostic(
    `inflater on ${(data.length / 1e6).toFixed(1)} MB of MUD-like text compressed ${(
      data.length / comp.length
    ).toFixed(1)}:1, 9 runs, output megabytes per second: whole input ${rates(comp.length)}; ` +
      `in 16 KiB pieces ${rates(16384)}`,
  );
});
