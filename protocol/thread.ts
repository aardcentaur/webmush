// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Threads started with `llthreads2`: the shared memory between a thread, the
// engine that started it and the page, and the messages that start and end a
// thread's worker.
//
// The engine makes four pieces of shared memory at `start`; the page hands
// them to the thread's worker:
//
//   the thread block   `THREAD_BLOCK`: this thread's state, the request to
//                      collect its results, and the results in pieces;
//   the stop signal    the thread VM's own (stop.ts), so the engine can end
//                      a run that loops;
//   the wake cell      one Int32 for all the engine's threads. Whoever
//                      changes a thread's `STATE` adds 1 to it and notifies
//                      it. The engine reads the cell before it reads a state
//                      and sleeps only while the cell still holds that
//                      value, so a change cannot be missed;
//   the answer window  between the thread and the page (ask.ts), for its web
//                      requests.
//
// Values (the arguments in, the results out) are lists in the answer value's
// bytes (answer.ts): a table whose array part is the list.

import { decodeAnswer, encodeAnswer } from "./answer.ts";
import type {
  AnswerValue,
  AskAckMessage,
  AskMessage,
  PausedMessage,
  ResumedMessage,
} from "./ask.ts";
import { ANSWER_WINDOW } from "./ask.ts";
import type { Bytes, MessageBase } from "./envelope.ts";
import { envelopeFields } from "./envelope.ts";
import * as s from "./schema.ts";
import { STOP_SIGNAL } from "./stop.ts";
import { FILE_WINDOW } from "./thread-files.ts";

/**
 * The thread block: a header of 16 32-bit cells (64 bytes) and a data area.
 * The cells, by Int32 index (the rest are spare):
 *
 * | Cell        | Written by   | Meaning |
 * |-------------|--------------|---------|
 * | `STATE`     | thread, page | `THREAD_STATE` |
 * | `COLLECT`   | engine       | `THREAD_COLLECT` |
 * | `PIECE`     | thread       | the sequence number (from 1) of the piece now in the data area |
 * | `ACK`       | engine       | the sequence number of the last piece the engine has read |
 * | `TOTAL`     | thread       | the length of the whole encoded result |
 * | `LENGTH`    | thread       | the length of the piece in the data area |
 * | `INTERRUPT` | engine       | 1 while `thread:interrupt` is asked for, for a thread whose code has not begun |
 *
 * How the results travel. A thread that finished sets `STATE` to finished or
 * failed and wakes the engine. If anyone can collect its results it then
 * sleeps on `COLLECT`. `join` stores `THREAD_COLLECT.SEND` there and wakes
 * it; the thread writes the encoded result list into the data area, at most
 * `DATA_BYTES` at a time, stores `TOTAL` and `LENGTH`, then `PIECE`, and
 * sleeps until the engine stores the same number in `ACK`; the engine reads
 * pieces until it has `TOTAL` bytes. For a failed thread the encoded list
 * holds one string, the message.
 *
 * A thread whose worker failed or was ended (`STATE` ended) has no result.
 * The page writes a short reason into the data area (UTF-8) with `LENGTH`
 * and `TOTAL` set to its length, and only then stores `STATE`.
 */
export const THREAD_BLOCK = {
  HEADER_BYTES: 64,
  /** The data area after the header: one piece at most. */
  DATA_BYTES: 64 * 1024,
  BYTES: 64 + 64 * 1024,
  STATE: 0,
  COLLECT: 1,
  PIECE: 2,
  ACK: 3,
  TOTAL: 4,
  LENGTH: 5,
  INTERRUPT: 6,
  /** The number of header cells. */
  CELLS: 16,
} as const;

/** The values of `THREAD_BLOCK.STATE`. */
export const THREAD_STATE = {
  /** Started, and the worker is not running yet (the page's cap, or loading). */
  QUEUED: 0,
  /** The thread's code is running. */
  RUNNING: 1,
  /** The code returned; its values are the result. */
  FINISHED: 2,
  /** The code raised an error (or its results cannot cross); the message is the result. */
  FAILED: 3,
  /** The worker failed or was ended: no result will come. */
  ENDED: 4,
} as const;

