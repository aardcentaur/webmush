// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The private host functions the `llthreads2` module calls
// (engine/modules/threads.ts). Each does one thing to the session's thread
// manager (thread-manager.ts) and hands back plain values; every message a
// script sees is chosen by the module's Lua.
//
// A thread number the manager does not hold (an object whose thread ended
// with its state) is treated as a thread that cannot be asked.

import type { WorldArg, WorldContext, WorldReturn } from "../../api/world.ts";
import { THREAD_FAILURES, type ThreadManager } from "../thread-manager.ts";
import { ctx, done, type Registry } from "./common.ts";

const NOT_THERE = THREAD_FAILURES.unsupported;

const threadsOf = (c: WorldContext): ThreadManager | null => ctx(c).s.threads;

const idOf = (a: WorldArg): number => (typeof a === "number" ? a : -1);

export const THREAD_FUNCTIONS: Registry = {
  "host.thread_supported": done((c) => threadsOf(c)?.supported === true),

  // (code, ...) -> id | nil, message
  "host.thread_new": done((c, a): WorldReturn => {
    const threads = threadsOf(c);
    const code = a[0];
    if (threads?.supported !== true || !(code instanceof Uint8Array)) return [null, NOT_THERE];
    const made = threads.create(c.owner, code, a.slice(1) as never);
    return "error" in made ? [null, made.error] : made.id;
  }),

  // (id, detached, joinable) -> true | nil, message
  "host.thread_start": done((c, a): WorldReturn => {
    const threads = threadsOf(c);
    const failure =
      threads === null ? NOT_THERE : threads.start(idOf(a[0]), a[1] === true, a[2] === true);
    return failure === null ? true : [null, failure];
  }),

  // (id) -> true | false | nil, message
  "host.thread_alive": done((c, a): WorldReturn => {
    const r = threadsOf(c)?.alive(idOf(a[0])) ?? { fail: NOT_THERE };
    return typeof r === "boolean" ? r : [null, r.fail];
  }),

  // (id, timeout in ms, or -1) -> "values", ... | "discarded" | "error", message | "fail", message
  "host.thread_join": done((c, a): WorldReturn => {
    const threads = threadsOf(c);
    if (threads === null) return ["fail", NOT_THERE];
    const timeout = typeof a[1] === "number" ? a[1] : -1;
    const r = threads.join(
      idOf(a[0]),
      timeout < 0 ? null : timeout,
      () => c.host.stopDetail() !== null,
    );
    switch (r.kind) {
      case "values":
        return ["values", ...r.values];
      case "discarded":
        return ["discarded"];
      case "error":
      case "fail":
        return [r.kind, r.message];
      case "stopped":
        return { kind: "raise", message: "stopped", stopped: true };
    }
  }),

  // (id) -> started, detached, joinable
  "host.thread_flags": done(
    (c, a): WorldReturn => [...(threadsOf(c)?.flags(idOf(a[0])) ?? [false, false, false])],
  ),

  // (id, on): on is false for interrupt(false)
  "host.thread_interrupt": done((c, a): WorldReturn => {
    threadsOf(c)?.interrupt(idOf(a[0]), a[1] !== false);
    return undefined;
  }),

  // (id): the thread object was collected
  "host.thread_release": done((c, a): WorldReturn => {
    threadsOf(c)?.release(idOf(a[0]));
    return undefined;
  }),
};
