// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// End to end: a scripted session (plain telnet, GMCP, a compressed stream
// that ends mid-chunk, plain telnet, compression again) sent through the
// real wire to the real proxy binary and the conformance suite's fake MUD,
// whose echo port sends every byte back; what comes back, in whatever TCP
// segments and WebSocket frames it arrives in, goes through the decoder and
// must decode exactly as the same bytes fed directly. The decoder's own
// replies are not sent (the echo would return them). Skipped, with the
// reason shown, when the proxy has not been built. Node's WebSocket is not a
// browser's.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { WireClose } from "../api/wire.ts";
import { recordDecoder } from "./decoder-recorder.ts";
import { Script, zlib } from "./support.test.ts";
import { createWireConnector } from "./wire.ts";
import {
  type Child,
  node,
  proxySkip,
  sleep,
  startFakeMud,
  startProxy,
  within,
} from "./proxy-process.test.ts";

const skip = proxySkip;

const IAC = 255,
  GA = 249;

async function session(): Promise<Script> {
  const s = new Script(zlib);
  await s.write(s.text("Welcome\r\n"), s.will(86), s.will(201));
  await s.startMccp();
  await s.write(s.text("\x1b[1;32mcompressed\x1b[0m line\r\n"), s.gmcp('Room.Info {"num":1}'));
  for (let i = 0; i < 300; i++) {
    await s.write(s.text(`line ${i} \x1b[3${i % 8}m${"x".repeat(i % 50)}\x1b[0m\r\n`));
  }
  await s.write(s.text("prompt> "), Uint8Array.from([IAC]));
  await s.endMccp();
  await s.write(
    Uint8Array.from([GA]),
    s.text("plain \xff\xff after\r\n"),
    s.gmcp("Char.Vitals {}"),
  );
  await s.startMccp();
  await s.write(s.text("compressed again\r\n"));
  await s.endMccp();
  await s.write(s.text("done\r\n"));
  return s;
}

test("a session through the real wire, proxy and fake MUD decodes as fed directly", {
  skip,
  timeout: 90000,
}, async () => {
  const m = node!;
  const dir = m.mkdtempSync(`${m.tmpdir()}/webmush-decoder-`);
  const children: Child[] = [];
  try {
    const mud = await startFakeMud(m, ["echo"], 80);
    children.push(mud.child);
    const echo = mud.ports["echo"];
    const proxy = await startProxy(
      m,
      dir,
      80,
      (port) =>
        `listen = "127.0.0.1:${port}"\nallow_no_origin = true\n` +
        `[targets.echo]\naddress = "127.0.0.1:${echo}"\n`,
    );
    children.push(proxy.child);
    const proxyPort = proxy.port;

    const s = await session();
    const all = s.bytes();
    const direct = recordDecoder({}, (o) => o === 201);
    direct.decoder.feed(all);

    const viaWire = recordDecoder({}, (o) => o === 201);
    let received = 0;
    let chunks = 0;
    let onConnected = () => {};
    let onClosed = (_: WireClose) => {};
    const connected = new Promise<void>((r) => (onConnected = r));
    const closed = new Promise<WireClose>((r) => (onClosed = r));
    const wire = createWireConnector({ base: `http://127.0.0.1:${proxyPort}/index.html` }).open(
      "echo",
      {
        connected: () => onConnected(),
        data: (bytes) => {
          received += bytes.length;
          chunks++;
          viaWire.decoder.feed(bytes);
        },
        closed: (o) => onClosed(o),
      },
    );
    await within(connected, 10000, "connected");
    // The echo of the first half must arrive before the second half is sent,
    // so the bytes reach the decoder in at least two chunks however busy the
    // machine is; sent all at once they can come back as one.
    const half = Math.floor(s.pieces.length / 2);
    let sent = 0;
    for (const piece of s.pieces.slice(0, half)) {
      wire.send(piece);
      sent += piece.length;
    }
    const t0 = Date.now();
    while (received < sent && Date.now() - t0 < 20000) await sleep(20);
    assert.equal(received, sent, "the first half came back");
    for (const piece of s.pieces.slice(half)) wire.send(piece);
    const t1 = Date.now();
    while (received < all.length && Date.now() - t1 < 20000) await sleep(20);
    assert.equal(received, all.length);
    wire.close();
    assert.equal((await within(closed, 10000, "close")).kind, "client-closed");

    assert.ok(chunks > 1, `arrived in ${chunks} chunks`);
    assert.deepEqual(viaWire.log, direct.log);
    assert.deepEqual(Array.from(viaWire.text()), s.visible);
    assert.equal(viaWire.decoder.failed, false);
    assert.equal(viaWire.log.filter((l) => l === "compress end").length, 2);
  } finally {
    for (const c of children) c.kill("SIGTERM");
    m.rmSync(dir, { recursive: true, force: true });
  }
});
