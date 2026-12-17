// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The engine's thread manager (thread-manager.ts) and the copy of values it
// makes (thread-values.ts), with a fake page: no worker runs. The thread is
// played by the test writing the block's cells. engine/modules/threads.test.ts
// runs the same manager against real workers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { STOP_SIGNAL } from "../../protocol/stop.ts";
import {
  blockCells,
  encodeValueList,
  endThread,
  THREAD_BLOCK as B,
  THREAD_STATE,
  type ThreadStartMessage,
} from "../../protocol/thread.ts";
import type { LuaPlaceholderKind, LuaValue } from "../api/vm.ts";
import { CHILD_ERROR, copyFaultMessage, ThreadManager, type ThreadEdge } from "./thread-manager.ts";
import { type CopyFault, copyValues, MAX_COPY_DEPTH } from "./thread-values.ts";

const b = (s: string): Uint8Array => new TextEncoder().encode(s);
const text = (v: Uint8Array): string => new TextDecoder().decode(v);
const placeholder = (what: LuaPlaceholderKind): LuaValue => ({ kind: "placeholder", what });
const table = (array: LuaValue[], keyed: [LuaValue, LuaValue][] = []): LuaValue => ({
  kind: "table",
  array,
  keyed,
});

function rig(shared = true) {
  const starts: ThreadStartMessage[] = [];
  const ends: number[] = [];
  const waits: number[] = [];
  let ids = 0;
  let now = 0;
  const edge: ThreadEdge = {
    shared,
    nextId: () => ++ids,
    start: (m) => starts.push(m),
    end: (id) => ends.push(id),
    // a sleep passes the time it was asked for
    wait: (_i32, _index, _value, timeoutMs) => {
      waits.push(timeoutMs ?? 0);
      now += timeoutMs ?? 0;
    },
    now: () => now,
  };
  return { manager: new ThreadManager(edge), starts, ends, waits, time: () => now };
}

/** The fault of a copy that failed. */
function faultOf(r: ReturnType<typeof copyValues>): CopyFault {
  assert.equal(r.ok, false);
  return (r as { fault: CopyFault }).fault;
}

const state = (m: ThreadStartMessage, s: number): void =>
  void Atomics.store(blockCells(m.block), B.STATE, s);

test("values are copied as llthreads2 copies them, and what cannot be is a fault with its place", () => {
  const ok = copyValues([null, true, 1.5, b("s"), table([1, null, 3], [[b("k"), table([])]])]);
  assert.ok(ok.ok);
  assert.equal(copyValues([placeholder("function")]).ok, false);
  const place = (v: LuaValue[]) => {
    const r = copyValues(v);
    assert.equal(r.ok, false);
    return (r as { fault: unknown }).fault;
  };
  assert.deepEqual(place([1, placeholder("userdata")]), {
    reason: "unsupported",
    what: "userdata",
    index: 1,
    level: 0,
    key: false,
  });
  assert.deepEqual(place([table([1, placeholder("thread")])]), {
    reason: "unsupported",
    what: "thread",
    index: 0,
    level: 1,
    key: false,
  });
  assert.deepEqual(place([table([], [[placeholder("lightuserdata"), 1]])]), {
    reason: "unsupported",
    what: "lightuserdata",
    index: 0,
    level: 1,
    key: true,
  });
  assert.equal((place([table([placeholder("cycle")])]) as { reason: string }).reason, "cycle");
  assert.equal((place([placeholder("deep")]) as { reason: string }).reason, "depth");
});

test("the depth limit is llthreads2's: a table at level 30 may be empty, not hold anything", () => {
  const nest = (levels: number, leaf: LuaValue): LuaValue => {
    let v = leaf;
    for (let i = 0; i < levels; i++) v = table([v]);
    return v;
  };
  assert.equal(MAX_COPY_DEPTH, 30);
  // 29 tables holding an empty one: the empty one is at level 30
  assert.ok(copyValues([nest(29, table([]))]).ok);
  // 30 tables holding a number: the number is at level 31
  assert.equal(copyValues([nest(30, 1)]).ok, false);
  assert.equal(
    copyFaultMessage(faultOf(copyValues([nest(30, 1)])), 1),
    "Hit maximum copy depth (31 > 30).",
  );
});

