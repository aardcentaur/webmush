// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Helpers for tests of the file worker: a worker thread that serves the
// tests' stand-in for the private file system (file-service-entry.test.ts),
// and the engine's side of it. Not a test itself.

import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { FILE_BLOCK } from "../../protocol/file-block.ts";
import { CONTROL, type EntryConfig, type EntryReport } from "./file-service-entry.test.ts";
import type { OpfsEnvironment } from "./opfs-backend.ts";
import { type RemoteFiles, type RemoteOptions, remoteFiles } from "./remote-files.ts";

const ENTRY = new URL("./file-service-entry.test.ts", import.meta.url).href;

/** What the engine's worker gives without a file. */
export const LOCAL: Pick<OpfsEnvironment, "locks" | "estimate" | "persisted" | "browser"> = {
  locks: null,
  estimate: () => Promise.resolve({ usage: 1000, quota: 1e9 }),
  persisted: () => Promise.resolve(true),
  browser: "TestBrowser/1.0",
};

export interface TestFileWorker {
  readonly remote: RemoteFiles;
  readonly env: OpfsEnvironment;
  /** How many times `onSilent` was called. */
  readonly silences: () => number;
  /** The stand-in's files, its log and its count of open handles, now. */
  report(): Promise<EntryReport>;
  /** The file worker answers nothing from now on. */
  hang(): void;
  /** Ends the thread. */
  end(): Promise<void>;
}

/** A file worker in a thread of its own, and the engine's side of it. */
export function fileWorker(
  config: Omit<EntryConfig, "buffer" | "control"> = {},
  options: Partial<RemoteOptions> = {},
): TestFileWorker {
  const buffer = new SharedArrayBuffer(FILE_BLOCK.BYTES);
  const controlBuffer = new SharedArrayBuffer(4);
  const control = new Int32Array(controlBuffer);
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     import(workerData.entry).then((m) => m.runInWorker(parentPort, workerData.config));`,
    {
      eval: true,
      workerData: { entry: ENTRY, config: { ...config, buffer, control: controlBuffer } },
    },
  );
  let silences = 0;
  const remote = remoteFiles(buffer, LOCAL, {
    wait: (i32, index, value, timeoutMs) => void Atomics.wait(i32, index, value, timeoutMs),
    ...options,
    onSilent: () => {
      silences++;
      options.onSilent?.();
    },
  });
  return {
    remote,
    env: remote.env,
    silences: () => silences,
    async report(): Promise<EntryReport> {
      // the loop looks at the control cell the next time it goes to sleep
      const answer = once(worker, "message");
      Atomics.store(control, 0, CONTROL.REPORT);
      const [report] = (await answer) as [EntryReport];
      return report;
    },
    hang(): void {
      Atomics.store(control, 0, CONTROL.HANG);
      // returns once the loop has seen the cell and stays there
      while (Atomics.load(control, 0) !== CONTROL.HUNG) {
        Atomics.wait(control, 0, CONTROL.HANG, 1000);
      }
    },
    async end(): Promise<void> {
      await worker.terminate();
    },
  };
}
