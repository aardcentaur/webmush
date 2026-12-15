// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Limits. 32 creations in one run succeed; the next
// fails with "No space left on device"; a full store fails writes cleanly.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isError } from "./errors.ts";
import { MemoryBackend } from "./memory-backend.ts";
import { Store } from "./store.ts";
import { err, memoryStore, ok, read, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";

function createUntilFull(store: Store, folder: string): number {
  for (let i = 0; ; i++) {
    const f = store.open(`${folder}\\f${i}.txt`, "w");
    if (typeof f !== "number") {
      assert.equal(f.errno, 28);
      assert.equal(f.message, "No space left on device");
      return i;
    }
    ok(store.close(f));
  }
}

test("at least 32 files can be created in one run with the default room; then ENOSPC 28", async () => {
  const { store } = await memoryStore();
  // in a folder of the install layout, which costs folders of its own the first time
  ok(store.mkdir(L + "logs\\run"));
  const made = createUntilFull(store, L + "logs\\run");
  assert.ok(store.roomForNewFiles() === 0);
  assert.equal(err(store.mkdir(L + "logs\\more")).errno, 28);
  assert.ok(made >= 32, `only ${made}`);
});

test("exactly the prepared room: 32 creations succeed and the 33rd fails", async () => {
  const { store } = await memoryStore([], { poolTarget: 35 });
  // three backend files: the player's copies of MUSHclient\ and logs\, then here\
  ok(store.mkdir(L + "logs\\here"));
  assert.equal(store.roomForNewFiles(), 32);
  assert.equal(createUntilFull(store, L + "logs\\here"), 32);
});

test("room comes back between runs, and prepare() makes room for a known burst", async () => {
  const { store } = await memoryStore([], { poolTarget: 40 });
  createUntilFull(store, L + "logs");
  // the worker returns to its event loop: the store tops up by itself
  await new Promise((r) => setTimeout(r, 0));
  await store.prepare(0);
  assert.equal(store.roomForNewFiles(), 40);
  ok(await store.prepare(100));
  assert.ok(store.roomForNewFiles() >= 100);
  for (let i = 0; i < 100; i++) write(store, `${L}logs\\burst${i}.txt`, "x");
  assert.equal(read(store, `${L}logs\\burst99.txt`), "x");
});

test("a full store: a write fails with ENOSPC and nothing already stored is damaged", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore([], { poolTarget: 8 }, backend);
  write(store, L + "logs\\kept.txt", "kept");
  const f = ok(store.open(L + "logs\\big.bin", "wb"));
  backend.quotaBytes = backend.bytes() + 10_000;
  ok(store.write(f, new Uint8Array(6000)));
  const e = err(store.write(f, new Uint8Array(6000)));
  assert.equal(e.errno, 28);
  assert.equal(e.message, "No space left on device");
  ok(store.close(f));
  assert.equal(ok(store.stat(L + "logs\\big.bin")).size, 6000);
  assert.equal(read(store, L + "logs\\kept.txt"), "kept");
  // a spare slot already holds its header, so a new empty file can still be
  // made, as on a full Windows disk; its data is refused
  const room = store.roomForNewFiles();
  backend.quotaBytes = backend.bytes();
  const g = ok(store.open(L + "logs\\new.txt", "w"));
  assert.equal(err(store.write(g, new Uint8Array(10))).errno, 28);
  ok(store.close(g));
  assert.equal(ok(store.stat(L + "logs\\new.txt")).size, 0);
  assert.equal(store.roomForNewFiles(), room - 1);
  // a whole-file save of a new file is one creation, its bytes before its
  // header: refused for the quota, it leaves no file
  assert.equal(err(store.writeFile(L + "logs\\other.txt", new Uint8Array(10))).errno, 28);
  assert.ok(isError(store.stat(L + "logs\\other.txt")));
  await store.shutdown();
  const again = await Store.open(backend, [], { poolTarget: 0 });
  assert.equal(read(again, L + "logs\\kept.txt"), "kept");
  assert.equal(ok(again.stat(L + "logs\\big.bin")).size, 6000);
});

test("a background top-up that fails is recorded, not thrown", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore([], { poolTarget: 4 }, backend);
  backend.create = () =>
    Promise.reject(Object.assign(new Error("full"), { name: "QuotaExceededError" }));
  write(store, L + "a.txt", "a");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(store.lastTopUpError?.errno, 28);
  assert.equal(read(store, L + "a.txt"), "a");
});
