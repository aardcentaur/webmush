// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The relay against a fake MUD and a fake client, all on 127.0.0.1 with
// ports the system chooses. Recordings go to a temporary folder.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { chunksFrom, parseRecording } from "../../engine/net/session-recording.ts";
import { frameClient } from "../../engine/net/telnet-frames.ts";
import { replay } from "../../engine/net/replay.ts";
import { MASK } from "./mask.mjs";
import { parseMud, startRelay } from "./relay.mjs";
import { analyse } from "./report.mjs";

const IAC = 255,
  SB = 250,
  SE = 240,
  WILL = 251,
  DO = 253,
  NOP = 241;
const b = (...parts) =>
  Uint8Array.from(
    parts.flatMap((p) =>
      typeof p === "number"
        ? [p]
        : Array.from(p, (c) => (typeof c === "number" ? c : c.charCodeAt(0))),
    ),
  );
const cat = (list) => Uint8Array.from(list.flatMap((x) => Array.from(x)));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, what, ms = 5000) {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await delay(5);
  }
}

function contains(hay, needle) {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/** A fake MUD: records what it receives; `conn` is the one connection. */
async function fakeMud() {
  const mud = {
    received: /** @type {Uint8Array[]} */ ([]),
    conn: /** @type {net.Socket | null} */ (null),
    ended: false,
    closed: false,
  };
  mud.server = net.createServer((s) => {
    mud.conn = s;
    s.on("data", (/** @type {Buffer} */ d) => mud.received.push(new Uint8Array(d)));
    s.on("end", () => (mud.ended = true));
    s.on("close", () => (mud.closed = true));
    s.on("error", () => {});
  });
  await new Promise((r) => mud.server.listen(0, "127.0.0.1", r));
  mud.port = mud.server.address().port;
  return mud;
}

/** A session: fake MUD, relay, fake client connected through it. */
async function session(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "webmush-record-test-"));
  const mud = await fakeMud();
  const relay = await startRelay({ mud: { host: "127.0.0.1", port: mud.port }, port: 0, dir });
  const client = { received: /** @type {Uint8Array[]} */ ([]), ended: false, closed: false };
  client.sock = net.connect({ host: "127.0.0.1", port: relay.port });
  client.sock.on("data", (d) => client.received.push(new Uint8Array(d)));
  client.sock.on("end", () => (client.ended = true));
  client.sock.on("close", () => (client.closed = true));
  client.sock.on("error", () => {});
  await waitFor(() => mud.conn !== null, "the relay to reach the MUD");
  t.after(() => {
    client.sock.destroy();
    mud.conn?.destroy();
    mud.server.close();
    relay.stop("test over");
    rmSync(dir, { recursive: true, force: true });
  });
  const load = () => parseRecording(readFileSync(path.join(dir, readdirOne(dir)), "utf8"));
  return { dir, mud, relay, client, load };
}

function readdirOne(dir) {
  const names = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
  assert.equal(names.length, 1, "one recording");
  return names[0];
}

/** Writes pieces one at a time with a pause, so each is its own TCP segment. */
async function writePieces(sock, pieces) {
  for (const p of pieces) {
    sock.write(p);
    await delay(15);
  }
}

test("parseMud reads host:port and refuses anything else", () => {
  assert.deepEqual(parseMud("amethystmud.example:4000"), {
    host: "amethystmud.example",
    port: 4000,
  });
  assert.deepEqual(parseMud("[::1]:23"), { host: "::1", port: 23 });
  for (const bad of [undefined, "", "host", "host:0", "host:70000", ":23"]) {
    assert.throws(() => parseMud(bad), /host:port/);
  }
});

