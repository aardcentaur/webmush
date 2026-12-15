// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The answer value's bytes (the tagged format `ANSWER_VALUE_TAG` in ask.ts
// documents) and the worker's side of the answer window. The page encodes,
// the worker decodes and takes pieces; both import this one implementation so
// the two sides cannot drift apart.

import type { AnswerValue, AskStatus } from "./ask.ts";
import { ANSWER_STATUS, ANSWER_VALUE_TAG, ANSWER_WINDOW } from "./ask.ts";

const T = ANSWER_VALUE_TAG;

function encodedSize(value: AnswerValue): number {
  if (value === null || typeof value === "boolean") return 1;
  if (typeof value === "number") return 9;
  if (value instanceof Uint8Array) return 5 + value.length;
  let n = 1 + 4 + 4;
  for (const v of value.array) n += encodedSize(v);
  for (const [k, v] of value.keyed) n += encodedSize(k) + encodedSize(v);
  return n;
}

/** The bytes of a value in the answer format (one tag byte, then the value; little-endian). */
export function encodeAnswer(value: AnswerValue): Uint8Array {
  const out = new Uint8Array(encodedSize(value));
  const view = new DataView(out.buffer);
  let at = 0;
  const write = (v: AnswerValue): void => {
    if (v === null) out[at++] = T.NIL;
    else if (v === false) out[at++] = T.FALSE;
    else if (v === true) out[at++] = T.TRUE;
    else if (typeof v === "number") {
      out[at++] = T.NUMBER;
      view.setFloat64(at, v, true);
      at += 8;
    } else if (v instanceof Uint8Array) {
      out[at++] = T.BYTES;
      view.setUint32(at, v.length, true);
      at += 4;
      out.set(v, at);
      at += v.length;
    } else {
      out[at++] = T.TABLE;
      view.setUint32(at, v.array.length, true);
      at += 4;
      for (const item of v.array) write(item);
      view.setUint32(at, v.keyed.length, true);
      at += 4;
      for (const [k, item] of v.keyed) {
        write(k);
        write(item);
      }
    }
  };
  write(value);
  return out;
}

/** The value of some bytes in the answer format. Throws on bytes that are not one value. */
export function decodeAnswer(bytes: Uint8Array): AnswerValue {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const need = (n: number): void => {
    if (at + n > bytes.length) throw new Error("answer value: ran out of bytes");
  };
  const read = (): AnswerValue => {
    need(1);
    const tag = bytes[at++];
    switch (tag) {
      case T.NIL:
        return null;
      case T.FALSE:
        return false;
      case T.TRUE:
        return true;
      case T.NUMBER: {
        need(8);
        const n = view.getFloat64(at, true);
        at += 8;
        return n;
      }
      case T.BYTES: {
        need(4);
        const n = view.getUint32(at, true);
        at += 4;
        need(n);
        const out = bytes.slice(at, at + n);
        at += n;
        return out;
      }
      case T.TABLE: {
        need(4);
        const n = view.getUint32(at, true);
        at += 4;
        const array: AnswerValue[] = [];
        for (let i = 0; i < n; i++) array.push(read());
        need(4);
        const m = view.getUint32(at, true);
        at += 4;
        const keyed: (readonly [AnswerValue, AnswerValue])[] = [];
        for (let i = 0; i < m; i++) {
          const k = read();
          keyed.push([k, read()]);
        }
        return { kind: "table", array, keyed };
      }
      default:
        throw new Error(`answer value: unknown tag ${tag}`);
    }
  };
  const value = read();
  if (at !== bytes.length) throw new Error("answer value: bytes left over");
  return value;
}

/** One piece of an answer, as the worker reads it from the window. */
export interface WindowPiece {
  readonly ask: number;
  readonly status: AskStatus;
  readonly total: number;
  readonly offset: number;
  readonly bytes: Uint8Array;
}

/**
 * What a worker does on waking: read the piece in the window, copy it, and
 * mark the window empty. Returns null if the window is empty.
 */
export function takePiece(window: SharedArrayBuffer): WindowPiece | null {
  const W = ANSWER_WINDOW;
  const h = new Int32Array(window, 0, W.HEADER_BYTES / 4);
  if (Atomics.load(h, W.SIGNAL) !== W.SIGNAL_READY) return null;
  const statusNumber = Atomics.load(h, W.STATUS);
  const status = (Object.keys(ANSWER_STATUS) as AskStatus[]).find(
    (k) => ANSWER_STATUS[k] === statusNumber,
  );
  if (status === undefined) throw new Error(`answer window: bad status ${statusNumber}`);
  const length = Atomics.load(h, W.LENGTH);
  const piece = {
    ask: Atomics.load(h, W.ASK),
    status,
    total: Atomics.load(h, W.TOTAL),
    offset: Atomics.load(h, W.OFFSET),
    bytes: new Uint8Array(window, W.HEADER_BYTES, length).slice(),
  };
  Atomics.store(h, W.SIGNAL, W.SIGNAL_EMPTY);
  return piece;
}