test("an argument error names the stack index llthreads2 gives it", () => {
  const fault = (value: LuaValue[], extras = value.length) =>
    copyFaultMessage(faultOf(copyValues(value)), extras);
  const why = "function/userdata/thread types un-supported.";
  // arguments are at 3 and up (the code is 1, the new thread object 2)
  assert.equal(fault([placeholder("function")]), `bad argument #3 to 'new' (${why})`);
  assert.equal(fault([1, 2, placeholder("function")]), `bad argument #5 to 'new' (${why})`);
  // an entry of a table is above every argument, two more for each level
  assert.equal(
    fault([table([], [[b("f"), placeholder("function")]])]),
    `bad argument #5 to 'new' (${why})`,
  );
  assert.equal(
    fault([table([], [[placeholder("function"), 1]])]),
    `bad argument #4 to 'new' (${why})`,
  );
  assert.equal(
    fault([table([table([placeholder("function")])])]),
    `bad argument #7 to 'new' (${why})`,
  );
  assert.equal(
    fault([table([placeholder("cycle")])]),
    "bad argument #5 to 'new' (a table that contains itself cannot be copied)",
  );
});

test("new keeps the code and the arguments; a refused argument makes no thread", () => {
  const r = rig();
  const made = r.manager.create("world", b("return 1"), [b("a"), 2]);
  assert.deepEqual(made, { id: 1 });
  assert.deepEqual(r.manager.flags(1), [false, false, false]);
  assert.deepEqual(r.manager.create("world", b("x"), [placeholder("function")]), {
    error: "bad argument #3 to 'new' (function/userdata/thread types un-supported.)",
  });
  assert.equal(r.manager.count, 1);
  assert.equal(r.manager.flags(99), null);
});

test("start posts the thread with its memory; a second start fails; joinable means attached and joinable", () => {
  const r = rig();
  const id = (r.manager.create("p1", b("code"), [b("a")]) as { id: number }).id;
  assert.equal(r.manager.start(id, false, true), null);
  assert.equal(r.manager.start(id, false, true), "Thread already started.");
  assert.equal(r.starts.length, 1);
  const m = r.starts[0]!;
  assert.equal(m.id, id);
  assert.equal(m.owner, "p1");
  assert.equal(text(m.code), "code");
  assert.equal(m.joinable, true);
  assert.equal(m.block.byteLength, B.BYTES);
  assert.equal(m.stop.byteLength, STOP_SIGNAL.BYTES);
  assert.equal(m.wake, r.manager.wake);
  assert.equal(Atomics.load(blockCells(m.block), B.STATE), THREAD_STATE.QUEUED);
  assert.deepEqual(r.manager.flags(id), [true, false, true]);
  // joinable as the library has it, results as the library gives them
  const flags = (detached: boolean, joinable: boolean): boolean => {
    const t = (r.manager.create("w", b("c"), []) as { id: number }).id;
    r.manager.start(t, detached, joinable);
    return r.starts.at(-1)!.joinable;
  };
  assert.deepEqual(
    [flags(false, true), flags(false, false), flags(true, true), flags(true, false)],
    [true, false, false, false],
  );
});