test("bytes pass unchanged both ways, telnet split across chunks; the recording holds them", async (t) => {
  const s = await session(t);
  const deflated = zlib.deflateSync(
    b("compressed text\r\n", IAC, SB, 201, "Room.Info {}", IAC, SE),
  );
  const fromMud = [
    b("Welcome\r\n", IAC),
    b(WILL),
    b(86, IAC, SB, 24),
    b(1, IAC),
    b(SE, "Name? ", IAC, SB, 86, IAC, SE, deflated.subarray(0, 7)),
    deflated.subarray(7),
  ];
  const fromClient = [
    b(IAC),
    b(DO, 86, IAC, SB, 24, 0, "mush"),
    b("client", IAC),
    b(SE),
    b("Bob\r\n"),
  ];
  await Promise.all([writePieces(s.mud.conn, fromMud), writePieces(s.client.sock, fromClient)]);
  await waitFor(() => cat(s.client.received).length === cat(fromMud).length, "the client's bytes");
  await waitFor(() => cat(s.mud.received).length === cat(fromClient).length, "the MUD's bytes");
  assert.deepEqual(cat(s.client.received), cat(fromMud));
  assert.deepEqual(cat(s.mud.received), cat(fromClient));

  s.client.sock.end();
  const { file, why } = await s.relay.done;
  assert.equal(why, "client closed the connection");
  const rec = parseRecording(readFileSync(/** @type {string} */ (file), "utf8"));
  assert.equal(rec.complete, true);
  assert.equal(rec.header.mud, `127.0.0.1:${s.mud.port}`);
  assert.equal(rec.header.mask, MASK);
  assert.deepEqual(cat(chunksFrom(rec, "mud").map((c) => c.bytes)), cat(fromMud));
  const client = cat(chunksFrom(rec, "client").map((c) => c.bytes));
  // Telnet whole, the typed name masked, its line ending kept.
  assert.deepEqual(client, b(IAC, DO, 86, IAC, SB, 24, 0, "mushclient", IAC, SE, "***\r\n"));
  // Times rise; events in order.
  const times = rec.chunks.map((c) => c.t);
  assert.deepEqual(
    times,
    [...times].sort((x, y) => x - y),
  );
  assert.deepEqual(
    rec.events.map((e) => e.event),
    ["client connected", "mud connected", "client closed the connection"],
  );
  // The recorded MUD bytes decode, compression and all.
  const out = replay(
    chunksFrom(rec, "mud").map((c) => c.bytes),
    { agree: [201] },
  );
  assert.equal(out.failed, false);
  assert.ok(out.log.some((l) => l.includes("compressed text")));
  assert.ok(out.log.includes("compress start 2"));
});

test("a password typed in pieces with telnet in between never reaches the file", async (t) => {
  const s = await session(t);
  const password = "hunter2pw";
  await writePieces(s.client.sock, [
    b("hun"),
    b(IAC, SB, 31, 0, 100, 0, 30, IAC, SE),
    b("ter", IAC),
    b(NOP, "2p"),
    b(IAC, WILL, 24, "w\r\n"),
    b(IAC, SB, 201, `Char.Login {"password":"${password}"}`, IAC, SE),
  ]);
  await waitFor(() => cat(s.mud.received).length >= 60, "the MUD to receive everything");
  assert.ok(contains(cat(s.mud.received), b("hun")), "the MUD itself gets the real bytes");
  s.client.sock.end();
  const { file } = await s.relay.done;
  const raw = readFileSync(/** @type {string} */ (file));
  const rec = parseRecording(raw.toString("utf8"));
  const all = cat(rec.chunks.map((c) => c.bytes));
  for (let len = 2; len <= password.length; len++) {
    for (let at = 0; at + len <= password.length; at++) {
      const piece = password.slice(at, at + len);
      assert.ok(!contains(all, b(piece)), `recorded bytes hold "${piece}"`);
    }
  }
  // Nor in the file as written, plainly or in base64 at any alignment.
  const text = raw.toString("latin1");
  assert.ok(!text.includes("hunter"));
  for (const pad of ["", "x", "xx"]) {
    const enc = Buffer.from(pad + "hunter2")
      .toString("base64")
      .slice(4, 12);
    assert.ok(!text.includes(enc), `base64 ${enc}`);
  }
  // The telnet between the pieces is there, whole.
  const frames = frameClient(chunksFrom(rec, "client").map((c) => c.bytes)).frames;
  assert.deepEqual(
    frames.map((f) =>
      f.kind === "subnegotiation"
        ? `sb ${f.option} ${Array.from(f.data).join(",")}`
        : f.kind === "negotiation"
          ? `${f.verb} ${f.option}`
          : `cmd ${f.command}`,
    ),
    [
      "sb 31 0,100,0,30",
      "cmd 241",
      "WILL 24",
      `sb 201 ${Array.from(b("Char.Login", "*".repeat(` {"password":"${password}"}`.length))).join(
        ",",
      )}`,
    ],
  );
});

test("a client subnegotiation split across chunks is recorded whole", async (t) => {
  const s = await session(t);
  await writePieces(s.client.sock, [b(IAC, SB), b(24, 0, "MUSH"), b("CLIENT", IAC), b(SE)]);
  await waitFor(() => cat(s.mud.received).length === 16, "the MUD's bytes");
  s.client.sock.end();
  const { file } = await s.relay.done;
  const rec = parseRecording(readFileSync(/** @type {string} */ (file), "utf8"));
  const frames = frameClient(chunksFrom(rec, "client").map((c) => c.bytes)).frames;
  assert.equal(frames.length, 1);
  assert.equal(
    String.fromCharCode(.../** @type {{ data: Uint8Array }} */ (frames[0]).data),
    "\0MUSHCLIENT",
  );
});

