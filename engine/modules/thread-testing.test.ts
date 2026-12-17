// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A page for the thread tests (no tests here): it plays the page's part of
// `llthreads2` in Node. The engine's thread manager posts `threadStart` and
// `threadEnd` to it; for each start it makes a `node:worker_threads` worker
// that runs the real thread runtime (thread-runtime.ts, through
// thread-node-entry.test.ts) on a VM of its own, as the browser's thread
// worker does, with the same cap and queue as the page's (the page's own is
// ui/threads.ts, tested there with a fake worker). Every worker is ended by
// `close`, so that `node --test` exits.

import { Worker } from "node:worker_threads";
import {
  endThread,
  runMessageFor,
  type ThreadDoneMessage,
  type ThreadStartMessage,
} from "../../protocol/thread.ts";
import { ThreadManager } from "../script/thread-manager.ts";

const ENTRY = new URL("./thread-node-entry.test.ts", import.meta.url).href;

/** What the thread test page has seen. */
export interface ThreadPage {
  readonly manager: ThreadManager;
  /** Every `threadStart` the engine posted, in order. */
  readonly starts: ThreadStartMessage[];
  /** The ids of every `threadEnd` the engine posted. */
  readonly ends: number[];
  /** What threads printed and logged, in order: `info: ...` or `error: ...`. */
  readonly logs: string[];
  /** Workers running now. */
  running(): number;
  /** Ends every worker. */
  close(): Promise<void>;
}

export interface ThreadPageOptions {
  /** Workers at once (default 8, as the page's). */
  readonly cap?: number;
  /** Without shared memory: the manager says threads are not supported. */
  readonly shared?: boolean;
}

export function threadPage(options: ThreadPageOptions = {}): ThreadPage {
  const cap = options.cap ?? 8;
  const starts: ThreadStartMessage[] = [];
  const ends: number[] = [];
  const logs: string[] = [];
  const live = new Map<number, Worker>();
  const waiting: ThreadStartMessage[] = [];
  let ids = 0;
  const closed = new Set<number>();

  const startWorker = (m: ThreadStartMessage): void => {
    const worker = new Worker(
      `const { parentPort, workerData } = require("node:worker_threads");
       import(workerData.entry).then((m) => m.runInWorker(parentPort, workerData.message));`,
      { eval: true, workerData: { entry: ENTRY, message: runMessageFor(m) } },
    );
    live.set(m.id, worker);
    worker.on(
      "message",
      (v: { done?: ThreadDoneMessage; log?: { level: string; text: string } }) => {
        if (v.log !== undefined) logs.push(`${v.log.level}: ${v.log.text}`);
        if (v.done === undefined) return;
        if (v.done.failure !== undefined)
          endThread(m.block, m.wake, new TextEncoder().encode(v.done.failure));
        finish(m.id);
      },
    );
    worker.on("error", (e) => {
      endThread(
        m.block,
        m.wake,
        new TextEncoder().encode(`the thread's worker failed: ${String(e)}`),
      );
      finish(m.id);
    });
  };

  const finish = (id: number): void => {
    const worker = live.get(id);
    if (worker === undefined) return;
    live.delete(id);
    void worker.terminate();
    const next = waiting.shift();
    if (next !== undefined) startWorker(next);
  };

  const manager = new ThreadManager({
    shared: options.shared !== false,
    nextId: () => ++ids,
    start: (m) => {
      starts.push(m);
      if (live.size < cap) startWorker(m);
      else waiting.push(m);
    },
    end: (id) => {
      ends.push(id);
      closed.add(id);
      const queued = waiting.findIndex((m) => m.id === id);
      if (queued >= 0) waiting.splice(queued, 1);
      finish(id);
    },
    wait: (i32, index, value, timeoutMs) => void Atomics.wait(i32, index, value, timeoutMs),
    now: () => performance.now(),
  });

  return {
    manager,
    starts,
    ends,
    logs,
    running: () => live.size,
    async close() {
      waiting.length = 0;
      await Promise.all([...live.values()].map((w) => w.terminate()));
      live.clear();
    },
  };
}

/** Runs `body` with a thread page, and ends every worker afterwards, whatever happens. */
export async function withThreads<T>(
  body: (page: ThreadPage) => Promise<T>,
  options: ThreadPageOptions = {},
): Promise<T> {
  const page = threadPage(options);
  try {
    return await body(page);
  } finally {
    await page.close();
  }
}
