// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's thread workers (threads.ts) with a fake worker: one per thread,
// at most the cap at once, the rest queued in order; ended when the worker is
// done, fails, cannot be made, or the engine says so; every one ended on
// `endAll`; a thread whose worker failed is marked ended in its block, with a
// reason and a wake, so that the engine's `join` does not wait.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION as V } from "../protocol/envelope.ts";
import { decodeAnswer, takePiece } from "../protocol/answer.ts";
import { ANSWER_WINDOW } from "../protocol/ask.ts";
import { FILE_WINDOW } from "../protocol/thread-files.ts";
import { STOP_SIGNAL } from "../protocol/stop.ts";
import {
  blockCells,
  encodeValueList,
  readEndedReason,
  THREAD_BLOCK,
  THREAD_STATE,
  type ThreadRunMessage,
  type ThreadStartMessage,
} from "../protocol/thread.ts";
import {
  THREAD_CAP,
  type ThreadWorkerEvents,
  type ThreadWorkerHandle,
  ThreadWorkers,
} from "./threads.ts";
import { WebRequester } from "./web.ts";
import { readWebAnswer } from "../protocol/web.ts";

const text = (b: Uint8Array): string => new TextDecoder().decode(b);

function start(id: number): ThreadStartMessage {
  return {
    version: V,
    kind: "threadStart",
    id,
    owner: "world",
    code: new Uint8Array([id]),
    args: encodeValueList([id]),
    block: new SharedArrayBuffer(THREAD_BLOCK.BYTES),
    wake: new SharedArrayBuffer(4),
    stop: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
    answer: new SharedArrayBuffer(ANSWER_WINDOW.BYTES),
    files: new SharedArrayBuffer(FILE_WINDOW.BYTES),
    joinable: true,
  };
}

interface FakeWorker {
  readonly events: ThreadWorkerEvents;
  readonly posted: { message: ThreadRunMessage; transfer: ArrayBuffer[] }[];
  ended: boolean;
}

function rig(
  options: {
    cap?: number;
    refuse?: (n: number) => boolean;
    failPost?: boolean;
    web?: WebRequester;
  } = {},
) {
  const workers: FakeWorker[] = [];
  const log: string[] = [];
  const fileCalls: number[] = [];
  let made = 0;
  const threads = new ThreadWorkers({
    ...(options.cap === undefined ? {} : { cap: options.cap }),
    spawn: (events) => {
      if (options.refuse?.(++made)) throw new Error("no more workers");
      const w: FakeWorker = { events, posted: [], ended: false };
      workers.push(w);
      const handle: ThreadWorkerHandle = {
        post: (message, transfer) => {
          if (options.failPost) throw new Error("not cloneable");
          w.posted.push({ message, transfer });
        },
        end: () => {
          w.ended = true;
        },
      };
      return handle;
    },
    log: (level, t) => log.push(`${level}: ${t}`),
    web: () => options.web ?? null,
    later: () => {},
    files: (id) => fileCalls.push(id),
  });
  return { threads, workers, log, fileCalls };
}

const done = (id: number, failure?: string) => ({
  version: V,
  kind: "threadDone",
  id,
  ...(failure === undefined ? {} : { failure }),
});

test("a thread starts a worker, which is sent the thread, handing over its code and arguments", () => {
  const { threads, workers } = rig();
  const m = start(1);
  threads.start(m);
  assert.equal(workers.length, 1);
  assert.equal(threads.running, 1);
  const sent = workers[0]!.posted[0]!;
  assert.equal(sent.message.kind, "threadRun");
  assert.equal(sent.message.id, 1);
  assert.equal(sent.message.block, m.block);
  assert.equal(sent.message.stop, m.stop);
  assert.equal(sent.message.joinable, true);
  assert.deepEqual(sent.transfer, [m.code.buffer, m.args.buffer]);
  // the same thread started twice is one worker
  threads.start(m);
  assert.equal(workers.length, 1);
});

