// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What a thread's worker does: the child side of `llthreads2`. Nothing here
// touches a browser: the worker's edge (engine/thread-worker.ts) gives it a
// way to load a VM, to sleep on shared memory, to say it is done and to log.
//
// A run loads a VM with the thread's stop signal, no world functions and a
// store that refuses every file call; makes one plain state with the module
// search paths and the replacement modules for the DLLs an install ships;
// runs the code as llthreads2 does; sets the block's state, and hands the
// result over when `join` asks (protocol/thread.ts).
//
// A result that cannot cross (a function, a userdata, a coroutine, a table
// holding itself or nested past 30 levels) fails the thread; llthreads2
// turns an unsupported value into a string and raises on depth.

import type { AnswerValue } from "../../protocol/ask.ts";
import { PROTOCOL_VERSION } from "../../protocol/envelope.ts";
import {
  blockCells,
  decodeValueList,
  encodeValueList,
  giveResult,
  setThreadState,
  THREAD_BLOCK,
  THREAD_COLLECT,
  THREAD_STATE,
  type ThreadDoneMessage,
  type ThreadRunMessage,
  type ThreadWait,
} from "../../protocol/thread.ts";
import type { VmHost, VmHostOptions, VmResult } from "../api/vm.ts";
import { bytes, text } from "../script/bytes.ts";
import { prepareThreadState, type ReplacementModules } from "../script/preload.ts";
import { type CopyFault, copyValues, MAX_COPY_DEPTH } from "../script/thread-values.ts";
import { VmDeadError } from "../vm-host/errors.ts";
import { MIME_CORE_MODULE } from "./mime.ts";
import { OPENSSL_MODULE } from "./openssl.ts";
import { SOCKET_CORE_MODULE } from "./socket.ts";
import { refusingStorage } from "./thread-storage.ts";
import { INTERRUPTED_ERROR } from "./threads.ts";

/** What `require "llthreads2"` says in a thread. */
const NESTED_THREADS =
  "llthreads2 is not implemented in WebMUSH yet (a thread cannot start threads)";

/** The replacement modules of a thread's state. */
const THREAD_MODULES: ReplacementModules = {
  "socket.core": SOCKET_CORE_MODULE,
  "mime.core": MIME_CORE_MODULE,
  openssl: OPENSSL_MODULE,
  llthreads2: { source: `error(${JSON.stringify(NESTED_THREADS)}, 0)` },
};

// Removes itself from the globals, so that the thread's code sees none of
// WebMUSH's names, and calls the chunk last, so that a traceback names only
// the chunk's frames.
const START_NAME = "__llthreads2_start";
const START_SOURCE = `function ${START_NAME} (code, ...)
  ${START_NAME} = nil
  local f, err = loadstring(code, code)
  if not f then error(err, 0) end
  return f(...)
end`;

/** What the runtime needs from the worker it runs in. */
export interface ThreadRuntimeEdge {
  loadHost(options: VmHostOptions): Promise<VmHost>;
  readonly wait: ThreadWait;
  /** Tells the page this thread's worker may end. */
  done(message: ThreadDoneMessage): void;
  /** The worker's log: what the thread printed, and its error. */
  log(level: "info" | "error", text: string): void;
}

function resultFaultMessage(fault: CopyFault): string {
  if (fault.reason === "depth") {
    return `Hit maximum copy depth (${MAX_COPY_DEPTH + 1} > ${MAX_COPY_DEPTH}).`;
  }
  if (fault.reason === "cycle") return "a table that contains itself cannot be copied";
  return `function/userdata/thread types un-supported. (a result of type ${fault.what})`;
}

/** How the code ended: the values it returned, or its error message. */
type Outcome = { readonly values: readonly AnswerValue[] } | { readonly error: Uint8Array };

const failure = (message: string): Outcome => ({ error: bytes(message) });

function outcomeOf(r: VmResult): Outcome {
  switch (r.kind) {
    case "ok": {
      const copied = copyValues(r.values);
      return copied.ok ? { values: copied.values } : failure(resultFaultMessage(copied.fault));
    }
    case "error":
      // llthreads2's traceback handler joins the two with a newline
      return {
        error: r.traceback === null ? r.message : bytes(`${text(r.message)}\n${text(r.traceback)}`),
      };
    case "syntax":
      return { error: r.message };
    case "memory":
      return failure("not enough memory");
    case "handler":
      return failure("error in error handling");
    case "stopped":
      return failure(INTERRUPTED_ERROR);
  }
}

/**
 * Runs one thread to its end. Resolves when the worker may end; rejects only
 * for a fault in WebMUSH.
 */
export async function runThread(m: ThreadRunMessage, edge: ThreadRuntimeEdge): Promise<void> {
  const cells = blockCells(m.block);
  const done = (failure?: string): void =>
    edge.done({
      version: PROTOCOL_VERSION,
      kind: "threadDone",
      id: m.id,
      ...(failure === undefined ? {} : { failure }),
    });

  let host: VmHost;
  try {
    host = await edge.loadHost({
      stopSignal: m.stop,
      storage: refusingStorage(),
      // MUSHclient shows a thread's print nowhere
      onOutput: (_state, line) =>
        edge.log("info", `thread ${m.id}: ${text(line).replace(/\n$/, "")}`),
    });
  } catch (e) {
    done(`the thread's VM did not load: ${String(e)}`);
    return;
  }

  let outcome: Outcome;
  try {
    const state = host.createState(`thread ${m.id}`, { plain: true });
    prepareThreadState(host, state, THREAD_MODULES);
    const helper = host.run(state, bytes(START_SOURCE), bytes("=llthreads2"));
    if (helper.kind !== "ok") throw new Error(`the thread's start-up code failed (${helper.kind})`);
    setThreadState(m.block, m.wake, THREAD_STATE.RUNNING);
    if (Atomics.load(cells, THREAD_BLOCK.INTERRUPT) !== 0) {
      outcome = failure(INTERRUPTED_ERROR);
    } else {
      const r = host.call(state, bytes(START_NAME), [m.code, ...decodeValueList(m.args)]);
      outcome =
        r.kind === "missing" ? failure("the thread's start-up code is missing") : outcomeOf(r);
    }
  } catch (e) {
    if (!(e instanceof VmDeadError)) {
      done(`the thread could not be run: ${String(e)}`);
      return;
    }
    outcome = failure(`the thread's Lua VM died: ${e.report.description}`);
  }

  const error = "error" in outcome ? outcome.error : null;
  // llthreads2 always logs a child's error
  if (error !== null) edge.log("error", `Error from thread: ${text(error)}`);
  setThreadState(m.block, m.wake, error === null ? THREAD_STATE.FINISHED : THREAD_STATE.FAILED);
  if (m.joinable) {
    // Wait for `join`; the page ends this worker if the engine never asks.
    for (;;) {
      const asked = Atomics.load(cells, THREAD_BLOCK.COLLECT);
      if (asked === THREAD_COLLECT.SEND) break;
      edge.wait(cells, THREAD_BLOCK.COLLECT, asked);
    }
    const result = "values" in outcome ? outcome.values : [outcome.error];
    giveResult(m.block, encodeValueList(result), edge.wait);
  }
  done();
}
