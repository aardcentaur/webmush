// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The real wire against the real proxy binary and the conformance suite's
// fake MUD, both started here as separate processes on ports the system
// chooses (proxy-process.test.ts). Skipped, with the reason shown, when the
// proxy has not been built. Node's built-in WebSocket is the one the
// wire uses; Node is not a browser.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { WireClose, WireEvents } from "../api/wire.ts";
import { createWireConnector } from "./wire.ts";
import {
  type Child,
  freePort,
  node,
  proxySkip as skip,
  sleep,
  startFakeMud,
  startProxy,
  within,
} from "./proxy-process.test.ts";

/** The fake MUD's greeting: the same generator as proxy/conformance/fakemud.mjs. */
function pattern(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

interface Session {
  events: WireEvents;
  log: string[];
  received(): Uint8Array;
  ended: Promise<WireClose>;
  connected: Promise<void>;
}
function session(): Session {
  const log: string[] = [];
  const chunks: Uint8Array[] = [];
  let onConnected = () => {};
  let onClosed = (_: WireClose) => {};
  const connected = new Promise<void>((r) => (onConnected = r));
  const ended = new Promise<WireClose>((r) => (onClosed = r));
  return {
    log,
    connected,
    ended,
    received() {
      const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let p = 0;
      for (const c of chunks) {
        out.set(c, p);
        p += c.length;
      }
      return out;
    },
    events: {
      connected: () => {
        log.push("connected");
        onConnected();
      },
      data: (b) => chunks.push(b),
      closed: (o) => {
        log.push(`closed ${o.kind}`);
        onClosed(o);
      },
    },
  };
}

test("the real wire against the real proxy binary", { skip, timeout: 90000 }, async (t) => {
  const m = node;
  if (!m) return;
  const dir = m.mkdtempSync(`${m.tmpdir()}/webmush-wire-`);
  const children: Child[] = [];
  try {
    const mud = await startFakeMud(m, ["echo", "greet"], 80);
    children.push(mud.child);
    const { echo, greet } = mud.ports;
    // Nothing listens here (a port the system just gave out and took back).
    const refused = await freePort(m);
    const proxy = await startProxy(
      m,
      dir,
      80,
      (port) =>
        `listen = "127.0.0.1:${port}"\nallow_no_origin = true\n` +
        `[targets.echo]\naddress = "127.0.0.1:${echo}"\ntitle = "Echo"\n` +
        `[targets.greet]\naddress = "127.0.0.1:${greet}"\n` +
        `[targets.refused]\naddress = "127.0.0.1:${refused}"\n`,
    );
    children.push(proxy.child);
    const proxyPort = proxy.port;

    const connector = createWireConnector({ base: `http://127.0.0.1:${proxyPort}/index.html` });

    await t.test("targets() lists names and titles", async () => {
      assert.deepEqual(await connector.targets(), [
        { name: "echo", title: "Echo" },
        { name: "greet", title: "greet" },
        { name: "refused", title: "refused" },
      ]);
    });

    await t.test("connected, then bytes both ways, then close() ends it", async () => {
      const s = session();
      const wire = connector.open("echo", s.events);
      assert.throws(() => wire.send(new Uint8Array([1])), /before connected/);
      await within(s.connected, 10000, "connected");
      const sent = pattern(300000, 3);
      for (let i = 0; i < 100; i++) wire.send(sent.subarray(i, i + 1)); // 1-byte pieces
      wire.send(sent.subarray(100));
      const t0 = Date.now();
      while (s.received().length < sent.length && Date.now() - t0 < 20000) await sleep(20);
      assert.deepEqual(s.received(), sent);
      wire.close();
      assert.deepEqual(await within(s.ended, 10000, "close"), {
        kind: "client-closed",
        code: 1000,
      });
      assert.equal(wire.state, "closed");
    });

    await t.test("the MUD closing arrives after every byte as mud-closed", async () => {
      const s = session();
      connector.open("greet", s.events);
      const end = await within(s.ended, 20000, "greet");
      assert.deepEqual(end, { kind: "mud-closed", code: 4000 });
      assert.deepEqual(s.received(), pattern(300000, 7));
      assert.equal(s.log[0], "connected");
    });

    await t.test("unknown target and a refused connection", async () => {
      const a = session();
      connector.open("nope", a.events);
      assert.deepEqual(await within(a.ended, 10000, "nope"), {
        kind: "unknown-target",
        code: 4001,
      });
      const b = session();
      connector.open("refused", b.events);
      assert.deepEqual(await within(b.ended, 10000, "refused"), {
        kind: "connect-failed",
        code: 4002,
        reason: "refused",
      });
      assert.deepEqual([a.log, b.log], [["closed unknown-target"], ["closed connect-failed"]]);
    });
  } finally {
    for (const c of children) c.kill("SIGTERM");
    m.rmSync(dir, { recursive: true, force: true });
  }
});
