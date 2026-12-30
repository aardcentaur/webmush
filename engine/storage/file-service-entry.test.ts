// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file worker's side for Node tests: `serveFiles` on the tests' stand-in
// for the private file system, in a worker thread (remote-support.test.ts
// starts it). Not a test itself: the name keeps it out of the build and lets
// it use the stand-in.
//
// The control cell lets the test reach this thread while it serves:
//   1  post the origin's files, the log and the count of open handles
//   2  stop answering, as a file worker that hangs would; the cell is set
//      to 3 once it has
// It is looked at each time the loop goes to sleep, which it does several
// times a second whether or not it is asked anything.

import type { MessagePort } from "node:worker_threads";
import {
  type FakeOp,
  fakeOrigin,
  named,
  type OriginFiles,
  originFiles,
  replayOrigin,
  safari,
} from "./fake-opfs.ts";
import { serveFiles } from "./file-service.ts";
import type { DirectoryLike, FileHandleLike, OpfsEnvironment } from "./opfs-backend.ts";

export interface EntryConfig {
  readonly buffer: SharedArrayBuffer;
  readonly control: SharedArrayBuffer;
  readonly maxOpen?: number;
  /** The most handles the stand-in gives before it refuses as Safari does. */
  readonly limit?: number;
  /** Files to start from: `base` with the first `k` changes of `log` applied. */
  readonly origin?: {
    readonly base: OriginFiles;
    readonly log: readonly FakeOp[];
    readonly k: number;
    readonly torn: boolean;
  };
  /** Log every change from the start. */
  readonly record?: boolean;
  /**
   * The first so many requests to open a file are refused as Safari refuses
   * a file another holder still has: a page only just reloaded.
   */
  readonly busyOpens?: number;
  /** How long the file worker asks again for such a file. */
  readonly busyMs?: number;
  /** Refuse those requests as Chromium and Firefox do, not as Safari does. */
  readonly busyAsOthers?: boolean;
}

export interface EntryReport {
  readonly files: OriginFiles;
  readonly log: FakeOp[];
  readonly open: number;
}

export const CONTROL = { NONE: 0, REPORT: 1, HANG: 2, HUNG: 3 } as const;

/** `env` with its first `times` requests to open a file refused as held elsewhere. */
function busyFirst(env: OpfsEnvironment, times: number, asOthers: boolean): OpfsEnvironment {
  let left = times;
  const file = (f: FileHandleLike): FileHandleLike => ({
    ...(f.getFile === undefined ? {} : { getFile: f.getFile.bind(f) }),
    createSyncAccessHandle: async () => {
      if (left > 0) {
        left--;
        throw asOthers
          ? named("NoModificationAllowedError", "The object can not be modified.")
          : named("InvalidStateError", "The object is in an invalid state.");
      }
      return await f.createSyncAccessHandle();
    },
  });
  const dir = (d: DirectoryLike): DirectoryLike => ({
    getFileHandle: async (name, o) => file(await d.getFileHandle(name, o)),
    getDirectoryHandle: async (name, o) => dir(await d.getDirectoryHandle(name, o)),
    removeEntry: (name) => d.removeEntry(name),
    keys: () => d.keys(),
  });
  return { ...env, root: async () => dir(await env.root()) };
}

export async function runInWorker(port: MessagePort, config: EntryConfig): Promise<void> {
  const o =
    config.origin === undefined
      ? fakeOrigin()
      : replayOrigin(config.origin.base, config.origin.log, config.origin.k, config.origin.torn);
  const log = config.record === true ? o.record() : null;
  const limited = config.limit === undefined ? o.env : safari(o.env, config.limit);
  const env =
    config.busyOpens === undefined
      ? limited
      : busyFirst(limited, config.busyOpens, config.busyAsOthers === true);
  const control = new Int32Array(config.control);
  await serveFiles(config.buffer, () => env.root(), {
    ...(config.maxOpen === undefined ? {} : { maxOpen: config.maxOpen }),
    ...(config.busyMs === undefined ? {} : { busyMs: config.busyMs }),
    wait: (i32, index, value, timeoutMs) => {
      if (Atomics.load(control, 0) === CONTROL.REPORT) {
        const report: EntryReport = {
          files: originFiles(o.root),
          log: log === null ? [] : log.slice(),
          open: o.counts.open,
        };
        port.postMessage(report);
        Atomics.store(control, 0, CONTROL.NONE);
      }
      if (Atomics.load(control, 0) === CONTROL.HANG) {
        Atomics.store(control, 0, CONTROL.HUNG);
        Atomics.notify(control, 0);
        Atomics.wait(control, 0, CONTROL.HUNG);
      }
      Atomics.wait(i32, index, value, timeoutMs);
    },
  });
}