/** The values of `THREAD_BLOCK.COLLECT`. */
export const THREAD_COLLECT = {
  /** Nobody has asked yet. */
  WAIT: 0,
  /** `join` wants the result. */
  SEND: 1,
} as const;

/** How long a sleeper waits between looks at what it waits for, in milliseconds. */
export const THREAD_SLICE_MS = 50;

export function blockCells(block: SharedArrayBuffer): Int32Array {
  return new Int32Array(block, 0, THREAD_BLOCK.CELLS);
}

/**
 * `Atomics.wait`: sleeps while `i32[index]` still holds `value`, for at most
 * `timeoutMs` when given. Injected so that tests can play the other end
 * from inside it.
 */
export type ThreadWait = (
  i32: Int32Array,
  index: number,
  value: number,
  timeoutMs?: number,
) => void;

/** Changes a thread's state, then wakes the engine's `join` through the wake cell. */
export function setThreadState(
  block: SharedArrayBuffer,
  wake: SharedArrayBuffer,
  state: number,
): void {
  Atomics.store(blockCells(block), THREAD_BLOCK.STATE, state);
  const cell = new Int32Array(wake, 0, 1);
  Atomics.add(cell, 0, 1);
  Atomics.notify(cell, 0);
}

/**
 * The page's side of a worker that failed: writes the reason, then stores
 * `STATE` ended and wakes the engine. The first reason stands. A state of
 * finished or failed is overwritten too: a dead worker's results cannot be
 * collected, and `join` must not wait for them.
 */
export function endThread(
  block: SharedArrayBuffer,
  wake: SharedArrayBuffer,
  reason: Uint8Array,
): void {
  const i32 = blockCells(block);
  if (Atomics.load(i32, THREAD_BLOCK.STATE) === THREAD_STATE.ENDED) return;
  const bytes =
    reason.length > THREAD_BLOCK.DATA_BYTES ? reason.subarray(0, THREAD_BLOCK.DATA_BYTES) : reason;
  new Uint8Array(block, THREAD_BLOCK.HEADER_BYTES, bytes.length).set(bytes);
  Atomics.store(i32, THREAD_BLOCK.LENGTH, bytes.length);
  Atomics.store(i32, THREAD_BLOCK.TOTAL, bytes.length);
  setThreadState(block, wake, THREAD_STATE.ENDED);
}

/** The reason `endThread` wrote (UTF-8); read it only once `STATE` is ended. */
export function readEndedReason(block: SharedArrayBuffer): Uint8Array {
  const i32 = blockCells(block);
  const length = Math.min(Atomics.load(i32, THREAD_BLOCK.LENGTH), THREAD_BLOCK.DATA_BYTES);
  return new Uint8Array(block, THREAD_BLOCK.HEADER_BYTES, length).slice();
}

/** A list of values as bytes: the answer format, a table whose array part is the list. */
export function encodeValueList(values: readonly AnswerValue[]): Uint8Array {
  return encodeAnswer({ kind: "table", array: values, keyed: [] });
}

/** The list of values in some bytes. Throws on bytes that are not a list. */
export function decodeValueList(bytes: Uint8Array): readonly AnswerValue[] {
  const v = decodeAnswer(bytes);
  if (v === null || typeof v !== "object" || v instanceof Uint8Array || v.keyed.length !== 0) {
    throw new Error("a thread's values are not a list");
  }
  return v.array;
}

/**
 * The thread's side: writes `result` into the data area a piece at a time
 * and returns once the engine has acknowledged the last one.
 */
