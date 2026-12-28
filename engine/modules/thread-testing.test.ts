// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A page for the thread tests (no tests here): it plays the page's part of
// `llthreads2` in Node. The engine's thread manager posts `threadStart` and
// `threadEnd` to it; for each start it makes a `node:worker_threads` worker
// that runs the real thread runtime (thread-runtime.ts, through
// thread-node-entry.test.ts) on a VM of its own, as the browser's thread
// worker does, with the same cap and queue as the page's (the page's own is
// ui/threads.ts, tested there with a fake worker). It answers a thread's web
// requests from `web`, in one piece. Every worker is ended by `close`, so
// that `node --test` exits.

import { Worker } from "node:worker_threads";
import { encodeAnswer } from "../../protocol/answer.ts";
import { ANSWER_STATUS, ANSWER_WINDOW, type AskStatus, type WebAsk } from "../../protocol/ask.ts";
import {
  endThread,
  runMessageFor,
  type ThreadDoneMessage,
  type ThreadStartMessage,
  type ThreadToPage,
} from "../../protocol/thread.ts";
import { webAnswer, type WebResult } from "../../protocol/web.ts";
import type { Storage } from "../api/storage.ts";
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
  /** The messages threads posted about their web requests, in order. */
  readonly posted: Exclude<ThreadToPage, ThreadDoneMessage>[];
  /** Gives threads file access: their file calls are answered from this store. */
  serveFrom(storage: Storage): void;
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
  /** Answers a thread's web request; null leaves it waiting. */
  readonly web?: (ask: WebAsk) => WebResult | null;
}

/** Writes a whole answer into a thread's answer window as one piece. */
function answerInWindow(
  window: SharedArrayBuffer,
  ask: number,
  status: AskStatus,
  value: Uint8Array,
): void {
  const W = ANSWER_WINDOW;
  if (value.length > W.DATA_BYTES) throw new RangeError("the test page answers in one piece");
  const h = new Int32Array(window, 0, W.HEADER_BYTES / 4);
  new Uint8Array(window, W.HEADER_BYTES, value.length).set(value);
  Atomics.store(h, W.ASK, ask);
  Atomics.store(h, W.STATUS, ANSWER_STATUS[status]);
  Atomics.store(h, W.TOTAL, value.length);
  Atomics.store(h, W.OFFSET, 0);
  Atomics.store(h, W.LENGTH, value.length);
  Atomics.store(h, W.SIGNAL, W.SIGNAL_READY);
  Atomics.notify(h, W.SIGNAL);
}

export function threadPage(options: ThreadPageOptions = {}): ThreadPage {
  const cap = options.cap ?? 8;
  const starts: ThreadStartMessage[] = [];
  const ends: number[] = [];
  const logs: string[] = [];
  const posted: Exclude<ThreadToPage, ThreadDoneMessage>[] = [];
  const live = new Map<number, Worker>();
  const waiting: ThreadStartMessage[] = [];
  let ids = 0;
  let storage: Storage | undefined;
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
      (v: {
        done?: ThreadDoneMessage;
        log?: { level: string; text: string };
        post?: Exclude<ThreadToPage, ThreadDoneMessage>;
      }) => {
        if (v.log !== undefined) logs.push(`${v.log.level}: ${v.log.text}`);
        if (v.post?.kind === "threadFiles") manager.serveFiles();
        else if (v.post !== undefined) {
          posted.push(v.post);
          if (v.post.kind === "ask" && v.post.request.type === "web") {
            const r = options.web?.(v.post.request) ?? null;
            if (r !== null)
              answerInWindow(m.answer, v.post.id, "answered", encodeAnswer(webAnswer(r)));
          }
        }
        if (v.done === undefined) return;
        if (v.done.failure !== undefined) fail(m, v.done.failure);
        else finish(m.id);
      },
    );
    worker.on("error", (e) => {
      fail(m, `the thread's worker failed: ${String(e)}`);
    });
  };

  const fail = (m: ThreadStartMessage, reason: string): void => {
    endThread(m.block, m.wake, new TextEncoder().encode(reason));
    finish(m.id);
    manager.serveFiles();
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
    get storage() {
      return storage;
    },
    fault: (e) => logs.push(`fault: ${String(e)}`),
  });

  return {
    manager,
    serveFrom: (s) => {
      storage = s;
    },
    starts,
    ends,
    logs,
    posted,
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
