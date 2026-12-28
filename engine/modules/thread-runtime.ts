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
// result over when `join` asks (protocol/thread.ts). The Lua state is closed
// before the block's state is set, which saves and closes the files the code
// left open.
//
// A result that cannot cross (a function, a userdata, a coroutine, a table
// holding itself or nested past 30 levels) fails the thread; llthreads2
// turns an unsupported value into a string and raises on depth.

import type { AnswerValue } from "../../protocol/ask.ts";
import { PROTOCOL_VERSION } from "../../protocol/envelope.ts";
import { STOP_SIGNAL } from "../../protocol/stop.ts";
import {
  blockCells,
  decodeValueList,
  encodeValueList,
  giveResult,
  setThreadState,
  THREAD_BLOCK,
  THREAD_COLLECT,
  THREAD_SLICE_MS,
  THREAD_STATE,
  type ThreadDoneMessage,
  type ThreadRunMessage,
  type ThreadToPage,
  type ThreadWait,
} from "../../protocol/thread.ts";
import type { VmHost, VmHostOptions, VmResult } from "../api/vm.ts";
import type { WorldReturn } from "../api/world.ts";
import { bytes, text } from "../script/bytes.ts";
import { NO_WEB, webAsk, webReturn } from "../script/functions/web.ts";
import { HOST_SIGNATURES } from "../script/host-table.ts";
import { prepareThreadState, type ReplacementModules } from "../script/preload.ts";
import { type CopyFault, copyValues, MAX_COPY_DEPTH } from "../script/thread-values.ts";
import { WindowAsker } from "../script/window-asker.ts";
import { VmDeadError } from "../vm-host/errors.ts";
import { attachWorldFunctions } from "../vm-host/world.ts";
import { SOCKET_HTTP_MODULE, SSL_HTTPS_MODULE } from "./http.ts";
import { MIME_CORE_MODULE } from "./mime.ts";
import { OPENSSL_MODULE } from "./openssl.ts";
import { SOCKET_CORE_MODULE } from "./socket.ts";
import { threadStorage } from "./thread-storage.ts";
import { INTERRUPTED_ERROR } from "./threads.ts";

/** What `require "llthreads2"` says in a thread. */
const NESTED_THREADS =
  "llthreads2 is not implemented in WebMUSH yet (a thread cannot start threads)";

/** The replacement modules of a thread's state. */
const THREAD_MODULES: ReplacementModules = {
  "socket.core": SOCKET_CORE_MODULE,
  "mime.core": MIME_CORE_MODULE,
  openssl: OPENSSL_MODULE,
  "socket.http": SOCKET_HTTP_MODULE,
  "ssl.https": SSL_HTTPS_MODULE,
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
  /** Posts a web request's ask, and the messages about it, to the page. */
  post(message: Exclude<ThreadToPage, ThreadDoneMessage>): void;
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

const WEB_SIGNATURES = HOST_SIGNATURES.filter((f) => f.name === "web_request");

/** Whether the engine has asked this thread to end. */
function interrupted(m: ThreadRunMessage): boolean {
  if (Atomics.load(blockCells(m.block), THREAD_BLOCK.INTERRUPT) !== 0) return true;
  const stop = new Int32Array(m.stop);
  const run = Atomics.load(stop, STOP_SIGNAL.RUNNING);
  return run !== 0 && Atomics.load(stop, STOP_SIGNAL.REQUEST) === run;
}

/** Gives the thread's VM `host.web_request`, which asks the page through the thread's window. */
function bindWebRequests(host: VmHost, m: ThreadRunMessage, edge: ThreadRuntimeEdge): void {
  const asker = new WindowAsker({
    window: m.answer,
    post: (message) => edge.post(message as Exclude<ThreadToPage, ThreadDoneMessage>),
    wait: (i32, index, value) => edge.wait(i32, index, value, THREAD_SLICE_MS),
    stopped: () => interrupted(m),
  });
  attachWorldFunctions(host, {
    functions: WEB_SIGNATURES,
    globals: [],
    dispatch: (_index, _state, args): WorldReturn => {
      try {
        const ask = webAsk(args[0] ?? null);
        if (typeof ask === "string") return [null, ask];
        const answer = asker.ask(ask, { plugin: null });
        if (answer.status === "stopped") return { kind: "raise", message: INTERRUPTED_ERROR };
        return answer.status === "answered" ? webReturn(answer.value) : [null, NO_WEB];
      } catch (e) {
        if (e instanceof VmDeadError) throw e;
        edge.log("error", `thread ${m.id}: host.web_request failed: ${String(e)}`);
        return { kind: "raise", message: "internal error in host.web_request" };
      }
    },
  });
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

  // An interrupt ends the thread's code, not the closing of its files.
  let closing = false;
  let host: VmHost;
  try {
    host = await edge.loadHost({
      stopSignal: m.stop,
      storage: threadStorage({
        files: m.files,
        wake: m.wake,
        wait: edge.wait,
        signal: () => edge.post({ version: PROTOCOL_VERSION, kind: "threadFiles", id: m.id }),
        stopped: () => !closing && interrupted(m),
      }),
      // MUSHclient shows a thread's print nowhere
      onOutput: (_state, line) =>
        edge.log("info", `thread ${m.id}: ${text(line).replace(/\n$/, "")}`),
    });
    bindWebRequests(host, m, edge);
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
    closing = true;
    host.closeState(state);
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
