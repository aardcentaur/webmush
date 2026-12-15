// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The log writer on the store: text mode, appending or starting empty, what
// a failure looks like to the core, and that a closed log survives the store
// being opened again.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "../api/storage.ts";
import { createLogWriter } from "./log-writer.ts";
import { MemoryBackend } from "./memory-backend.ts";
import { startStorage } from "./start.ts";

async function open(backend: MemoryBackend): Promise<Storage> {
  const r = await startStorage({ backend: "memory", bundle: [] }, { memory: backend });
  if (r.kind !== "started") throw new Error(r.kind);
  return r.storage;
}

const latin1 = (b: Uint8Array): string => String.fromCharCode(...b);

function read(storage: Storage, path: string): string {
  const data = storage.readFile(path);
  assert.ok(data instanceof Uint8Array, JSON.stringify(data));
  return latin1(data);
}

test("text mode: each LF is stored as CR LF; 'w' starts empty and 'a+' appends", async () => {
  const backend = new MemoryBackend();
  const storage = await open(backend);
  const log = createLogWriter(storage);
  const a = log.open("logs\\session.txt", false);
  assert.notEqual(a, null);
  assert.equal(log.write(a!, "first line\nsecond line\n"), true);
  log.flush(a!);
  log.close(a!);
  assert.equal(read(storage, "C:\\MUSHclient\\logs\\session.txt"), "first line\r\nsecond line\r\n");

  const b = log.open("C:\\MUSHclient\\logs\\session.txt", true);
  assert.equal(log.write(b!, "third\n"), true);
  assert.equal(log.write(b!, ""), true);
  log.close(b!);
  assert.equal(read(storage, "logs\\session.txt"), "first line\r\nsecond line\r\nthird\r\n");

  const c = log.open("logs/session.txt", false);
  assert.equal(log.write(c!, "\xe9t\xe9\n"), true, "bytes above 0x7f pass as they are");
  log.close(c!);
  assert.equal(read(storage, "logs\\session.txt"), "\xe9t\xe9\r\n");
});

test("an open that cannot be made gives null", async () => {
  const storage = await open(new MemoryBackend());
  const log = createLogWriter(storage);
  assert.equal(log.open("no such folder\\x.txt", false), null);
  assert.equal(log.open("logs\\bad|name.txt", true), null);
});

test("a full store: the write reports false and what was there stays", async () => {
  const backend = new MemoryBackend();
  const storage = await open(backend);
  const log = createLogWriter(storage);
  const f = log.open("logs\\full.txt", false);
  assert.equal(log.write(f!, "kept\n"), true);
  backend.quotaBytes = backend.bytes();
  assert.equal(log.write(f!, "x".repeat(100_000)), false);
  log.close(f!);
  assert.match(read(storage, "logs\\full.txt"), /^kept\r\n/);
});

test("a closed log survives the store being opened again", async () => {
  const backend = new MemoryBackend();
  const first = await open(backend);
  const log = createLogWriter(first);
  const f = log.open("logs\\kept.txt", false);
  log.write(f!, "one\ntwo\n");
  log.close(f!);
  await first.shutdown();
  const again = await open(backend);
  assert.equal(read(again, "logs\\kept.txt"), "one\r\ntwo\r\n");
});
