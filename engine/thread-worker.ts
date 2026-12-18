// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A thread's worker: the browser's side of `llthreads2`'s child. The page
// starts this file as a module worker, once per thread, and sends it one
// message, `threadRun` (protocol/thread.ts), and hears back `threadDone` and
// the asks of the thread's web requests. The work is
// modules/thread-runtime.ts; this file only wires the worker's message event
// to it.
//
// An error the worker cannot handle is reported in `threadDone`, never
// thrown: the page marks the thread ended with the text, so that a `join`
// does not wait for a result that will not come.

import { isEnvelope, PROTOCOL_VERSION } from "../protocol/envelope.ts";
import * as s from "../protocol/schema.ts";
import {
  type ThreadDoneMessage,
  type ThreadRunMessage,
  threadRunSchema,
} from "../protocol/thread.ts";
import { runThread } from "./modules/thread-runtime.ts";
import { loadVmHost } from "./vm-host/host.ts";

interface WorkerScope {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (e: MessageEvent) => void): void;
}

const scope = globalThis as unknown as WorkerScope;
let started = false;

scope.addEventListener("message", (e: MessageEvent) => {
  const value: unknown = e.data;
  const post = (m: ThreadDoneMessage): void => scope.postMessage(m);
  const id = (value as { id?: unknown } | null)?.id;
  const refuse = (failure: string): void =>
    post({
      version: PROTOCOL_VERSION,
      kind: "threadDone",
      id: typeof id === "number" ? id : -1,
      failure,
    });
  if (started) return refuse("the worker was sent a second thread to run");
  if (!isEnvelope(value) || value.kind !== "threadRun") {
    return refuse("the worker was sent something that is not a thread to run");
  }
  const problems = s.check(threadRunSchema, value);
  if (problems.length > 0) return refuse(`the thread to run is malformed: ${problems.join("; ")}`);
  started = true;
  runThread(value as ThreadRunMessage, {
    loadHost: loadVmHost,
    wait: (i32, index, value, timeoutMs) => void Atomics.wait(i32, index, value, timeoutMs),
    done: post,
    post: (m) => scope.postMessage(m),
    log: (level, text) => (level === "error" ? console.error(text) : console.log(text)),
  }).catch((error: unknown) => refuse(`the thread could not be run: ${String(error)}`));
});
