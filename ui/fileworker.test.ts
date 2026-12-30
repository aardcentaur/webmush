// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Starting the file worker (fileworker.ts) with a fake worker and a timer the
// test fires: ready, every way of not getting ready, failing later, and the
// two cases in which nothing is started.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PROTOCOL_VERSION as V } from "../protocol/envelope.ts";
import { FILE_BLOCK, FILE_BLOCK_STATE, fileBlock } from "../protocol/file-block.ts";
import type { FileServeMessage } from "../protocol/file-worker.ts";
import {
  FILE_WORKER_READY_MS,
  type FileWorkerEvents,
  startFileWorker,
  type StorageMode,
  storageMode,
} from "./fileworker.ts";

function rig(
  o: { mode?: StorageMode; isolated?: boolean; refuse?: boolean; failPost?: boolean } = {},
) {
  const log: string[] = [];
  const posted: FileServeMessage[] = [];
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  const workers: { events: FileWorkerEvents; ended: boolean }[] = [];
  const started = startFileWorker({
    mode: o.mode ?? "file-worker",
    isolated: o.isolated ?? true,
    spawn: (events) => {
      if (o.refuse) throw new Error("no more workers");
      const w = { events, ended: false };
      workers.push(w);
      return {
        post: (m) => {
          if (o.failPost) throw new Error("not cloneable");
          posted.push(m);
        },
        end: () => {
          w.ended = true;
        },
      };
    },
    timer: (run, ms) => {
      const t = { run, ms, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    log: (level, text) => log.push(`${level}: ${text}`),
  });
  return { started, log, posted, timers, workers };
}

const ready = { version: V, kind: "fileReady" };
const stateOf = (b: SharedArrayBuffer): number => Atomics.load(fileBlock(b).i32, FILE_BLOCK.STATE);

test("the storage mode: fast only when the page says so", () => {
  assert.equal(storageMode("fast"), "fast");
  assert.equal(storageMode("file-worker"), "file-worker");
  assert.equal(storageMode(""), "file-worker");
  assert.equal(storageMode("Fast?"), "file-worker");
  assert.match(
    readFileSync("ui/index.html", "utf8"),
    /<meta name="webmush-storage" content="file-worker">/,
  );
});

test("ready: the block the worker was sent is the engine's", async () => {
  const r = rig();
  let settled = false;
  void r.started.then(() => {
    settled = true;
  });
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(settled, false, "the page waits for the worker");
  assert.equal(r.posted[0]?.kind, "fileServe");
  assert.equal(r.posted[0].block.byteLength, FILE_BLOCK.BYTES);
  r.workers[0]!.events.message(ready);
  const block = await r.started;
  assert.equal(block, r.posted[0].block);
  assert.equal(stateOf(block!), FILE_BLOCK_STATE.IDLE);
  assert.equal(r.timers[0]!.cancelled, true);
  assert.equal(r.workers[0]!.ended, false);
  assert.deepEqual(r.log, []);
});

test("a worker that does not get ready: a warning says why, and the engine gets no block", async () => {
  const cases: [string, Parameters<typeof rig>[0], (r: ReturnType<typeof rig>) => void, RegExp][] =
    [
      [
        "it says so",
        {},
        (r) => r.workers[0]!.events.message({ version: V, kind: "fileFailed", reason: "no files" }),
        /: no files\. The engine opens its files itself\.$/,
      ],
      ["an error event", {}, (r) => r.workers[0]!.events.error("404"), /: 404\./],
      ["silence", {}, (r) => r.timers[0]!.run(), /nothing within 10 seconds/],
      ["another version", {}, (r) => r.workers[0]!.events.message({ kind: "x" }), /does not know/],
      ["no worker", { refuse: true }, () => {}, /no more workers/],
      ["no message", { failPost: true }, () => {}, /not cloneable/],
    ];
  for (const [name, options, act, why] of cases) {
    const r = rig(options);
    act(r);
    assert.equal(await r.started, null, name);
    assert.equal(r.log.length, 1, name);
    assert.match(r.log[0]!, /^warning: the file worker did not start: /, name);
    assert.match(r.log[0]!, why, name);
    assert.ok(
      r.workers.every((w) => w.ended),
      name,
    );
    // what comes afterwards changes nothing
    r.workers[0]?.events.message(ready);
    r.workers[0]?.events.error("again");
    assert.equal(r.log.length, 1, name);
  }
  assert.equal(FILE_WORKER_READY_MS, 10_000);
});

test("a worker that fails after it was ready: the block is closed and an error logged, once", async () => {
  for (const act of [
    (e: FileWorkerEvents) => e.error("out of memory"),
    (e: FileWorkerEvents) => e.message({ version: V, kind: "fileFailed", reason: "out of memory" }),
  ]) {
    const r = rig();
    r.workers[0]!.events.message(ready);
    const block = await r.started;
    act(r.workers[0]!.events);
    r.workers[0]!.events.error("again");
    assert.equal(stateOf(block!), FILE_BLOCK_STATE.CLOSED);
    assert.equal(r.workers[0]!.ended, true);
    assert.equal(r.log.length, 1);
    assert.match(r.log[0]!, /^error: the file worker failed: out of memory\./);
  }
});

test("fast mode, or no shared memory: nothing is started and nothing is logged", async () => {
  for (const o of [{ mode: "fast" as const }, { isolated: false }]) {
    const r = rig(o);
    assert.equal(await r.started, null);
    assert.deepEqual([r.workers, r.timers, r.posted, r.log], [[], [], [], []]);
  }
});
