// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  closeOutcome,
  connectedAddress,
  controlType,
  isPlausibleAddress,
  isTargetName,
  parseTargets,
  targetsAddress,
  wireAddress,
} from "./wire-rules.ts";

test("target names are 1 to 64 characters from A-Z a-z 0-9 . _ -", () => {
  assert.equal(isTargetName("amethyst"), true);
  assert.equal(isTargetName("A-z_0.9"), true);
  assert.equal(isTargetName("x".repeat(64)), true);
  for (const bad of ["", "x".repeat(65), "a b", "host:23", "a/b", "café", "%61"]) {
    assert.equal(isTargetName(bad), false, bad);
  }
});

test("the address is relative to where the client was served from", () => {
  assert.equal(wireAddress("http://127.0.0.1:8740/", "acme"), "ws://127.0.0.1:8740/ws?target=acme");
  assert.equal(
    wireAddress("https://m.example.net/webmush/index.html?x=1#y", "acme"),
    "wss://m.example.net/webmush/ws?target=acme",
  );
  assert.equal(
    wireAddress(new URL("https://m.example.net/a/b/worker.js"), "x"),
    "wss://m.example.net/a/b/ws?target=x",
  );
  assert.equal(
    targetsAddress("https://m.example.net/webmush/"),
    "https://m.example.net/webmush/targets",
  );
  assert.throws(() => wireAddress("http://h/", "bad name"), RangeError);
});

test("control messages: only a JSON object with a string t counts", () => {
  assert.equal(controlType('{"t":"connected"}'), "connected");
  assert.equal(controlType('{"t":"future","x":1}'), "future");
  assert.equal(controlType('{"t":1}'), null);
  assert.equal(controlType('["connected"]'), null);
  assert.equal(controlType("connected"), null);
  assert.equal(controlType("null"), null);
});

test("the connected message's address: a plausible IP address, else not told", () => {
  assert.equal(connectedAddress('{"t":"connected","address":"198.51.100.202"}'), "198.51.100.202");
  assert.equal(connectedAddress('{"t":"connected","address":"127.0.0.1"}'), "127.0.0.1");
  assert.equal(connectedAddress('{"t":"connected","address":"2001:db8::1"}'), "2001:db8::1");
  assert.equal(connectedAddress('{"t":"connected","address":"::1"}'), "::1");
  assert.equal(connectedAddress('{"t":"connected","address":"FE80::A:b"}'), "FE80::A:b");
  // Missing.
  assert.equal(connectedAddress('{"t":"connected"}'), null);
  // Malformed.
  for (const bad of [
    "",
    "amethystmud.example",
    "256.1.1.1",
    "1.2.3",
    "1.2.3.4.5",
    "1.2.3.4:4000",
    "[::1]",
    "::1%en0",
    "1:2",
    "<script>",
    "0.0.0.0 ",
    `${"a:".repeat(23)}1`,
  ]) {
    assert.equal(connectedAddress(JSON.stringify({ t: "connected", address: bad })), null, bad);
  }
  // Wrong type.
  for (const bad of ["1", "true", "null", '["1.2.3.4"]', '{"ip":"1.2.3.4"}']) {
    assert.equal(connectedAddress(`{"t":"connected","address":${bad}}`), null, bad);
  }
  // Unknown fields beside it are ignored; text that is no object tells nothing.
  assert.equal(
    connectedAddress('{"t":"connected","address":"192.0.2.9","port":4000,"future":{"x":1}}'),
    "192.0.2.9",
  );
  assert.equal(controlType('{"t":"connected","address":"192.0.2.9","future":1}'), "connected");
  assert.equal(connectedAddress("not json"), null);
  assert.equal(isPlausibleAddress("255.255.255.255"), true);
  assert.equal(isPlausibleAddress(`${"ffff:".repeat(7)}ffff`), true);
  assert.equal(isPlausibleAddress(42), false);
});

test("every close code the proxy sends maps to its outcome", () => {
  const cases: [number, string, string][] = [
    [4000, "mud closed", "mud-closed"],
    [4001, "unknown target", "unknown-target"],
    [4002, "refused", "connect-failed"],
    [4003, "mud error", "mud-error"],
    [4004, "too many connections", "too-many-connections"],
    [4005, "ping timeout", "ping-timeout"],
    [1001, "", "proxy-shutdown"],
    [1003, "", "text-refused"],
    [1009, "", "message-too-big"],
    [1006, "", "connection-lost"],
    [1000, "", "connection-lost"],
    [1011, "", "connection-lost"],
    [4099, "", "connection-lost"],
  ];
  for (const [code, reason, kind] of cases) {
    const o = closeOutcome(code, reason, false);
    assert.equal(o.kind, kind, String(code));
    assert.equal(o.code, code);
  }
  for (const word of ["refused", "timed out", "no such host", "unreachable"]) {
    assert.deepEqual(closeOutcome(4002, word, false), {
      kind: "connect-failed",
      code: 4002,
      reason: word,
    });
  }
  assert.deepEqual(closeOutcome(4002, "ECONNREFUSED 10.0.0.1", false), {
    kind: "connect-failed",
    code: 4002,
    reason: "unknown",
  });
  assert.deepEqual(closeOutcome(4000, "mud closed", true), { kind: "client-closed", code: 4000 });
});

test("targets are checked", () => {
  assert.deepEqual(parseTargets([{ name: "a", title: "A" }, { name: "b" }]), [
    { name: "a", title: "A" },
    { name: "b", title: "b" },
  ]);
  assert.throws(() => parseTargets({}), TypeError);
  assert.throws(() => parseTargets([{ title: "no name" }]), TypeError);
  assert.throws(() => parseTargets([{ name: "bad name" }]), TypeError);
  assert.throws(() => parseTargets([null]), TypeError);
});