test("at most the cap run; the others wait in order and start as places are freed", () => {
  assert.equal(THREAD_CAP, 8);
  const { threads, workers } = rig({ cap: 2 });
  const ms = [1, 2, 3, 4, 5].map(start);
  for (const m of ms) threads.start(m);
  assert.equal(threads.running, 2);
  assert.equal(threads.queued, 3);
  // a queued thread is still queued: the page has written nothing to its block
  assert.equal(Atomics.load(blockCells(ms[2]!.block), THREAD_BLOCK.STATE), THREAD_STATE.QUEUED);
  workers[0]!.events.message(done(1));
  assert.equal(workers[0]!.ended, true);
  assert.equal(workers.length, 3);
  assert.equal(workers[2]!.posted[0]!.message.id, 3, "the next in order");
  workers[1]!.events.message(done(2));
  assert.equal(workers[3]!.posted[0]!.message.id, 4);
  assert.deepEqual([threads.running, threads.queued], [2, 1]);
  workers[2]!.events.message(done(3));
  workers[3]!.events.message(done(4));
  workers[4]!.events.message(done(5));
  assert.deepEqual([threads.running, threads.queued], [0, 0]);
  assert.ok(workers.every((w) => w.ended));
});

test("done ends the worker and leaves the thread's block alone", () => {
  const { threads, workers } = rig();
  const m = start(1);
  threads.start(m);
  Atomics.store(blockCells(m.block), THREAD_BLOCK.STATE, THREAD_STATE.FINISHED);
  workers[0]!.events.message(done(1));
  assert.equal(workers[0]!.ended, true);
  assert.equal(Atomics.load(blockCells(m.block), THREAD_BLOCK.STATE), THREAD_STATE.FINISHED);
  assert.equal(new Int32Array(m.wake)[0], 0, "no wake");
  // a message from a worker that is gone is ignored
  workers[0]!.events.message(done(1));
  assert.equal(threads.running, 0);
});

test("the engine ending a thread ends its worker, or takes it out of the queue, and marks nothing", () => {
  const { threads, workers } = rig({ cap: 1 });
  const a = start(1);
  const b = start(2);
  const c = start(3);
  for (const m of [a, b, c]) threads.start(m);
  threads.end(2);
  assert.equal(threads.queued, 1);
  threads.end(1);
  assert.equal(workers[0]!.ended, true);
  assert.equal(workers[1]!.posted[0]!.message.id, 3, "the thread that was not ended runs");
  assert.equal(Atomics.load(blockCells(a.block), THREAD_BLOCK.STATE), THREAD_STATE.QUEUED);
  assert.equal(new Int32Array(a.wake)[0], 0);
  threads.end(99);
  threads.end(1);
  assert.equal(threads.running, 1);
});

test("end all: every worker ends and the queue is dropped", () => {
  const { threads, workers } = rig({ cap: 2 });
  for (const id of [1, 2, 3, 4]) threads.start(start(id));
  threads.endAll();
  assert.ok(workers.every((w) => w.ended));
  assert.deepEqual([threads.running, threads.queued, workers.length], [0, 0, 2]);
  threads.start(start(5));
  assert.equal(workers.length, 3, "and the page is ready for more");
});

