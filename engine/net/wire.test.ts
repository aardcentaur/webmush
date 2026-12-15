// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The real wire over a scripted socket: everything the wire itself decides,
// without a network. wire-proxy.test.ts runs it against the real proxy.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { WireClose, WireEvents } from "../api/wire.ts";
import { createWireConnector, type SocketCallbacks, type SocketLike } from "./wire.ts";

class ScriptedSocket implements SocketLike {
  protocol = "";
  readonly url: string;
  readonly protocols: readonly string[];
  readonly on: SocketCallbacks;
  readonly sent: Uint8Array[] = [];
  closedWith: number | null = null;
  constructor(url: string, protocols: readonly string[], on: SocketCallbacks) {
    this.url = url;
    this.protocols = protocols;
    this.on = on;
  }
  send(data: Uint8Array<ArrayBuffer>): void {
    this.sent.push(data.slice());
  }
  close(code?: number): void {
    this.closedWith = code ?? 1005;
  }
  open(protocol = "webmush.wire.1"): void {
    this.protocol = protocol;
    this.on.open();
  }
}

function setup(base = "http://127.0.0.1:8740/index.html") {
  const sockets: ScriptedSocket[] = [];
  const log: string[] = [];
  let outcome: WireClose | null = null;
  const connector = createWireConnector({
    base,
    socket: (url, protocols, on) => {
      const s = new ScriptedSocket(url, protocols, on);
      sockets.push(s);
      return s;
    },
  });
  const events: WireEvents = {
    connected: (address) => log.push(address === null ? "connected" : `connected ${address}`),
    data: (b) => log.push(`data ${[...b].join(",")}`),
    closed: (o) => {
      log.push(`closed ${o.kind} ${o.code}`);
      outcome = o;
    },
  };
  const sock = () => {
    const s = sockets.at(-1);
    assert.ok(s);
    return s;
  };
  return { connector, events, log, sock, outcome: () => outcome };
}

const buf = (...b: number[]) => new Uint8Array(b).buffer;

test("opens ws relative to the base with the subprotocol; wss from https", () => {
  const a = setup();
  a.connector.open("acme", a.events);
  assert.equal(a.sock().url, "ws://127.0.0.1:8740/ws?target=acme");
  assert.deepEqual(a.sock().protocols, ["webmush.wire.1"]);
  const b = setup("https://m.example.net/play/");
  b.connector.open("x.y-z_1", b.events);
  assert.equal(b.sock().url, "wss://m.example.net/play/ws?target=x.y-z_1");
  assert.throws(() => a.connector.open("no/slash", a.events), RangeError);
});

test("the control message, not open, is 'connected'; no sending before it", () => {
  const t = setup();
  const wire = t.connector.open("acme", t.events);
  t.sock().open();
  assert.equal(wire.state, "opening");
  assert.deepEqual(t.log, []);
  assert.throws(() => wire.send(new Uint8Array([1])), /before connected/);
  t.sock().on.message('{"t":"something-new","v":2}'); // unknown: ignored
  t.sock().on.message("not json");
  assert.equal(wire.state, "opening");
  t.sock().on.message('{"t":"connected"}');
  assert.equal(wire.state, "connected");
  t.sock().on.message('{"t":"connected"}'); // a second one is ignored
  t.sock().on.message(buf(1, 2));
  t.sock().on.message(buf(255));
  assert.equal(wire.send(new Uint8Array([9, 8])), true);
  assert.deepEqual(
    t.sock().sent.map((b) => [...b]),
    [[9, 8]],
  );
  assert.deepEqual(t.log, ["connected", "data 1,2", "data 255"]);
});