export function giveResult(block: SharedArrayBuffer, result: Uint8Array, wait: ThreadWait): void {
  const B = THREAD_BLOCK;
  const i32 = blockCells(block);
  const data = new Uint8Array(block, B.HEADER_BYTES, B.DATA_BYTES);
  let at = 0;
  let sequence = Atomics.load(i32, B.PIECE);
  do {
    const n = Math.min(B.DATA_BYTES, result.length - at);
    data.set(result.subarray(at, at + n));
    Atomics.store(i32, B.TOTAL, result.length);
    Atomics.store(i32, B.LENGTH, n);
    sequence++;
    Atomics.store(i32, B.PIECE, sequence);
    Atomics.notify(i32, B.PIECE);
    for (;;) {
      const acknowledged = Atomics.load(i32, B.ACK);
      if (acknowledged === sequence) break;
      wait(i32, B.ACK, acknowledged);
    }
    at += n;
  } while (at < result.length);
}

export type TakenResult =
  | { readonly kind: "result"; readonly bytes: Uint8Array }
  | { readonly kind: "ended"; readonly reason: Uint8Array }
  | { readonly kind: "stopped" };

/**
 * The engine's side: asks for the result and reads its pieces, acknowledging
 * each. `stopped` is asked between sleeps: whether the page asked to stop
 * the engine's own run.
 */
export function takeResult(
  block: SharedArrayBuffer,
  wait: ThreadWait,
  stopped: () => boolean = () => false,
): TakenResult {
  const B = THREAD_BLOCK;
  const i32 = blockCells(block);
  Atomics.store(i32, B.COLLECT, THREAD_COLLECT.SEND);
  Atomics.notify(i32, B.COLLECT);
  // Start from the last piece acknowledged, so that one written before this load is not missed.
  let seen = Atomics.load(i32, B.ACK);
  let whole: Uint8Array | null = null;
  let received = 0;
  for (;;) {
    const piece = Atomics.load(i32, B.PIECE);
    if (piece === seen) {
      if (Atomics.load(i32, B.STATE) === THREAD_STATE.ENDED) {
        return { kind: "ended", reason: readEndedReason(block) };
      }
      // Only before the first piece, so that a collection never has to resume.
      if (received === 0 && stopped()) return { kind: "stopped" };
      wait(i32, B.PIECE, seen, THREAD_SLICE_MS);
      continue;
    }
    seen = piece;
    const total = Atomics.load(i32, B.TOTAL);
    const length = Math.min(Atomics.load(i32, B.LENGTH), B.DATA_BYTES);
    if (whole === null || whole.length !== total) {
      whole = new Uint8Array(total);
      received = 0;
    }
    const chunk = new Uint8Array(block, B.HEADER_BYTES, length);
    whole.set(chunk.subarray(0, Math.min(length, total - received)), received);
    received += length;
    Atomics.store(i32, B.ACK, piece);
    Atomics.notify(i32, B.ACK);
    if (received >= total) return { kind: "result", bytes: whole };
  }
}

/** What a thread needs to start, in both the engine's message to the page and the page's to the worker. */
interface ThreadStartFields {
  /** The thread's number, unique within the engine worker. */
  readonly id: number;
  /** The Lua state that started it: `world`, or a plugin's id. */
  readonly owner: string;
  /** The code: Lua source or bytecode, as `llthreads2.new` was given it. */
  readonly code: Bytes;
  /** The arguments, as a value list (`encodeValueList`). */
  readonly args: Bytes;
  /** The thread block (`THREAD_BLOCK.BYTES`). */
  readonly block: SharedArrayBuffer;
  /** The engine's wake cell (4 bytes). */
  readonly wake: SharedArrayBuffer;
  /** The thread VM's stop signal (`STOP_SIGNAL.BYTES`). */
  readonly stop: SharedArrayBuffer;
  /** The thread's answer window to the page, for its web requests (`ANSWER_WINDOW.BYTES`). */
  readonly answer: SharedArrayBuffer;
  /** The thread's file-call window to the engine (`FILE_WINDOW.BYTES`). */
  readonly files: SharedArrayBuffer;
  /** Whether anyone can collect the results: the worker waits for `join` if so, and ends at once if not. */
  readonly joinable: boolean;
}

