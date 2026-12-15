// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The terminal type sent on the wire for each stored setting.

import assert from "node:assert/strict";
import { test } from "node:test";
import { wireTerminalType } from "./terminal-type.ts";

const enc = (s: string): Uint8Array => new Uint8Array([...s].map((c) => c.charCodeAt(0)));
const dec = (b: Uint8Array): string => String.fromCharCode(...b);

test("the default, mushclient, goes out as WebMUSH", () => {
  assert.equal(dec(wireTerminalType(enc("mushclient"))), "WebMUSH");
});

test("MUSHclient-Acme goes out as WebMUSH-Acme", () => {
  assert.equal(dec(wireTerminalType(enc("MUSHclient-Acme"))), "WebMUSH-Acme");
});

test("the prefix is matched in any letter case and the rest is kept as it is", () => {
  assert.equal(dec(wireTerminalType(enc("MuShClIeNt"))), "WebMUSH");
  assert.equal(dec(wireTerminalType(enc("MUSHCLIENT 5.07 x"))), "WebMUSH 5.07 x");
  assert.equal(dec(wireTerminalType(enc("mushclientmushclient"))), "WebMUSHmushclient");
});

test("a type that has the word later, or only part of it, goes out unchanged", () => {
  for (const s of [
    "xmushclient",
    "my MUSHclient",
    " mushclient",
    "mushclien",
    "mush client",
    "ANSI",
  ]) {
    assert.equal(dec(wireTerminalType(enc(s))), s);
  }
});

test("an empty type goes out empty", () => {
  assert.equal(wireTerminalType(new Uint8Array(0)).length, 0);
});

test("bytes outside ASCII never match, and after the prefix they are kept", () => {
  // 0xcd is 0x4d ('M') with the top bit set; lower-casing must not fold it.
  const odd = new Uint8Array([0xcd, 0x55, 0x53, 0x48, 0x63, 0x6c, 0x69, 0x65, 0x6e, 0x74]);
  assert.deepEqual(wireTerminalType(odd), odd);
  const utf8 = new Uint8Array([...enc("mushclient-"), 0xc3, 0xa9, 0xff, 0x00]);
  assert.deepEqual(
    wireTerminalType(utf8),
    new Uint8Array([...enc("WebMUSH-"), 0xc3, 0xa9, 0xff, 0x00]),
  );
});
