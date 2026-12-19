// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The thread runtime (thread-runtime.ts) on its own: a real VM in this
// thread, a fake edge, and the block read as the engine reads it. The engine
// side and real workers are in threads.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION as V } from "../../protocol/envelope.ts";
import { ANSWER_WINDOW } from "../../protocol/ask.ts";
import { FILE_WINDOW } from "../../protocol/thread-files.ts";
import { STOP_SIGNAL } from "../../protocol/stop.ts";
import {
  blockCells,
  decodeValueList,
  encodeValueList,
  THREAD_BLOCK as B,
  THREAD_COLLECT,
  THREAD_STATE,
  type ThreadDoneMessage,
  type ThreadRunMessage,
} from "../../protocol/thread.ts";
import type { VmDeathReport, VmHost, VmHostOptions } from "../api/vm.ts";
import { VmDeadError } from "../vm-host/errors.ts";
import { loadVmHost } from "../vm-host/host.ts";
import { runThread, type ThreadRuntimeEdge } from "./thread-runtime.ts";
import { EIO, refusingStorage } from "./thread-storage.ts";
import { INTERRUPTED_ERROR } from "./threads.ts";

const enc = new TextEncoder();

function message(code: string, args: unknown[] = [], joinable = true): ThreadRunMessage {
  return {
    version: V,
    kind: "threadRun",
    id: 7,
    owner: "world",
    code: enc.encode(code),
    args: encodeValueList(args as never),
    block: new SharedArrayBuffer(B.BYTES),
    wake: new SharedArrayBuffer(4),
    stop: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
    answer: new SharedArrayBuffer(ANSWER_WINDOW.BYTES),
    files: new SharedArrayBuffer(FILE_WINDOW.BYTES),
    joinable,
  };
}

interface Run {
  readonly done: ThreadDoneMessage[];
  readonly logs: string[];
  /** The length of each piece the engine took. */
  readonly pieces: number[];
  readonly options: VmHostOptions[];
}

/**
 * Runs a thread. The engine's part is played inside the thread's sleeps: as
 * soon as the thread waits for `join`, the result is asked for, and each piece
 * is acknowledged.
 */
async function run(m: ThreadRunMessage, edge: Partial<ThreadRuntimeEdge> = {}): Promise<Run> {
  const out: Run = { done: [], logs: [], pieces: [], options: [] };
  const cells = blockCells(m.block);
  const real: ThreadRuntimeEdge = {
    loadHost: (options) => {
      out.options.push(options);
      return loadVmHost(options);
    },
    post: () => {},
    wait: (_i32, index) => {
      if (index === B.COLLECT) {
        Atomics.store(cells, B.COLLECT, THREAD_COLLECT.SEND);
      } else {
        assert.equal(index, B.ACK);
        out.pieces.push(Atomics.load(cells, B.LENGTH));
        Atomics.store(cells, B.ACK, Atomics.load(cells, B.PIECE));
      }
    },
    done: (d) => out.done.push(d),
    log: (level, text) => out.logs.push(`${level}: ${text}`),
  };
  await runThread(m, { ...real, ...edge });
  return out;
}

test("a thread runs its code with its arguments and finishes with a list of values", async () => {
  const m = message("return select('#', ...), ..., 'end'", [1, enc.encode("two"), null], false);
  const r = await run(m);
  assert.deepEqual(r.done, [{ version: V, kind: "threadDone", id: 7 }]);
  assert.equal(Atomics.load(blockCells(m.block), B.STATE), THREAD_STATE.FINISHED);
  assert.equal(
    Atomics.load(new Int32Array(m.wake), 0),
    2,
    "running, then finished, each woke the engine",
  );
  assert.deepEqual(r.logs, []);
  // the VM was loaded with the thread's stop signal and a store that refuses
  assert.equal(r.options[0]!.stopSignal, m.stop);
  assert.ok(r.options[0]!.storage);
});

test("a joinable thread waits to be asked, then hands over its result in pieces", async () => {
  // a result of 150000 bytes and a little more: three pieces
  const m = message("return string.rep('x', 150000), 'tail'");
  const out = await run(m);
  assert.equal(Atomics.load(blockCells(m.block), B.STATE), THREAD_STATE.FINISHED);
  assert.deepEqual(out.pieces.slice(0, 2), [B.DATA_BYTES, B.DATA_BYTES]);
  assert.equal(out.pieces.length, 3);
  assert.equal(
    out.pieces.reduce((a, b) => a + b, 0),
    Atomics.load(blockCells(m.block), B.TOTAL),
  );
  assert.equal(out.done.length, 1, "done is told after the last piece");
  assert.equal(out.done[0]!.failure, undefined);
});

test("what a joinable thread hands over decodes to its values", async () => {
  const m = message("return 1, nil, 'x', { 2 }");
  const cells = blockCells(m.block);
  const parts: Uint8Array[] = [];
  await run(m, {
    wait: (_i32, index) => {
      if (index === B.COLLECT) return void Atomics.store(cells, B.COLLECT, THREAD_COLLECT.SEND);
      parts.push(new Uint8Array(m.block, B.HEADER_BYTES, Atomics.load(cells, B.LENGTH)).slice());
      Atomics.store(cells, B.ACK, Atomics.load(cells, B.PIECE));
    },
  });
  assert.equal(parts.length, 1);
  assert.deepEqual(decodeValueList(parts[0]!), [
    1,
    null,
    enc.encode("x"),
    { kind: "table", array: [2], keyed: [] },
  ]);
});

