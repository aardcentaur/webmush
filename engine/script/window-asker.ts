// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Waiting for the page: the asker the world functions use for dialogs, menus
// and the clipboard. It posts an `ask` and a `paused` message, then sleeps on
// the shared answer window until the page has written the answer, reading a
// large answer in pieces and acknowledging each piece with `askAck` (the
// page writes the next piece only after it). When the whole answer is read it
// posts `resumed` and returns answered, cancelled or stopped.
//
// Nothing else in the engine runs while it sleeps: no timer, no trigger, no
// incoming line. The page stays free; its stop control sets the stop signal
// and then writes the status "stopped" here, which wakes the worker; the
// stop signal then ends the script as any stopped script ends.
//
// Without shared memory there is no answer window and no asker: the world
// functions that would wait raise a Lua error at once.
//
// The sleep itself (`Atomics.wait`) is passed in, so this runs in Node's
// tests with a page that answers from inside `post`.

import type { Asker, AskMessage, AskRequest } from "../../protocol/ask.ts";
import { ANSWER_WINDOW } from "../../protocol/ask.ts";
import { decodeAnswer, takePiece } from "../../protocol/answer.ts";
import { PROTOCOL_VERSION } from "../../protocol/envelope.ts";
import type { EngineToPage } from "../../protocol/messages.ts";
import type { PageAnswer, PageAsker } from "../api/script.ts";

export interface WindowAskerOptions {
  /** The answer window the page made (`ANSWER_WINDOW.BYTES` long). */
  readonly window: SharedArrayBuffer;
  /** Posts a message to the page. */
  readonly post: (message: EngineToPage) => void;
  /**
   * Sleeps while `i32[index]` still holds `value`: `Atomics.wait` in the
   * worker. Returns at once if it no longer holds it.
   */
  readonly wait: (i32: Int32Array, index: number, value: number) => void;
  /** Called before each ask is posted: whatever must reach the page first (changed miniwindows). */
  readonly beforeAsk?: () => void;
  /** Called with each ask as it ends, for the worker's own record. */
  readonly onEnd?: (ask: AskMessage, answer: PageAnswer, pieces: number) => void;
  /** Asked each time `wait` returns with nothing for this ask: true ends the ask as stopped. */
  readonly stopped?: () => boolean;
}

export class WindowAsker implements PageAsker {
  readonly #o: WindowAskerOptions;
  readonly #header: Int32Array;
  #next = 1;
  /** The ask now waiting, or null. */
  waiting: number | null = null;

  constructor(options: WindowAskerOptions) {
    if (options.window.byteLength < ANSWER_WINDOW.BYTES) {
      throw new RangeError(`the answer window needs ${ANSWER_WINDOW.BYTES} bytes`);
    }
    this.#o = options;
    this.#header = new Int32Array(options.window, 0, ANSWER_WINDOW.HEADER_BYTES / 4);
  }

  ask(request: AskRequest, from: Asker): PageAnswer {
    const o = this.#o;
    const W = ANSWER_WINDOW;
    const id = this.#next++;
    o.beforeAsk?.();
    // A stale piece left in the window (the page stopped an ask the worker
    // had already finished reading) is not this ask's answer.
    Atomics.store(this.#header, W.SIGNAL, W.SIGNAL_EMPTY);
    const message: AskMessage = { version: PROTOCOL_VERSION, kind: "ask", id, from, request };
    this.waiting = id;
    o.post(message);
    o.post({ version: PROTOCOL_VERSION, kind: "paused", ask: id });
    let whole: Uint8Array | null = null;
    let received = 0;
    let pieces = 0;
    try {
      for (;;) {
        o.wait(this.#header, W.SIGNAL, W.SIGNAL_EMPTY);
        const piece = takePiece(o.window);
        if (piece === null || piece.ask !== id) {
          if (o.stopped?.() !== true) continue;
          const answer: PageAnswer = { status: "stopped" };
          o.post({ version: PROTOCOL_VERSION, kind: "resumed", ask: id, status: "stopped" });
          o.onEnd?.(message, answer, pieces);
          return answer;
        }
        pieces++;
        if (piece.status !== "answered") {
          const answer: PageAnswer = { status: piece.status };
          o.post({ version: PROTOCOL_VERSION, kind: "resumed", ask: id, status: piece.status });
          o.onEnd?.(message, answer, pieces);
          return answer;
        }
        if (whole === null || whole.length !== piece.total) {
          whole = new Uint8Array(piece.total);
          received = 0;
        }
        whole.set(piece.bytes, piece.offset);
        received = Math.max(received, piece.offset + piece.bytes.length);
        if (received < piece.total) {
          o.post({ version: PROTOCOL_VERSION, kind: "askAck", ask: id, received });
          continue;
        }
        const answer: PageAnswer = { status: "answered", value: decodeAnswer(whole) };
        o.post({ version: PROTOCOL_VERSION, kind: "resumed", ask: id, status: "answered" });
        o.onEnd?.(message, answer, pieces);
        return answer;
      }
    } finally {
      this.waiting = null;
    }
  }
}