test("the connected message's address reaches the owner; a malformed one arrives as none", () => {
  const cases: [string, string][] = [
    ['{"t":"connected","address":"198.51.100.202"}', "connected 198.51.100.202"],
    ['{"t":"connected","address":"2001:db8::7","extra":true}', "connected 2001:db8::7"],
    ['{"t":"connected","address":"mud.example.org"}', "connected"],
    ['{"t":"connected","address":7}', "connected"],
    ['{"t":"connected"}', "connected"],
  ];
  for (const [message, logged] of cases) {
    const t = setup();
    t.connector.open("acme", t.events);
    t.sock().open();
    t.sock().on.message(message);
    assert.deepEqual(t.log, [logged], message);
  }
});

test("closes map to outcomes; close() reports client-closed", () => {
  const t = setup();
  const wire = t.connector.open("acme", t.events);
  t.sock().open();
  t.sock().on.message('{"t":"connected"}');
  t.sock().on.close(4003, "mud error");
  assert.deepEqual(t.outcome(), { kind: "mud-error", code: 4003 });
  assert.equal(wire.state, "closed");
  assert.equal(wire.send(new Uint8Array([1])), false);
  t.sock().on.close(4003, "mud error"); // reported once
  assert.equal(t.log.filter((l) => l.startsWith("closed")).length, 1);

  const u = setup();
  const w2 = u.connector.open("acme", u.events);
  u.sock().open();
  u.sock().on.message('{"t":"connected"}');
  w2.close();
  assert.equal(w2.state, "closing");
  assert.equal(u.sock().closedWith, 1000);
  assert.equal(w2.send(new Uint8Array([1])), false);
  u.sock().on.close(1000, "");
  assert.deepEqual(u.outcome(), { kind: "client-closed", code: 1000 });

  const v = setup();
  v.connector.open("acme", v.events);
  v.sock().on.close(1006, ""); // handshake refused or proxy down
  assert.deepEqual(v.outcome(), { kind: "connection-lost", code: 1006 });

  const w = setup();
  w.connector.open("acme", w.events);
  w.sock().open();
  w.sock().on.close(4002, "no such host");
  assert.deepEqual(w.outcome(), { kind: "connect-failed", code: 4002, reason: "no such host" });
});

test("a proxy that breaks the wire protocol is dropped as connection-lost", () => {
  const t = setup();
  t.connector.open("acme", t.events);
  t.sock().open("");
  assert.deepEqual(t.outcome(), { kind: "connection-lost", code: 1002 });
  assert.equal(t.sock().closedWith, 1000);

  const u = setup();
  u.connector.open("acme", u.events);
  u.sock().open();
  u.sock().on.message(buf(1)); // data before connected
  assert.deepEqual(u.outcome(), { kind: "connection-lost", code: 1002 });
  assert.deepEqual(u.log, ["closed connection-lost 1002"]);
});

test("views of shared memory are copied before sending", () => {
  const t = setup();
  const wire = t.connector.open("acme", t.events);
  t.sock().open();
  t.sock().on.message('{"t":"connected"}');
  const shared = new Uint8Array(new SharedArrayBuffer(4));
  shared.set([1, 2, 3, 4]);
  wire.send(shared.subarray(1, 3));
  const sent = t.sock().sent[0];
  assert.ok(sent);
  assert.deepEqual([...sent], [2, 3]);
});

test("targets() fetches relative to the base and checks the answer", async () => {
  const asked: string[] = [];
  const answer =
    (body: unknown, ok = true) =>
    (url: string) => {
      asked.push(url);
      return Promise.resolve({ ok, status: ok ? 200 : 502, json: () => Promise.resolve(body) });
    };
  const c = createWireConnector({
    base: "https://m.example.net/play/index.html",
    fetch: answer([{ name: "acme", title: "Amethyst" }]),
  });
  assert.deepEqual(await c.targets(), [{ name: "acme", title: "Amethyst" }]);
  assert.deepEqual(asked, ["https://m.example.net/play/targets"]);
  const bad = createWireConnector({ base: "http://h/", fetch: answer({ nope: 1 }) });
  await assert.rejects(bad.targets(), TypeError);
  const down = createWireConnector({ base: "http://h/", fetch: answer([], false) });
  await assert.rejects(down.targets(), /HTTP 502/);
});