/**
 * Engine to page: start a worker for a thread (or queue it behind the page's
 * cap). `code` and `args` are made for this message and handed over.
 */
export interface ThreadStartMessage extends MessageBase<"threadStart">, ThreadStartFields {}

/** Engine to page: end this thread's worker, whatever it is doing (or still queued for). */
export interface ThreadEndMessage extends MessageBase<"threadEnd"> {
  readonly id: number;
}

/** Page to a thread's worker: run this thread. The same contents as `threadStart`. */
export interface ThreadRunMessage extends MessageBase<"threadRun">, ThreadStartFields {}

/**
 * A thread's worker to the page: the thread is done and its worker can end.
 * `failure` is present when the worker could not run the thread at all: the
 * page marks the thread ended with that reason.
 */
export interface ThreadDoneMessage extends MessageBase<"threadDone"> {
  readonly id: number;
  readonly failure?: string;
}

/**
 * A thread's worker to the page, and the page to the engine: the thread has
 * a file call waiting in its window.
 */
export interface ThreadFilesMessage extends MessageBase<"threadFiles"> {
  readonly id: number;
}

/** What a thread's worker posts to the page: its end, its file calls, and the asks of its web requests. */
export type ThreadToPage =
  | ThreadDoneMessage
  | ThreadFilesMessage
  | AskMessage
  | PausedMessage
  | ResumedMessage
  | AskAckMessage;

const startFields = {
  id: s.integer,
  owner: s.string,
  code: s.bytes,
  args: s.bytes,
  block: s.shared,
  wake: s.shared,
  stop: s.shared,
  answer: s.shared,
  files: s.shared,
  joinable: s.boolean,
} as const;

/** Checks the sizes of the buffers, which `s.shared` does not. */
function checkSizes(value: Record<string, unknown>, path: string): string[] {
  const out: string[] = [];
  const size = (name: string, least: number): void => {
    const buffer = value[name];
    if (buffer instanceof SharedArrayBuffer && buffer.byteLength < least) {
      out.push(`${path}.${name}: needs at least ${least} bytes, has ${buffer.byteLength}`);
    }
  };
  size("block", THREAD_BLOCK.BYTES);
  size("wake", 4);
  size("stop", STOP_SIGNAL.BYTES);
  size("answer", ANSWER_WINDOW.BYTES);
  size("files", FILE_WINDOW.BYTES);
  return out;
}

export const threadStartSchema = s.refined(
  s.object({ ...envelopeFields("threadStart"), ...startFields }),
  checkSizes,
);
export const threadEndSchema = s.object({ ...envelopeFields("threadEnd"), id: s.integer });
export const threadRunSchema = s.refined(
  s.object({ ...envelopeFields("threadRun"), ...startFields }),
  checkSizes,
);
export const threadFilesSchema = s.object({ ...envelopeFields("threadFiles"), id: s.integer });
export const threadDoneSchema = s.object({
  ...envelopeFields("threadDone"),
  id: s.integer,
  failure: s.optional(s.string),
});

/** The run message for a start message: the same contents, the worker's own kind. */
export function runMessageFor(m: ThreadStartMessage): ThreadRunMessage {
  return { ...m, kind: "threadRun" };
}

export const threadAgree: [
  s.Equal<s.Infer<typeof threadStartSchema>, ThreadStartMessage>,
  s.Equal<s.Infer<typeof threadEndSchema>, ThreadEndMessage>,
  s.Equal<s.Infer<typeof threadRunSchema>, ThreadRunMessage>,
  s.Equal<s.Infer<typeof threadDoneSchema>, ThreadDoneMessage>,
  s.Equal<s.Infer<typeof threadFilesSchema>, ThreadFilesMessage>,
] = [true, true, true, true, true];
