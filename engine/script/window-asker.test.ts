// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The worker's asker against a scripted page: the page answers from inside
// `post` (as soon as it sees `ask` or `askAck`), so the worker's real
// `Atomics.wait` returns at once. The page's side of the answer window is
// written here with the layout protocol/ask.ts gives, and the value with the
// shared encoder.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AnswerValue, AskRequest, AskStatus } from "../../protocol/ask.ts";
import { ANSWER_STATUS, ANSWER_WINDOW } from "../../protocol/ask.ts";
import { encodeAnswer } from "../../protocol/answer.ts";
import type { EngineToPage } from "../../protocol/messages.ts";
import { WindowAsker } from "./window-asker.ts";

const W = ANSWER_WINDOW;
const enc = new TextEncoder();

const INPUTBOX: AskRequest = {
  type: "inputbox",
  message: enc.encode("Name?"),
  title: enc.encode("Test"),
  default: enc.encode(""),
  font: enc.encode(""),
  fontSize: 9,
  extra: {
    boxWidth: 0,
    boxHeight: 0,
    promptWidth: 0,
    promptHeight: 0,
    replyWidth: 0,
    replyHeight: 0,
    maxLength: 0,
    readOnly: false,
    okLabel: enc.encode(""),
    cancelLabel: enc.encode(""),
    okWidth: 0,
    cancelWidth: 0,
    noDefault: false,
  },
  validate: false,
};
const FROM = { plugin: null };

/** Writes one piece as the page does: data, header, then the signal and a wake. */
function writePiece(
  window: SharedArrayBuffer,
  ask: number,
  status: AskStatus,
  bytes: Uint8Array,
  offset: number,
): number {
  const h = new Int32Array(window, 0, W.HEADER_BYTES / 4);
  const length = Math.min(W.DATA_BYTES, bytes.length - offset);
  new Uint8Array(window, W.HEADER_BYTES, length).set(bytes.subarray(offset, offset + length));
  Atomics.store(h, W.ASK, ask);
  Atomics.store(h, W.STATUS, ANSWER_STATUS[status]);
  Atomics.store(h, W.TOTAL, bytes.length);
  Atomics.store(h, W.OFFSET, offset);
  Atomics.store(h, W.LENGTH, length);
  Atomics.store(h, W.SIGNAL, W.SIGNAL_READY);
  Atomics.notify(h, W.SIGNAL);
  return length;
}

/** A page that answers each ask with `answer` (or a status), piece by piece. */
function page(
  answer: AnswerValue | "cancelled" | "stopped",
  before?: (w: SharedArrayBuffer) => void,
) {
  const window = new SharedArrayBuffer(W.BYTES);
  const posted: EngineToPage[] = [];
  let bytes: Uint8Array = new Uint8Array(0);
  let at = 0;
  let waits = 0;
  const asker = new WindowAsker({
    window,
    post: (m) => {
      posted.push(m);
      if (m.kind === "ask") {
        before?.(window);
        if (answer === "cancelled" || answer === "stopped") {
          writePiece(window, m.id, answer, new Uint8Array(0), 0);
        } else {
          bytes = encodeAnswer(answer);
          at = writePiece(window, m.id, "answered", bytes, 0);
        }
      } else if (m.kind === "askAck") {
        assert.equal(m.received, at, "the worker acknowledges exactly what it has read");
        at += writePiece(window, m.ask, "answered", bytes, at);
      }
    },
    wait: (i32, index, value) => {
      waits++;
      // Never sleep in a test: the page has always answered by now.
      assert.notEqual(Atomics.load(i32, index), value, "the worker would sleep forever");
      Atomics.wait(i32, index, value, 0);
    },
  });
  return { asker, posted, kinds: () => posted.map((m) => m.kind), waits: () => waits };
}

test("an answer in one piece: ask, paused, then resumed with the value", () => {
  const p = page(enc.encode("Gandalf"));
  const r = p.asker.ask(INPUTBOX, FROM);
  assert.deepEqual(r, { status: "answered", value: enc.encode("Gandalf") });
  assert.deepEqual(p.kinds(), ["ask", "paused", "resumed"]);
  const ask = p.posted[0] as Extract<EngineToPage, { kind: "ask" }>;
  assert.equal(ask.request.type, "inputbox");
  assert.equal(p.asker.waiting, null);
});

test("an empty string is an answer, distinct from cancel", () => {
  assert.deepEqual(page(enc.encode("")).asker.ask(INPUTBOX, FROM), {
    status: "answered",
    value: new Uint8Array(0),
  });
  const c = page("cancelled");
  assert.deepEqual(c.asker.ask(INPUTBOX, FROM), { status: "cancelled" });
  assert.deepEqual(c.kinds(), ["ask", "paused", "resumed"]);
});

test("stopped from the page ends the wait with the status stopped", () => {
  const p = page("stopped");
  assert.deepEqual(p.asker.ask(INPUTBOX, FROM), { status: "stopped" });
  const last = p.posted.at(-1) as Extract<EngineToPage, { kind: "resumed" }>;
  assert.equal(last.status, "stopped");
});

test("a large answer arrives in pieces, each acknowledged, byte-exact", () => {
  for (const size of [W.DATA_BYTES - 5, W.DATA_BYTES - 4, 1024 * 1024]) {
    const big = new Uint8Array(size);
    for (let i = 0; i < size; i++) big[i] = (i * 7 + 3) & 0xff;
    const p = page(big);
    const r = p.asker.ask(INPUTBOX, FROM);
    assert.equal(r.status, "answered");
    assert.deepEqual((r as { value: Uint8Array }).value, big);
    const acks = p.posted.filter((m) => m.kind === "askAck").length;
    // 5 bytes of tag and length come before the text
    assert.equal(acks, Math.ceil((size + 5) / W.DATA_BYTES) - 1, `acks for ${size} bytes`);
  }
});

test("a piece written for another ask is skipped, and the wait goes on", () => {
  const window = new SharedArrayBuffer(W.BYTES);
  let id = 0;
  let waits = 0;
  const asker = new WindowAsker({
    window,
    post: (m) => {
      if (m.kind === "ask") {
        id = m.id;
        // the page stops an ask that has already ended: a piece for ask 99
        writePiece(window, 99, "stopped", new Uint8Array(0), 0);
      }
    },
    wait: (i32, index, value) => {
      waits++;
      // the second time the worker waits, the real answer arrives
      if (waits === 2) writePiece(window, id, "answered", encodeAnswer(enc.encode("real")), 0);
      Atomics.wait(i32, index, value, 0);
    },
  });
  assert.deepEqual(asker.ask(INPUTBOX, FROM), { status: "answered", value: enc.encode("real") });
  assert.equal(waits, 2);
});

test("tables and numbers come back in the Lua value form", () => {
  const value: AnswerValue = {
    kind: "table",
    array: [1, 2.5, true],
    keyed: [[enc.encode("k"), null]],
  };
  assert.deepEqual(page(value).asker.ask(INPUTBOX, FROM), { status: "answered", value });
});

test("each ask has its own id; the window must be big enough", () => {
  const p = page(1);
  p.asker.ask(INPUTBOX, FROM);
  p.asker.ask(INPUTBOX, FROM);
  const ids = p.posted.filter((m) => m.kind === "ask").map((m) => (m as { id: number }).id);
  assert.deepEqual(ids, [1, 2]);
  assert.throws(
    () => new WindowAsker({ window: new SharedArrayBuffer(64), post: () => {}, wait: () => {} }),
    RangeError,
  );
});
