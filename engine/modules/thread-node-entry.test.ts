// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The entry of a thread's worker in Node's tests (no tests here): what
// engine/thread-worker.ts is in a browser. `thread-testing.test.ts` starts a
// `node:worker_threads` worker whose eval string imports this file and calls
// `runInWorker` with the worker's port and the run message the page would
// have sent.

import { PROTOCOL_VERSION } from "../../protocol/envelope.ts";
import type { ThreadDoneMessage, ThreadRunMessage } from "../../protocol/thread.ts";
import { loadVmHost } from "../vm-host/host.ts";
import { runThread } from "./thread-runtime.ts";

/** The part of a worker's `parentPort` used here. */
interface Port {
  postMessage(value: unknown): void;
}

export function runInWorker(port: Port, message: ThreadRunMessage): void {
  const done = (m: ThreadDoneMessage): void => port.postMessage({ done: m });
  runThread(message, {
    loadHost: (options) => loadVmHost(options),
    wait: (i32, index, value, timeoutMs) => void Atomics.wait(i32, index, value, timeoutMs),
    done,
    post: (m) => port.postMessage({ post: m }),
    log: (level, text) => port.postMessage({ log: { level, text } }),
  }).catch((error: unknown) =>
    done({
      version: PROTOCOL_VERSION,
      kind: "threadDone",
      id: message.id,
      failure: `the thread could not be run: ${String(error)}`,
    }),
  );
}