test("the failures of alive and join, in llthreads2's words, and what alive says in each state", () => {
  const r = rig();
  const id = (r.manager.create("w", b("c"), []) as { id: number }).id;
  assert.deepEqual(r.manager.alive(id), { fail: "Can't join a thread that hasn't be started." });
  assert.deepEqual(
    r.manager.join(id, null, () => false),
    {
      kind: "fail",
      message: "Can't join a thread that hasn't be started.",
    },
  );
  r.manager.start(id, false, true);
  const m = r.starts[0]!;
  assert.equal(r.manager.alive(id), true, "queued");
  state(m, THREAD_STATE.RUNNING);
  assert.equal(r.manager.alive(id), true);
  state(m, THREAD_STATE.FINISHED);
  assert.equal(r.manager.alive(id), false);
  state(m, THREAD_STATE.FAILED);
  assert.equal(r.manager.alive(id), false);
  state(m, THREAD_STATE.ENDED);
  assert.equal(r.manager.alive(id), false);

  const d = (r.manager.create("w", b("c"), []) as { id: number }).id;
  r.manager.start(d, true, false);
  assert.deepEqual(r.manager.alive(d), { fail: "Can't join a thread that has been detached." });
  assert.deepEqual(
    r.manager.join(d, null, () => false),
    {
      kind: "fail",
      message: "Can't join a thread that has been detached.",
    },
  );
});

test("join waits in slices for the state, times out on the clock it is given, and gives up when told to stop", () => {
  const r = rig();
  const id = (r.manager.create("w", b("c"), []) as { id: number }).id;
  r.manager.start(id, false, true);
  assert.deepEqual(
    r.manager.join(id, 120, () => false),
    { kind: "fail", message: "timeout" },
  );
  assert.deepEqual(r.waits, [50, 50, 20], "slices of at most 50 ms, the last as long as is left");
  r.waits.length = 0;
  assert.deepEqual(
    r.manager.join(id, 0, () => false),
    { kind: "fail", message: "timeout" },
  );
  assert.deepEqual(r.waits, [], "a zero timeout does not sleep");
  let looks = 0;
  assert.deepEqual(
    r.manager.join(id, null, () => ++looks > 3),
    { kind: "stopped" },
  );
  // a join that was stopped or timed out leaves the thread joinable
  assert.deepEqual(r.manager.alive(id), true);
});

test("join of a thread nobody collects says true, 0; of one whose worker failed, the page's reason", () => {
  const r = rig();
  const d = (r.manager.create("w", b("c"), []) as { id: number }).id;
  r.manager.start(d, true, true);
  state(r.starts[0]!, THREAD_STATE.FINISHED);
  assert.deepEqual(
    r.manager.join(d, null, () => false),
    { kind: "discarded" },
  );
  assert.deepEqual(
    r.manager.join(d, null, () => false),
    {
      kind: "fail",
      message: "Can't join a thread that has already been joined.",
    },
  );
  const f = (r.manager.create("w", b("c"), []) as { id: number }).id;
  r.manager.start(f, false, true);
  endThread(r.starts[1]!.block, r.starts[1]!.wake, b("the thread's worker failed: boom"));
  const joined = r.manager.join(f, null, () => false);
  assert.equal(joined.kind, "error");
  assert.equal(
    text((joined as { message: Uint8Array }).message),
    `${CHILD_ERROR}the thread's worker failed: boom`,
  );
  assert.deepEqual(r.ends, [f], "the worker is asked to end");
});

test("interrupt: asked for, withdrawn; before the thread starts it is kept for the start", () => {
  const r = rig();
  const early = (r.manager.create("w", b("c"), []) as { id: number }).id;
  r.manager.interrupt(early, true);
  r.manager.start(early, false, true);
  assert.equal(Atomics.load(blockCells(r.starts[0]!.block), B.INTERRUPT), 1);

  const id = (r.manager.create("w", b("c"), []) as { id: number }).id;
  r.manager.start(id, false, true);
  const m = r.starts[1]!;
  const stop = new Int32Array(m.stop);
  const cells = blockCells(m.block);
  // the thread is running run 7: the stop request names it
  state(m, THREAD_STATE.RUNNING);
  Atomics.store(stop, STOP_SIGNAL.RUNNING, 7);
  r.manager.interrupt(id, true);
  assert.equal(Atomics.load(cells, B.INTERRUPT), 1);
  assert.equal(Atomics.load(stop, STOP_SIGNAL.REQUEST), 7);
  r.manager.interrupt(id, false);
  assert.equal(Atomics.load(cells, B.INTERRUPT), 0);
  assert.equal(Atomics.load(stop, STOP_SIGNAL.REQUEST), 0);

  // llthreads2 has no child state to hook for a thread started detached and not joinable
  const d = (r.manager.create("w", b("c"), []) as { id: number }).id;
  r.manager.start(d, true, false);
  r.manager.interrupt(d, true);
  assert.equal(Atomics.load(blockCells(r.starts[2]!.block), B.INTERRUPT), 0);
});

