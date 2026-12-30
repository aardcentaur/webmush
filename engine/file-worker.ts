// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file worker: the browser's side of the worker that holds the store's
// files. The page starts this file as a module worker, sends it one message,
// `fileServe` (protocol/file-worker.ts), and hears back `fileReady` or
// `fileFailed`. The work is storage/file-service.ts, which answers the
// engine's requests in the file block; this file only wires the browser to it.
//
// Whenever this worker cannot serve, or stops serving on an error, it closes
// the block, so that the engine never waits for an answer that will not come.

import { isEnvelope, PROTOCOL_VERSION } from "../protocol/envelope.ts";
import { closeFileBlock } from "../protocol/file-block.ts";
import type { FileServeMessage, FileWorkerToPage } from "../protocol/file-worker.ts";
import { serveFiles } from "./storage/file-service.ts";
import { browserEnvironment } from "./storage/opfs-backend.ts";

interface WorkerScope {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (e: MessageEvent) => void): void;
}

const scope = globalThis as unknown as WorkerScope;
let started = false;

const post = (m: FileWorkerToPage): void => scope.postMessage(m);
const failed = (reason: string): void =>
  post({ version: PROTOCOL_VERSION, kind: "fileFailed", reason });

scope.addEventListener("message", (e: MessageEvent) => {
  const value: unknown = e.data;
  if (started) return;
  if (!isEnvelope(value) || value.kind !== "fileServe") {
    failed("the file worker was sent something that is not a file block to serve");
    return;
  }
  started = true;
  const { block } = value as FileServeMessage;
  const env = browserEnvironment();
  if (env === null) {
    closeFileBlock(block);
    failed("this browser does not offer the private file system to the file worker");
    return;
  }
  post({ version: PROTOCOL_VERSION, kind: "fileReady" });
  serveFiles(block, () => env.root(), {
    wait: (i32, index, value, timeoutMs) => void Atomics.wait(i32, index, value, timeoutMs),
  }).catch((error: unknown) => {
    closeFileBlock(block);
    failed(`the file worker stopped on an error: ${String(error)}`);
  });
});