test("an error is the message and the traceback, with a newline between, and is logged", async () => {
  const m = message("local function f() error('bad thing') end\nf()", [], false);
  const out = await run(m);
  assert.equal(Atomics.load(blockCells(m.block), B.STATE), THREAD_STATE.FAILED);
  assert.equal(out.logs.length, 1);
  assert.match(
    out.logs[0]!,
    /^error: Error from thread: \[string "local function f\(\) error\('bad thing'\) end\.\.\."\]:1: bad thing\nstack traceback:\n/,
  );
  assert.deepEqual(out.done.length, 1);
});

test("a result that cannot cross fails the thread", async () => {
  const m = message("return print", [], false);
  await run(m);
  assert.equal(Atomics.load(blockCells(m.block), B.STATE), THREAD_STATE.FAILED);
});

test("a thread interrupted before it ran does not run, and says what llthreads2 says", async () => {
  const m = message("error('ran')", [], false);
  Atomics.store(blockCells(m.block), B.INTERRUPT, 1);
  const out = await run(m);
  assert.equal(Atomics.load(blockCells(m.block), B.STATE), THREAD_STATE.FAILED);
  assert.deepEqual(out.logs, [`error: Error from thread: ${INTERRUPTED_ERROR}`]);
});

test("a VM that does not load ends the worker with a reason and leaves the block alone", async () => {
  const m = message("return 1");
  const out = await run(m, { loadHost: () => Promise.reject(new Error("no module")) });
  assert.equal(out.done.length, 1);
  assert.match(out.done[0]!.failure ?? "", /the thread's VM did not load: Error: no module/);
  assert.equal(Atomics.load(blockCells(m.block), B.STATE), THREAD_STATE.QUEUED);
});

test("a VM that dies is the thread's error, and any other fault is the worker's", async () => {
  const dying = (host: VmHost): VmHost =>
    new Proxy(host, {
      get(target, key, receiver) {
        if (key === "call") {
          return () => {
            throw new VmDeadError({
              description: "Maximum call stack size exceeded",
              state: null,
              call: { state: null, operation: "call", name: null },
              nesting: [],
              error: null,
              stderr: [],
            } as VmDeathReport);
          };
        }
        const v = Reflect.get(target, key, receiver) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  const m = message("return 1", [], false);
  await run(m, { loadHost: async (o) => dying(await loadVmHost(o)) });
  assert.equal(Atomics.load(blockCells(m.block), B.STATE), THREAD_STATE.FAILED);
  const other = message("return 1", [], false);
  const out = await run(other, {
    loadHost: async (o) => {
      const h = await loadVmHost(o);
      return new Proxy(h, {
        get(t, k) {
          if (k === "createState") throw new Error("a fault in WebMUSH");
          const v = Reflect.get(t, k) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
    },
  });
  assert.match(
    out.done[0]!.failure ?? "",
    /the thread could not be run: Error: a fault in WebMUSH/,
  );
});

test("print goes to the log, not to the engine", async () => {
  const m = message("print('a', 2, true) io.write('') return 1", [], false);
  const out = await run(m, {
    loadHost: (o) => {
      assert.ok(o.onOutput);
      return loadVmHost(o);
    },
  });
  assert.deepEqual(out.logs, ["info: thread 7: a\t2\ttrue"]);
});

test("the store a thread's VM gets refuses every operation with Input/output error", () => {
  const s = refusingStorage();
  assert.equal(EIO.errno, 5);
  assert.equal(EIO.message, "Input/output error");
  for (const result of [
    s.open("a", "r"),
    s.read(1, new Uint8Array(1)),
    s.write(1, new Uint8Array(1)),
    s.seek(1, 0, "set"),
    s.tell(1),
    s.unread(1, 1),
    s.truncate(1, 0),
    s.flush(1),
    s.close(1),
    s.stat("a"),
    s.readdir("*"),
    s.remove("a"),
    s.rename("a", "b"),
    s.mkdir("a"),
    s.rmdir("a"),
    s.fullPath("a"),
    s.deletedDefaults("a"),
    s.restoreDefault("a"),
    s.readFile("a"),
    s.writeFile("a", new Uint8Array(1)),
    s.sqlite.open("a", { readWrite: true, create: true, exclusive: false, deleteOnClose: false }),
    s.sqlite.read(1, new Uint8Array(1), 0),
    s.sqlite.write(1, new Uint8Array(1), 0),
    s.sqlite.size(1),
    s.sqlite.lock(1, 1),
    s.sqlite.close(1),
    s.sqlite.delete("a"),
    s.sqlite.fullPathname("a"),
    s.sqlite.identity(1),
    s.refusalForNewFiles(1),
  ]) {
    assert.equal((result as { kind?: string })?.kind, "error");
    assert.equal((result as { errno?: number })?.errno, 5);
  }
  assert.equal(s.sqlite.access("a", "exists"), false);
  assert.equal(s.roomForNewFiles(), 0);
});
