// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Answering a script that waits: writing the value's bytes into the shared
// answer window piece by piece. The value's encoding, and the worker's side
// of the window, are in protocol/answer.ts.

import type { AskStatus } from "../protocol/ask.ts";
import { ANSWER_STATUS, ANSWER_WINDOW } from "../protocol/ask.ts";

interface Answering {
  readonly ask: number;
  readonly status: AskStatus;
  readonly bytes: Uint8Array;
  /** Bytes written so far (the next piece starts here). */
  sent: number;
  /** The player stopped the script while a piece was outstanding. */
  stopAfterAck: boolean;
}

/** An answer or a stop not yet written, because the window was not empty. */
interface Pending {
  readonly ask: number;
  readonly status: AskStatus;
  readonly bytes: Uint8Array;
}

/** How long the page waits before looking again at a window that was not empty, in milliseconds. */
export const ANSWER_RETRY_MS = 10;

/**
 * Writes answers into the shared answer window and wakes the worker.
 *
 * The page writes a piece only while the window is empty; for an answer
 * longer than one window it writes the next piece only after the worker's
 * acknowledgement, so a piece is never overwritten before it is read. The
 * page never waits: each step is a call made when the player answers or when
 * an acknowledgement arrives, or a short timer (`later`) while an answer
 * waits for the window to empty.
 *
 * The window can hold a piece the worker has not read when the page answers
 * or stops an ask: a stale "stopped" written for another ask that the worker
 * had already finished reading, which the worker throws away as soon as it
 * wakes. That piece is never written over (the worker may be part way
 * through reading it, and would read a mixture of two pieces); the answer
 * or the stop is kept and written as soon as the window is empty.
 */
export class AnswerWriter {
  readonly #header: Int32Array;
  readonly #data: Uint8Array;
  readonly #later: (run: () => void, ms: number) => void;
  #current: Answering | null = null;
  #pending: Pending | null = null;
  #retrying = false;
  /**
   * Asks a stop was given for, until the worker says it resumed from them:
   * "stopped" is written at most once for an ask, so that a second press
   * cannot leave a stale piece in the window for the worker's next ask.
   */
  readonly #stopped = new Set<number>();

  constructor(window: SharedArrayBuffer, later: (run: () => void, ms: number) => void) {
    if (window.byteLength < ANSWER_WINDOW.BYTES) {
      throw new Error(`the answer window needs ${ANSWER_WINDOW.BYTES} bytes`);
    }
    this.#header = new Int32Array(window, 0, ANSWER_WINDOW.HEADER_BYTES / 4);
    this.#data = new Uint8Array(window, ANSWER_WINDOW.HEADER_BYTES, ANSWER_WINDOW.DATA_BYTES);
    this.#later = later;
  }

  /** The ask being answered, while an answer waits for the window or pieces remain to be written. */
  get answering(): number | null {
    if (this.#pending !== null) return this.#pending.ask;
    const c = this.#current;
    return c !== null && c.sent < c.bytes.length ? c.ask : null;
  }

  /**
   * Answers an ask: writes the first (or only) piece and wakes the worker.
   * `bytes` is the encoded value when answered, empty otherwise. Returns
   * false if the window still held a stale piece for another ask: the answer is
   * then kept and written as soon as the worker has taken that piece.
   */
  answer(ask: number, status: AskStatus, bytes: Uint8Array = new Uint8Array(0)): boolean {
    const value = status === "answered" ? bytes : new Uint8Array(0);
    if (!this.#empty()) {
      this.#keep({ ask, status, bytes: value });
      return false;
    }
    this.#pending = null;
    this.#begin(ask, status, value);
    return true;
  }

  /**
   * The worker copied a piece and holds `received` bytes: write the next, or
   * the "stopped" status if the player stopped meanwhile. An acknowledgement
   * for another ask is ignored.
   */
  acknowledged(ask: number, received: number): void {
    const c = this.#current;
    if (c === null || c.ask !== ask) return;
    if (c.stopAfterAck) {
      this.#current = null;
      this.#writeStatus(ask, "stopped");
      return;
    }
    if (received >= c.bytes.length) return;
    c.sent = Math.max(0, received);
    this.#writePiece(c);
  }

  /**
   * Ends a waiting ask with "stopped", once per ask: at once if no piece is
   * outstanding; after the worker acknowledges the outstanding piece
   * otherwise; as soon as the window is empty if it held a stale piece for
   * another ask (in place of an answer still waiting for it). Nothing is
   * written if the whole answer is already in the window, or if this ask
   * was stopped already and the worker has not yet said it resumed.
   */
  stop(ask: number): void {
    if (this.#stopped.has(ask)) return;
    this.#stopped.add(ask);
    const c = this.#current;
    if (c !== null && c.ask === ask) {
      if (c.sent < c.bytes.length) c.stopAfterAck = true;
      return;
    }
    const stopped: Pending = { ask, status: "stopped", bytes: new Uint8Array(0) };
    if (this.#empty()) {
      this.#pending = null;
      this.#writeStatus(ask, "stopped");
    } else {
      this.#keep(stopped);
    }
  }

  /** The worker has resumed from an ask: forget it, and anything still waiting to answer it. */
  resumed(ask: number): void {
    if (this.#current?.ask === ask) this.#current = null;
    if (this.#pending?.ask === ask) this.#pending = null;
    this.#stopped.delete(ask);
  }

  /** The engine is gone: nothing more is written. */
  gone(): void {
    this.#current = null;
    this.#pending = null;
    this.#stopped.clear();
  }

  #empty(): boolean {
    return Atomics.load(this.#header, ANSWER_WINDOW.SIGNAL) === ANSWER_WINDOW.SIGNAL_EMPTY;
  }

  #begin(ask: number, status: AskStatus, bytes: Uint8Array): void {
    this.#current = { ask, status, bytes, sent: 0, stopAfterAck: false };
    this.#writePiece(this.#current);
  }

  /** Keeps an answer or a stop until the window is empty (one at a time: the newest wins). */
  #keep(pending: Pending): void {
    this.#pending = pending;
    this.#retry();
  }

  #retry(): void {
    if (this.#retrying) return;
    this.#retrying = true;
    this.#later(() => {
      this.#retrying = false;
      this.#flush();
    }, ANSWER_RETRY_MS);
  }

  #flush(): void {
    const p = this.#pending;
    if (p === null) return;
    if (!this.#empty()) {
      this.#retry();
      return;
    }
    this.#pending = null;
    if (p.status === "stopped") this.#writeStatus(p.ask, "stopped");
    else this.#begin(p.ask, p.status, p.bytes);
  }

  #writePiece(c: Answering): void {
    const length = Math.min(ANSWER_WINDOW.DATA_BYTES, c.bytes.length - c.sent);
    this.#data.set(c.bytes.subarray(c.sent, c.sent + length));
    this.#publish(c.ask, c.status, c.bytes.length, c.sent, length);
    c.sent += length;
  }

  #writeStatus(ask: number, status: AskStatus): void {
    this.#publish(ask, status, 0, 0, 0);
  }

  #publish(ask: number, status: AskStatus, total: number, offset: number, length: number): void {
    const h = this.#header;
    const W = ANSWER_WINDOW;
    Atomics.store(h, W.ASK, ask);
    Atomics.store(h, W.STATUS, ANSWER_STATUS[status]);
    Atomics.store(h, W.TOTAL, total);
    Atomics.store(h, W.OFFSET, offset);
    Atomics.store(h, W.LENGTH, length);
    Atomics.store(h, W.SIGNAL, W.SIGNAL_READY);
    Atomics.notify(h, W.SIGNAL);
  }
}
