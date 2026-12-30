// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's part of storing through the file worker: which way of storing
// the page was built for, and starting the worker before the engine. Only the
// page makes workers; the engine reaches this one through the file block.
//
// The page works without a file worker. The engine then gets no block and
// opens the files itself.

import { isEnvelope, PROTOCOL_VERSION } from "../protocol/envelope.ts";
import { closeFileBlock, FILE_BLOCK } from "../protocol/file-block.ts";
import type { FileServeMessage, FileWorkerToPage } from "../protocol/file-worker.ts";

/**
 * How the engine reaches its files: `file-worker`, through a second worker
 * that holds them; `fast`, by opening them itself.
 */
export type StorageMode = "file-worker" | "fast";

/** The mode the page's `<meta name="webmush-storage">` names; anything but `fast` is the default. */
export function storageMode(content: string): StorageMode {
  return content === "fast" ? "fast" : "file-worker";
}

/** How long the file worker has to say that it is ready. */
export const FILE_WORKER_READY_MS = 10_000;

/** The file worker as this file uses it. */
export interface FileWorkerHandle {
  post(message: FileServeMessage): void;
  /** Ends the worker at once (`Worker.terminate`). */
  end(): void;
}

/** What the file worker tells the page. */
export interface FileWorkerEvents {
  message(value: unknown): void;
  error(text: string): void;
}

export interface FileWorkerOptions {
  readonly mode: StorageMode;
  /** Whether the page has shared memory (`PageFindings.crossOriginIsolated`). */
  readonly isolated: boolean;
  /** Makes the worker, or throws (the browser refused). */
  readonly spawn: (events: FileWorkerEvents) => FileWorkerHandle;
  /** Runs `run` after `ms`; the function it returns cancels that. */
  readonly timer: (run: () => void, ms: number) => () => void;
  readonly log: (level: "warning" | "error", text: string) => void;
}

/**
 * Starts the file worker and waits until it is ready: the block to give the
 * engine, or null when the engine is to open its files itself. Never rejects.
 */
export function startFileWorker(options: FileWorkerOptions): Promise<SharedArrayBuffer | null> {
  if (options.mode === "fast" || !options.isolated) return Promise.resolve(null);
  return new Promise((resolve) => {
    let state: "starting" | "ready" | "over" = "starting";
    let worker: FileWorkerHandle | null = null;
    let block: SharedArrayBuffer | null = null;
    let cancelTimer = (): void => {};

    const fail = (reason: string): void => {
      if (state === "over") return;
      const wasReady = state === "ready";
      state = "over";
      cancelTimer();
      worker?.end();
      if (block !== null) closeFileBlock(block);
      if (wasReady) {
        options.log(
          "error",
          `the file worker failed: ${reason}. Nothing more is saved until the page is reloaded.`,
        );
        return;
      }
      options.log(
        "warning",
        `the file worker did not start: ${reason}. The engine opens its files itself.`,
      );
      resolve(null);
    };

    const heard = (value: unknown): void => {
      if (state === "over") return;
      const kind = isEnvelope(value) ? value.kind : null;
      if (kind === "fileReady") {
        if (state === "ready") return;
        state = "ready";
        cancelTimer();
        resolve(block);
      } else if (kind === "fileFailed") {
        fail((value as FileWorkerToPage & { kind: "fileFailed" }).reason);
      } else fail("it sent a message the page does not know");
    };

    try {
      block = new SharedArrayBuffer(FILE_BLOCK.BYTES);
      worker = options.spawn({ message: heard, error: fail });
      cancelTimer = options.timer(
        () => fail(`it said nothing within ${FILE_WORKER_READY_MS / 1000} seconds`),
        FILE_WORKER_READY_MS,
      );
      worker.post({ version: PROTOCOL_VERSION, kind: "fileServe", block });
    } catch (e) {
      fail(String(e));
    }
  });
}