test("a stop written while the thread is between marking itself running and beginning its run is not lost", () => {
  const starts: ThreadStartMessage[] = [];
  const manager = new ThreadManager({
    shared: true,
    nextId: () => 5,
    start: (x) => starts.push(x),
    end: () => {},
    // the run begins (run 3) during the manager's short sleep on the stop signal's running cell
    wait: (_i32, index) => {
      if (index === STOP_SIGNAL.RUNNING) {
        Atomics.store(new Int32Array(starts[0]!.stop), STOP_SIGNAL.RUNNING, 3);
      }
    },
    now: () => 0,
  });
  const t = manager.create("w", b("c"), []) as { id: number };
  manager.start(t.id, false, true);
  Atomics.store(blockCells(starts[0]!.block), B.STATE, THREAD_STATE.RUNNING);
  manager.interrupt(t.id, true);
  assert.equal(Atomics.load(new Int32Array(starts[0]!.stop), STOP_SIGNAL.REQUEST), 3);
});

test("release ends an attached thread and lets a detached one run; endOwner and endAll end theirs", () => {
  const r = rig();
  const make = (owner: string, detached = false): { id: number; m: ThreadStartMessage } => {
    const t = (r.manager.create(owner, b("c"), []) as { id: number }).id;
    r.manager.start(t, detached, !detached);
    return { id: t, m: r.starts.at(-1)! };
  };
  const a = make("p1");
  const d = make("p1", true);
  const p2 = make("p2");
  const spare = make("p2");
  r.manager.release(d.id);
  assert.deepEqual(r.ends, [], "a detached thread is left to run");
  r.manager.release(a.id);
  assert.deepEqual(r.ends, [a.id]);
  assert.notEqual(Atomics.load(blockCells(a.m.block), B.INTERRUPT), 0, "and interrupted");
  r.manager.release(a.id);
  assert.deepEqual(r.ends, [a.id], "once");
  r.manager.endOwner("p2");
  assert.deepEqual(r.ends, [a.id, p2.id, spare.id]);
  assert.equal(r.manager.flags(p2.id), null, "forgotten");
  // an unstarted thread has nothing to end
  const idle = (r.manager.create("p3", b("c"), []) as { id: number }).id;
  const other = make("p3");
  r.manager.endAll();
  assert.deepEqual(r.ends.slice(3), [other.id]);
  assert.equal(r.manager.count, 0);
  assert.equal(r.manager.flags(idle), null);
});

test("without shared memory the manager says threads are not supported and starts nothing", () => {
  const r = rig(false);
  assert.equal(r.manager.supported, false);
  assert.equal(r.manager.wake, null);
  const id = (r.manager.create("w", b("c"), []) as { id: number }).id;
  assert.equal(r.manager.start(id, false, true), "threads are not available");
  assert.deepEqual(r.starts, []);
});

test("the value list of the arguments is what the thread receives", () => {
  const r = rig();
  const id = (r.manager.create("w", b("c"), [b("a"), null, 3]) as { id: number }).id;
  r.manager.start(id, false, true);
  assert.deepEqual(r.starts[0]!.args, encodeValueList([b("a"), null, 3]));
});