test("a worker that fails marks its thread ended with the reason and wakes the engine", () => {
  const { threads, workers, log } = rig({ cap: 1 });
  const a = start(1);
  const b = start(2);
  threads.start(a);
  threads.start(b);
  workers[0]!.events.error("out of memory");
  assert.equal(workers[0]!.ended, true);
  assert.equal(Atomics.load(blockCells(a.block), THREAD_BLOCK.STATE), THREAD_STATE.ENDED);
  assert.equal(text(readEndedReason(a.block)), "the thread's worker failed: out of memory");
  assert.equal(new Int32Array(a.wake)[0], 1, "the engine's wake cell was bumped");
  assert.match(log[0]!, /^error: thread 1: the thread's worker failed: out of memory$/);
  assert.equal(workers[1]!.posted[0]!.message.id, 2, "its place went to the next");
});

test("a worker that could not be made, or sent its thread, ends the thread the same way", () => {
  const refused = rig({ refuse: (n) => n === 1 });
  const a = start(1);
  const b = start(2);
  refused.threads.start(a);
  refused.threads.start(b);
  assert.equal(Atomics.load(blockCells(a.block), THREAD_BLOCK.STATE), THREAD_STATE.ENDED);
  assert.match(text(readEndedReason(a.block)), /could not be started: Error: no more workers/);
  assert.equal(Atomics.load(blockCells(b.block), THREAD_BLOCK.STATE), THREAD_STATE.QUEUED);
  assert.deepEqual([refused.threads.running, refused.workers.length], [1, 1]);

  const unsent = rig({ failPost: true });
  const c = start(3);
  unsent.threads.start(c);
  assert.equal(Atomics.load(blockCells(c.block), THREAD_BLOCK.STATE), THREAD_STATE.ENDED);
  assert.match(
    text(readEndedReason(c.block)),
    /could not be sent its thread: Error: not cloneable/,
  );
  assert.equal(unsent.workers[0]!.ended, true);
  assert.equal(unsent.threads.running, 0);
});

test("the engine is told of a worker that failed, so that it closes the thread's files", () => {
  const { threads, workers, fileCalls } = rig();
  const m = start(3);
  threads.start(m);
  workers[0]!.events.error("out of memory");
  assert.deepEqual(fileCalls, [3]);
  assert.equal(Atomics.load(blockCells(m.block), THREAD_BLOCK.STATE), THREAD_STATE.ENDED);

  threads.start(start(4));
  workers[1]!.events.message(done(4));
  assert.deepEqual(fileCalls, [3], "a thread that ended by itself has closed its own");
});

test("a worker that says it failed, or sends nonsense, is ended and its thread marked", () => {
  const { threads, workers } = rig();
  const a = start(1);
  const b = start(2);
  const c = start(3);
  const d = start(4);
  for (const m of [a, b, c, d]) threads.start(m);
  workers[0]!.events.message(done(1, "the thread's VM did not load: Error: no module"));
  assert.equal(text(readEndedReason(a.block)), "the thread's VM did not load: Error: no module");
  workers[1]!.events.message({ hello: 1 });
  assert.match(text(readEndedReason(b.block)), /a message the page does not know/);
  workers[2]!.events.message({ version: V, kind: "threadDone", id: "three" });
  assert.match(text(readEndedReason(c.block)), /malformed message/);
  workers[3]!.events.message(done(99));
  assert.match(text(readEndedReason(d.block)), /malformed message/);
  assert.ok(workers.every((w) => w.ended));
  assert.equal(threads.running, 0);
});

test("a thread's web request is made by the page's requester and answered in its own window", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const web = new WebRequester({
    fetch: (url, init) => {
      signals.push(init.signal);
      return url.endsWith("/hang") ? new Promise(() => {}) : Promise.resolve(new Response("ok"));
    },
    allowed: ["https://api.github.com/"],
    timer: () => () => {},
  });
  const { threads, workers, log } = rig({ web });
  const m = start(4);
  threads.start(m);
  const ask = (id: number, url: string) => ({
    version: V,
    kind: "ask",
    id,
    from: { plugin: null },
    request: {
      type: "web",
      url,
      method: "GET",
      headers: [],
      body: null,
      timeoutMs: 1000,
      redirect: true,
    },
  });
  workers[0]!.events.message(ask(1, "https://api.github.com/x"));
  workers[0]!.events.message({ version: V, kind: "paused", ask: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const piece = takePiece(m.answer);
  assert.equal(piece?.ask, 1);
  const r = readWebAnswer(decodeAnswer(piece?.bytes ?? new Uint8Array()));
  assert.ok(r?.ok);
  assert.equal(text(r.body), "ok");
  workers[0]!.events.message({ version: V, kind: "resumed", ask: 1, status: "answered" });

  workers[0]!.events.message(ask(2, "https://api.github.com/hang"));
  assert.equal(web.inFlight, 1);
  threads.end(4);
  assert.equal(web.inFlight, 0);
  assert.equal(signals[1]?.aborted, true);
  assert.deepEqual(log, []);

  const n = start(5);
  threads.start(n);
  workers[1]!.events.message({ ...ask(1, "x"), request: { type: "clipboard" } });
  assert.equal(workers[1]!.ended, true);
  assert.match(text(readEndedReason(n.block)), /asked for a clipboard/);
});

test("a thread's waiting file call is passed to the engine, by the thread's own number", () => {
  const { threads, workers, fileCalls, log } = rig();
  threads.start(start(7));
  workers[0]!.events.message({ version: V, kind: "threadFiles", id: 7 });
  workers[0]!.events.message({ version: V, kind: "threadFiles", id: 99 });
  assert.deepEqual(fileCalls, [7, 7]);
  assert.equal(workers[0]!.ended, false);
  assert.deepEqual(log, []);
});
