// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The messages between the page and the file worker, which holds the browser's
// files and answers the engine through the file block (file-block.ts). They
// stay between those two: the engine never sees them.
//
// The page sends `fileServe` once. The file worker answers `fileReady` and
// serves, or `fileFailed` when it cannot. A file worker that has to stop
// after it was ready sends `fileFailed` too.

import type { MessageBase } from "./envelope.ts";

/** The page to the file worker, once: answer the engine's requests in this block. */
export interface FileServeMessage extends MessageBase<"fileServe"> {
  /** The file block, `FILE_BLOCK.BYTES` bytes. */
  readonly block: SharedArrayBuffer;
}

/** The file worker to the page: it is about to serve the block. */
export type FileReadyMessage = MessageBase<"fileReady">;

/** The file worker to the page: it does not serve, or serves no more. The block is closed. */
export interface FileFailedMessage extends MessageBase<"fileFailed"> {
  /** Why, as a sentence without its full stop. */
  readonly reason: string;
}

/** What the file worker posts to the page. */
export type FileWorkerToPage = FileReadyMessage | FileFailedMessage;