test("compression starting in the middle of a chunk is recorded as it arrived", async (t) => {
  const s = await session(t);
  const z = zlib.deflateSync(b("inside\r\n", IAC, WILL, 102));
  const chunk = b("plain\r\n", IAC, WILL, 86, IAC, SB, 86, IAC, SE, z);
  const conn = /** @type {net.Socket} */ (s.mud.conn);
  conn.write(chunk);
  await waitFor(() => cat(s.client.received).length === chunk.length, "the client's bytes");
  conn.end();
  const { file, why } = await s.relay.done;
  assert.equal(why, "mud closed the connection");
  const rec = parseRecording(readFileSync(/** @type {string} */ (file), "utf8"));
  assert.deepEqual(cat(chunksFrom(rec, "mud").map((c) => c.bytes)), chunk);
  const a = analyse(rec);
  assert.equal(a.compression[0].what, "compression starts (MCCP version 2)");
  assert.ok(
    a.timeline.some((e) => e.what === "WILL 102 AARDWOLF"),
    "an option inside the compressed part",
  );
  assert.equal(a.counts.compressedBytes, z.length);
});

test("the MUD closing first closes the client and ends the recording", async (t) => {
  const s = await session(t);
  /** @type {net.Socket} */ (s.mud.conn).end("Bye.\r\n");
  await waitFor(() => s.client.ended, "the client to see the end");
  s.client.sock.end();
  const { file, why } = await s.relay.done;
  assert.equal(why, "mud closed the connection");
  const rec = parseRecording(readFileSync(/** @type {string} */ (file), "utf8"));
  assert.equal(rec.events.at(-1)?.event, "mud closed the connection");
  assert.equal(String.fromCharCode(...cat(chunksFrom(rec, "mud").map((c) => c.bytes))), "Bye.\r\n");
});

test("the client closing first closes the MUD connection", async (t) => {
  const s = await session(t);
  s.client.sock.end(b("quit\r\n"));
  await waitFor(() => s.mud.ended, "the MUD to see the end");
  const { why } = await s.relay.done;
  assert.equal(why, "client closed the connection");
  assert.equal(String.fromCharCode(...cat(s.mud.received)), "quit\r\n");
});

test("the recording is written as the session goes, and Ctrl-C ends it", async (t) => {
  const s = await session(t);
  /** @type {net.Socket} */ (s.mud.conn).write("Hello\r\n");
  await waitFor(() => cat(s.client.received).length === 7, "the client's bytes");
  await delay(20);
  const during = s.load();
  assert.equal(chunksFrom(during, "mud").length, 1);
  assert.equal(during.events.length, 2);
  s.relay.stop("stopped by Ctrl-C");
  const { why } = await s.relay.done;
  assert.equal(why, "stopped by Ctrl-C");
  assert.equal(s.load().events.at(-1)?.event, "stopped by Ctrl-C");
  await waitFor(() => s.client.closed, "the client to be closed");
});

test("a second client is turned away while a session runs", async (t) => {
  const s = await session(t);
  const other = net.connect({ host: "127.0.0.1", port: s.relay.port });
  let closed = false;
  other.on("close", () => (closed = true));
  other.on("error", () => {});
  await waitFor(() => closed, "the second client to be closed");
  s.client.sock.end();
  await s.relay.done;
});

test("a MUD that cannot be reached ends the session with that reason", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "webmush-record-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A port that was free a moment ago: nothing listens there.
  const probe = net.createServer();
  await /** @type {Promise<void>} */ (new Promise((r) => probe.listen(0, "127.0.0.1", r)));
  const deadPort = /** @type {net.AddressInfo} */ (probe.address()).port;
  await new Promise((r) => probe.close(r));
  const relay = await startRelay({ mud: { host: "127.0.0.1", port: deadPort }, port: 0, dir });
  const client = net.connect({ host: "127.0.0.1", port: relay.port });
  client.on("error", () => {});
  const { file, why } = await relay.done;
  client.destroy();
  assert.equal(why, "could not connect to the MUD");
  const rec = parseRecording(readFileSync(/** @type {string} */ (file), "utf8"));
  assert.ok(rec.events.some((e) => e.event.startsWith("mud connection error")));
});
