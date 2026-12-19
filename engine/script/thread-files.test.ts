// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { FILE_OP, FILE_STATE, FILE_WINDOW, fileWindow } from "../../protocol/thread-files.ts";
import type { Storage } from "../api/storage.ts";
import { threadStorage } from "../modules/thread-storage.ts";
import { bytes, err, memoryStore, str } from "../storage/support.test.ts";
import { ThreadFileCalls } from "./thread-files.ts";

const I = "C:\\MUSHclient\\";
const errno = (r: unknown): number => err(r).errno;

async function rig(stopped = false) {
  const { store } = await memoryStore([]);
  const files = new SharedArrayBuffer(FILE_WINDOW.BYTES);
  const faults: unknown[] = [];
  const calls = new ThreadFileCalls(store, files, (e) => faults.push(e));
  let signals = 0;
  let serving = true;
  const thread: Storage = threadStorage({
    files,
    wake: new SharedArrayBuffer(4),
    wait: () => {
      if (serving) calls.serve();
    },
    signal: () => {
      signals++;
    },
    stopped: () => stopped,
  });
  return {
    store,
    files,
    calls,
    thread,
    faults,
    signals: () => signals,
    leaveWaiting() {
      serving = false;
    },
  };
}

test("each file call gives the thread what the store gives, errors included", async () => {
  const r = await rig();
  const t = r.thread;
  assert.equal(t.mkdir(`${I}d`), undefined);
  assert.equal(errno(t.mkdir(`${I}d`)), 17);
  const f = t.open(`${I}d\\a.txt`, "w+b") as number;
  assert.equal(t.write(f, bytes("hello world")), 11);
  assert.equal(t.seek(f, 6, "set"), 6);
  const into = new Uint8Array(16);
  assert.equal(t.read(f, into), 5);
  assert.equal(str(into.subarray(0, 5)), "world");
  assert.equal(t.tell(f), 11);
  assert.equal(t.unread(f, 2), 9);
  assert.equal(t.flush(f), undefined);
  assert.equal(t.close(f), undefined);
  assert.equal(errno(t.close(f)), 9);
  assert.deepEqual(t.stat(`${I}d\\a.txt`), r.store.stat(`${I}d\\a.txt`));
  assert.deepEqual(t.readdir(`${I}d\\*`), r.store.readdir(`${I}d\\*`));
  assert.equal(t.rename(`${I}d\\a.txt`, `${I}d\\b.txt`), undefined);
  assert.equal(errno(t.open(`${I}d\\a.txt`, "r")), 2);
  assert.equal(t.remove(`${I}d\\b.txt`), undefined);
  assert.equal(errno(t.open(`${I}d\\Ā.txt`, "w")), 22);
  assert.deepEqual(r.faults, []);
});

test("a listing larger than the window comes back whole", async () => {
  const r = await rig();
  r.store.mkdir(`${I}many`);
  for (let i = 0; i < 1500; i++) {
    r.store.writeFile(`${I}many\\${"n".repeat(60)}${i}.txt`, new Uint8Array(0));
  }
  assert.deepEqual(r.thread.readdir(`${I}many\\*`), r.store.readdir(`${I}many\\*`));
});

test("a thread may not use a file it did not open, nor the store's other operations", async () => {
  const r = await rig();
  const engines = r.store.open(`${I}engine.txt`, "w") as number;
  const into = new Uint8Array(4);
  assert.equal(errno(r.thread.read(engines, into)), 9);
  assert.equal(errno(r.thread.write(engines, into)), 9);
  assert.equal(errno(r.thread.close(engines)), 9);
  assert.equal(errno(r.thread.readFile(`${I}engine.txt`)), 5);
  assert.equal(errno(r.thread.writeFile(`${I}x.txt`, into)), 5);
  assert.equal(errno(r.thread.rmdir(`${I}d`)), 5);
  assert.equal(
    errno(
      r.thread.sqlite.open(`${I}x.db`, {
        readWrite: true,
        create: true,
        exclusive: false,
        deleteOnClose: false,
      }),
    ),
    5,
  );
  assert.equal(r.signals(), 3);
});

test("a call with lengths outside the window is refused as invalid", async () => {
  const r = await rig();
  const w = fileWindow(r.files);
  for (const [op, a, length] of [
    [FILE_OP.open, 1e18, 4],
    [FILE_OP.open, Number.NaN, 4],
    [FILE_OP.stat, 0, -5],
    [FILE_OP.rename, 70_000, 70_001],
    [FILE_OP.more, 0, 0],
    [999, 0, 0],
  ] as const) {
    w.f64.fill(0);
    w.f64[0] = a;
    Atomics.store(w.i32, FILE_WINDOW.OP, op);
    Atomics.store(w.i32, FILE_WINDOW.LEN, length);
    Atomics.store(w.i32, FILE_WINDOW.STATE, FILE_STATE.REQUEST);
    assert.equal(r.calls.serve(), true);
    const result = Atomics.load(w.i32, FILE_WINDOW.RESULT);
    assert.ok(result === -22 || result === -9, `operation ${op} answered ${result}`);
    Atomics.store(w.i32, FILE_WINDOW.STATE, FILE_STATE.IDLE);
  }
  assert.deepEqual(r.faults, []);
});

test("ending a thread's file access closes what it left open and fails its later calls", async () => {
  const r = await rig();
  const f = r.thread.open(`${I}left.txt`, "w") as number;
  const tmp = r.thread.sqlite.open(null, {
    readWrite: true,
    create: true,
    exclusive: false,
    deleteOnClose: true,
  }) as number;
  assert.equal(typeof tmp, "number");
  assert.equal(errno(r.store.remove(`${I}left.txt`)), 13);
  r.calls.end();
  assert.equal(r.store.remove(`${I}left.txt`), undefined);
  assert.equal(errno(r.thread.write(f, bytes("late"))), 5);
  assert.equal(errno(r.thread.open(`${I}late.txt`, "w")), 5);
  assert.equal(errno(r.store.stat(`${I}late.txt`)), 2);
  assert.equal(r.calls.serve(), false);
});

test("a thread asked to end gives up a call the engine has not taken", async () => {
  const r = await rig(true);
  r.leaveWaiting();
  assert.equal(errno(r.thread.mkdir(`${I}never`)), 5);
  assert.equal(Atomics.load(fileWindow(r.files).i32, FILE_WINDOW.STATE), FILE_STATE.IDLE);
  assert.equal(r.calls.serve(), false);
  assert.equal(errno(r.store.stat(`${I}never`)), 2);
});

test("the thread signals once until the engine has looked", async () => {
  const r = await rig();
  r.thread.stat(I);
  r.thread.stat(I);
  assert.equal(r.signals(), 2);
  const w = fileWindow(r.files);
  Atomics.store(w.i32, FILE_WINDOW.SIGNALLED, 1);
  r.thread.stat(I);
  assert.equal(r.signals(), 2);
});
