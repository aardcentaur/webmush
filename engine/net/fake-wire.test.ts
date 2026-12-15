// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import type { WireClose, WireEvents } from "../api/wire.ts";
import { FakeWireConnector } from "./fake-wire.ts";

function recorder() {
  const log: string[] = [];
  const data: number[] = [];
  let outcome: WireClose | null = null;
  const events: WireEvents = {
    connected: (address) => log.push(address === null ? "connected" : `connected ${address}`),
    data: (b) => {
      log.push(`data ${b.length}`);
      data.push(...b);
    },
    closed: (o) => {
      log.push(`closed ${o.kind}`);
      outcome = o;
    },
  };
  return { events, log, data, outcome: () => outcome };
}

test("a scripted session: connect, data both ways, the MUD closes", () => {
  const c = new FakeWireConnector();
  const r = recorder();
  const wire = c.open("acme", r.events);
  const fake = c.last();
  assert.equal(wire.state, "opening");
  assert.throws(() => wire.send(new Uint8Array([1])), /before connected/);
  fake.connect();
  assert.equal(wire.state, "connected");
  fake.receive("hello\r\n");
  fake.receive(new Uint8Array([255, 251, 86]));
  const out = new Uint8Array([108, 111, 111, 107]);
  assert.equal(wire.send(out), true);
  out[0] = 0; // the fake keeps a copy
  assert.deepEqual([...fake.sentBytes()], [108, 111, 111, 107]);
  fake.closeFromProxy(4000, "mud closed");
  assert.equal(wire.state, "closed");
  assert.deepEqual(r.log, ["connected", "data 7", "data 3", "closed mud-closed"]);
  assert.deepEqual(r.outcome(), { kind: "mud-closed", code: 4000 });
  assert.equal(wire.send(new Uint8Array([1])), false);
});

test("close() delivers client-closed in a microtask, once", async () => {
  const c = new FakeWireConnector();
  const r = recorder();
  const wire = c.open("acme", r.events);
  c.last().connect();
  wire.close();
  assert.equal(wire.state, "closing");
  assert.equal(wire.send(new Uint8Array([1])), false);
  assert.deepEqual(r.log, ["connected"]); // not from inside close()
  wire.close();
  await Promise.resolve();
  assert.deepEqual(r.log, ["connected", "closed client-closed"]);
  assert.deepEqual(r.outcome(), { kind: "client-closed", code: 1000 });
});

test("failures before connected and a lost network", () => {
  const c = new FakeWireConnector();
  const r1 = recorder();
  c.open("nope", r1.events);
  c.last().closeFromProxy(4001, "unknown target");
  assert.deepEqual(r1.outcome(), { kind: "unknown-target", code: 4001 });
  const r2 = recorder();
  c.open("down", r2.events);
  c.last().closeFromProxy(4002, "timed out");
  assert.deepEqual(r2.outcome(), { kind: "connect-failed", code: 4002, reason: "timed out" });
  const r3 = recorder();
  c.open("acme", r3.events);
  c.last().connect();
  c.last().lose();
  assert.deepEqual(r3.outcome(), { kind: "connection-lost", code: 1006 });
  assert.throws(() => c.last().receive("late"), /after closed/);
});

test("the fake refuses what the proxy would never do, and bad names", () => {
  const c = new FakeWireConnector();
  assert.throws(() => c.open("bad name", recorder().events), RangeError);
  assert.throws(() => c.last(), /nothing was opened/);
  c.open("acme", recorder().events);
  assert.throws(() => c.last().receive("x"), /before connect/);
  c.last().connect();
  assert.throws(() => c.last().connect(), /twice/);
  assert.throws(() => c.last().receive("☃"), RangeError);
});

test("targets() answers the scripted list or rejects", async () => {
  const c = new FakeWireConnector([{ name: "acme", title: "Amethyst" }]);
  assert.deepEqual(await c.targets(), [{ name: "acme", title: "Amethyst" }]);
  c.targetsError = new Error("proxy down");
  await assert.rejects(c.targets(), /proxy down/);
});

test("the fake tells an address by the real wire's rule", () => {
  const c = new FakeWireConnector();
  for (const [given, logged] of [
    ["192.0.2.4", "connected 192.0.2.4"],
    ["mud.example.org", "connected"],
    [17, "connected"],
    [undefined, "connected"],
  ] as const) {
    const r = recorder();
    c.open("acme", r.events);
    c.last().connect(given);
    assert.deepEqual(r.log, [logged]);
  }
});
