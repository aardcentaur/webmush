// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The fake MUD's password command: echo off, the prompt, the password's
// length only, echo on again; and its plain commands unchanged.

import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { startSkeletonMud } from "./skeleton-mud.mjs";

const IAC = 255,
  WILL = 251,
  WONT = 252,
  DONT = 254;

async function freePort() {
  const server = net.createServer();
  await /** @type {Promise<void>} */ (new Promise((done) => server.listen(0, "127.0.0.1", done)));
  const { port } = /** @type {net.AddressInfo} */ (server.address());
  await new Promise((done) => server.close(done));
  return port;
}

test("password: echo off, the prompt, only the length back, echo on again", async () => {
  const logged = [];
  const mud = await startSkeletonMud(await freePort(), (t) => logged.push(t));
  const sock = net.connect(mud.port, "127.0.0.1");
  let got = Buffer.alloc(0);
  sock.on("data", (/** @type {Buffer} */ d) => (got = Buffer.concat([got, d])));
  const until = async (pattern) => {
    for (let i = 0; i < 200 && !pattern.test(got.toString("latin1")); i++) {
      await new Promise((done) => setTimeout(done, 10));
    }
    assert.match(got.toString("latin1"), pattern);
  };
  try {
    await new Promise((done) => sock.once("connect", done));
    sock.write(Buffer.from([IAC, DONT, 86]));
    await until(/Welcome/);
    sock.write("password\r\n");
    await until(/Password: $/);
    const willEcho = String.fromCharCode(IAC, WILL, 1) + "Password: ";
    assert.ok(got.toString("latin1").includes(willEcho));
    sock.write("hunter2\r\n");
    await until(/Password received \(7 characters\)\.\r\n/);
    const text = got.toString("latin1");
    assert.ok(text.includes(String.fromCharCode(IAC, WONT, 1) + "\r\n"));
    assert.ok(!text.includes("hunter2"), "never sent back");
    assert.ok(!logged.some((l) => l.includes("hunter2")), "never logged");
    sock.write("hello\r\n");
    await until(/You said: hello\r\n/);
  } finally {
    sock.destroy();
    await mud.close();
  }
});
