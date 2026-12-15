// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { frameClient } from "../../engine/net/telnet-frames.ts";
import { createClientMasker, MASK } from "./mask.mjs";

const IAC = 255,
  SB = 250,
  SE = 240,
  WILL = 251,
  DO = 253,
  NOP = 241;
const bytes = (...parts) =>
  Uint8Array.from(
    parts.flatMap((p) =>
      typeof p === "number"
        ? [p]
        : Array.from(p, (c) => (typeof c === "number" ? c : c.charCodeAt(0))),
    ),
  );
const maskAll = (chunks) => {
  const m = createClientMasker();
  const out = chunks.map((c) => m.mask(c));
  out.push(m.flush());
  return out;
};
const joined = (chunks) => Uint8Array.from(chunks.flatMap((c) => Array.from(c)));
const str = (b) => String.fromCharCode(...b);

/** Whether `needle` appears in `hay` (both bytes). */
function contains(hay, needle) {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

test("typed text becomes mask bytes; CR and LF stay; the length stays", () => {
  const out = joined(maskAll([bytes("look north\r\n")]));
  assert.equal(str(out), "**********\r\n");
  assert.equal(MASK, 0x2a);
});

test("a password typed in pieces, with telnet interleaved, leaves no trace", () => {
  const chunks = [
    bytes("hun"),
    bytes(IAC, SB, 31, 0, 100, 0, 30, IAC, SE),
    bytes("te"),
    bytes(IAC, NOP, "r"),
    bytes("2", IAC),
    bytes(WILL, 24, "\r\n"),
  ];
  const out = maskAll(chunks);
  const all = joined(out);
  for (const s of ["hunter2", "hun", "ter", "te", "r2", "2"]) {
    assert.ok(!contains(all, bytes(s)), s);
  }
  // The telnet is whole and in its place.
  assert.equal(all.length, joined(chunks).length);
  assert.deepEqual(
    frameClient(out).frames.map((f) =>
      f.kind === "negotiation" ? `${f.verb} ${f.option}` : f.kind,
    ),
    ["subnegotiation", "command", "WILL 24"],
  );
  // The IAC at the end of a chunk moves to the next record.
  assert.equal(out[4].length, 1);
  assert.equal(out[5].length, 5);
});

test("a typed 255 (IAC IAC) is two mask bytes, even split across chunks", () => {
  assert.equal(str(joined(maskAll([bytes("a", IAC), bytes(IAC, "b")]))), "****");
  // IAC followed by a byte that is no telnet command: text.
  assert.equal(str(joined(maskAll([bytes(IAC, 65, IAC, 10)]))), "***\n");
});

test("subnegotiation payloads: kept for terminal type, window size, CHARSET", () => {
  for (const [opt, data] of /** @type {[number, (number | string)[]][]} */ ([
    [24, [0, ..."MUSHCLIENT"]],
    [31, [0, 80, 0, 24]],
    [42, [2, ..."UTF-8"]],
  ])) {
    const sb = bytes(IAC, SB, opt, ...data, IAC, SE);
    assert.deepEqual(joined(maskAll([sb])), sb);
  }
  // A doubled IAC inside a kept payload stays doubled.
  const naws = bytes(IAC, SB, 31, 0, 255, 255, 0, 24, IAC, SE);
  assert.deepEqual(joined(maskAll([naws])), naws);
});

test("GMCP from the client: the message name is kept, the payload masked", () => {
  const login = bytes(IAC, SB, 201, 'Char.Login {"name":"Bob","password":"hunter2"}', IAC, SE);
  const out = joined(maskAll([login.subarray(0, 9), login.subarray(9, 30), login.subarray(30)]));
  const payload = ' {"name":"Bob","password":"hunter2"}'.length;
  assert.equal(str(out), `\xff\xfa\xc9Char.Login${"*".repeat(payload)}\xff\xf0`);
  assert.ok(!contains(out, bytes("hunter2")) && !contains(out, bytes("Bob")));
  // A name alone is kept; a doubled IAC in the payload is masked.
  assert.equal(
    str(joined(maskAll([bytes(IAC, SB, 201, "Core.Ping", IAC, SE)]))),
    "\xff\xfa\xc9Core.Ping\xff\xf0",
  );
  assert.equal(
    str(joined(maskAll([bytes(IAC, SB, 201, "A ", IAC, IAC, IAC, SE)]))),
    "\xff\xfa\xc9A***\xff\xf0",
  );
});

test("other options' payloads are masked; Aardwolf's keeps two bytes", () => {
  assert.equal(
    str(joined(maskAll([bytes(IAC, SB, 39, 0, 0, "USER", 1, "Bob", IAC, SE)]))),
    `\xff\xfa'${"*".repeat(10)}\xff\xf0`,
  );
  assert.equal(
    str(joined(maskAll([bytes(IAC, SB, 69, 1, "secret", IAC, SE)]))),
    `\xff\xfaE${"*".repeat(7)}\xff\xf0`,
  );
  assert.deepEqual(
    joined(maskAll([bytes(IAC, SB, 102, 10, 1, IAC, SE)])),
    bytes(IAC, SB, 102, 10, 1, IAC, SE),
  );
  assert.equal(
    str(joined(maskAll([bytes(IAC, SB, 102, 10, 1, "xy", IAC, SE)]))),
    "\xff\xfaf\n\x01**\xff\xf0",
  );
});

test("negotiation and commands are recorded whole, split anywhere", () => {
  const input = bytes(IAC, DO, 24, IAC, WILL, 31, IAC, 249, IAC, SB, 24, 0, "ab", IAC, SE);
  for (let cut = 0; cut <= input.length; cut++) {
    const out = maskAll([input.subarray(0, cut), input.subarray(cut)]);
    assert.deepEqual(joined(out), input, `cut at ${cut}`);
  }
});

/** The bytes outside telnet sequences (as the client direction frames them). */
function textBytesOf(b) {
  const text = [];
  let st = 0; // 0 text, 1 IAC, 2 verb, 3 SB option, 4 SB data, 5 SB IAC
  for (const c of b) {
    if (st === 0) {
      if (c === IAC) st = 1;
      else text.push(c);
    } else if (st === 1) {
      if (c === IAC) {
        text.push(IAC);
        st = 0;
      } else st = c === SB ? 3 : c >= 251 ? 2 : 0;
    } else if (st === 2) st = 0;
    else if (st === 3) st = 4;
    else if (st === 4) st = c === IAC ? 5 : 4;
    else st = c === IAC ? 4 : 0;
  }
  return text;
}

/** A seeded generator. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("random client streams: no typed byte survives, telnet is unchanged", () => {
  const SECRET = "Zq9#xW";
  for (let seed = 1; seed <= 500; seed++) {
    const r = rng(seed);
    const parts = [];
    let typed255 = 0;
    const n = 5 + Math.floor(r() * 30);
    for (let i = 0; i < n; i++) {
      const k = Math.floor(r() * 9);
      if (k < 3) parts.push(bytes(SECRET.slice(0, 1 + Math.floor(r() * SECRET.length))));
      else if (k === 3) parts.push(bytes("\r\n"));
      else if (k === 4) {
        parts.push(bytes(IAC, IAC));
        typed255++;
      } else if (k === 5) parts.push(bytes(IAC, 251 + Math.floor(r() * 4), Math.floor(r() * 256)));
      else if (k === 6) parts.push(bytes(IAC, SB, 201, "Char.Login ", SECRET, IAC, SE));
      else if (k === 7) {
        // Any option but those whose payloads are kept (and GMCP, whose name is kept).
        let opt = Math.floor(r() * 200) + 50;
        if (opt === 102 || opt === 201) opt = 77;
        parts.push(bytes(IAC, SB, opt, SECRET, IAC, IAC, IAC, SE));
      } else parts.push(bytes(IAC, 241 + Math.floor(r() * 9)));
    }
    const input = joined(parts);
    const chunks = [];
    for (let i = 0; i < input.length; ) {
      const size = 1 + Math.floor(r() * 8);
      chunks.push(input.subarray(i, i + size));
      i += size;
    }
    const out = maskAll(chunks);
    const all = joined(out);
    assert.equal(all.length, input.length, `seed ${seed}: length`);
    for (let len = 2; len <= SECRET.length; len++) {
      for (let at = 0; at + len <= SECRET.length; at++) {
        assert.ok(
          !contains(all, bytes(SECRET.slice(at, at + len))),
          `seed ${seed}: ${SECRET.slice(at, at + len)}`,
        );
      }
    }
    // The telnet sequences are the same, except masked payloads (where a
    // doubled IAC becomes two mask bytes).
    const shape = (fs) =>
      fs.map((f) =>
        f.kind === "subnegotiation"
          ? `sb ${f.option}`
          : f.kind === "negotiation"
            ? `${f.verb} ${f.option}`
            : `cmd ${f.command}`,
      );
    assert.deepEqual(
      shape(frameClient(out).frames),
      shape(frameClient(chunks).frames),
      `seed ${seed}: telnet`,
    );
    // Every byte that is not telnet is a mask, CR or LF; a typed 255 is two masks.
    assert.equal(
      frameClient(out).textBytes,
      frameClient(chunks).textBytes + typed255,
      `seed ${seed}: text count`,
    );
    assert.deepEqual(
      textBytesOf(all).filter((c) => c !== MASK && c !== 13 && c !== 10),
      [],
    );
  }
});
