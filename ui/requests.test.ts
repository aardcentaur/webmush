// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The request client and the panel built on it; the words the page shows for
// the connection, the world and start-up; what the page finds at start.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER_WINDOW } from "../protocol/ask.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { RequestMessage } from "../protocol/requests.ts";
import type { CloseReason } from "../protocol/session.ts";
import { STOP_SIGNAL } from "../protocol/stop.ts";
import { loadPanel } from "./panel.ts";
import { RequestClient } from "./requests.ts";
import { createSharedBlocks, findingsFrom, pageStateFrom } from "./startup.ts";
import { asciiBytes } from "./text.ts";
import { describeCloseReason, describeFailure, describeWorld, sessionWarnings } from "./words.ts";

const V = PROTOCOL_VERSION;
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test("a reply settles its request whenever it comes; the page is never held up", async () => {
  const sent: RequestMessage[] = [];
  const logged: string[] = [];
  const client = new RequestClient(
    (m) => sent.push(m),
    (t) => logged.push(t),
  );
  let done = false;
  const reply = client.request<"listItems">({ op: "listItems", type: "alias", owner: null });
  void reply.then(() => (done = true));
  const other = client.request<"saveWorld">({ op: "saveWorld" });
  assert.deepEqual(
    sent.map((m) => [m.id, m.request.op]),
    [
      [1, "listItems"],
      [2, "saveWorld"],
    ],
  );
  await settle();
  assert.equal(done, false);
  // The second is answered first: replies may come in any order, and late.
  client.receive({
    version: V,
    kind: "reply",
    id: 2,
    op: "saveWorld",
    outcome: "ok",
    result: { savedAt: 5 },
  });
  client.receive({
    version: V,
    kind: "reply",
    id: 1,
    op: "listItems",
    outcome: "ok",
    result: { names: [asciiBytes("go")] },
  });
  const r1 = await reply;
  assert.ok(r1.outcome === "ok");
  assert.equal(r1.result.names.length, 1);
  assert.equal((await other).outcome, "ok");
  // A second reply to the same id, or one to no request, is logged and ignored.
  client.receive({ version: V, kind: "reply", id: 1, op: "listItems", outcome: "restarted" });
  client.receive({ version: V, kind: "reply", id: 99, op: "saveWorld", outcome: "restarted" });
  assert.equal(logged.length, 2);
  assert.equal(client.pendingCount, 0);
});

test("'engine restarted' answers pending requests; a later late reply is ignored", async () => {
  const client = new RequestClient(() => {});
  const a = client.request<"getItem">({
    op: "getItem",
    type: "alias",
    owner: null,
    name: asciiBytes("x"),
  });
  client.receive({ version: V, kind: "reply", id: 1, op: "getItem", outcome: "restarted" });
  assert.equal((await a).outcome, "restarted");
  const b = client.request<"saveWorld">({ op: "saveWorld" });
  client.engineGone();
  assert.equal((await b).outcome, "restarted");
  client.receive({
    version: V,
    kind: "reply",
    id: 2,
    op: "saveWorld",
    outcome: "ok",
    result: { savedAt: 1 },
  });
  assert.equal(client.pendingCount, 0);
});

test("the panel lists the four kinds of item and the storage use, and says why one is missing", async () => {
  const sent: RequestMessage[] = [];
  const client = new RequestClient((m) => sent.push(m));
  const panel = loadPanel(client, "utf-8");
  assert.deepEqual(
    sent.map((m) => (m.request.op === "listItems" ? m.request.type : m.request.op)),
    ["trigger", "alias", "timer", "variable", "storageUsage"],
  );
  for (const m of sent.slice(0, 3)) {
    client.receive({
      version: V,
      kind: "reply",
      id: m.id,
      op: "listItems",
      outcome: "ok",
      result: { names: [asciiBytes(`${m.id}`)] },
    });
  }
  client.receive({ version: V, kind: "reply", id: 4, op: "listItems", outcome: "restarted" });
  client.receive({
    version: V,
    kind: "reply",
    id: 5,
    op: "storageUsage",
    outcome: "ok",
    result: { used: 1024 * 1024, quota: null, persistent: true, evictionProtected: null },
  });
  const model = await panel;
  assert.deepEqual(
    model.sections.map((s) => s.names),
    [["1"], ["2"], ["3"], null],
  );
  assert.match(model.sections[3]?.problem ?? "", /restarted/);
  assert.equal(
    model.storage,
    "Your worlds and files use 1.0 MB. Whether this browser will keep them is not known.",
  );
});

test("every close reason has its own sentence with its code", () => {
  const reasons: CloseReason[] = [
    { kind: "client-closed", code: 1000 },
    { kind: "mud-closed", code: 4000 },
    { kind: "unknown-target", code: 4001 },
    { kind: "connect-failed", code: 4002, reason: "refused" },
    { kind: "connect-failed", code: 4002, reason: "timed out" },
    { kind: "connect-failed", code: 4002, reason: "no such host" },
    { kind: "connect-failed", code: 4002, reason: "unreachable" },
    { kind: "connect-failed", code: 4002, reason: "unknown" },
    { kind: "mud-error", code: 4003 },
    { kind: "too-many-connections", code: 4004 },
    { kind: "ping-timeout", code: 4005 },
    { kind: "proxy-shutdown", code: 1001 },
    { kind: "text-refused", code: 1003 },
    { kind: "message-too-big", code: 1009 },
    { kind: "connection-lost", code: 1006 },
  ];
  const texts = reasons.map(describeCloseReason);
  assert.equal(new Set(texts).size, reasons.length);
  reasons.forEach((r, i) => assert.ok(texts[i]?.includes(`(code ${r.code})`)));
  assert.match(texts[3] ?? "", /refused/);
});

test("the world and start-up failures in words", () => {
  assert.equal(
    describeWorld({ state: "failed", file: asciiBytes("w.mcl"), reason: "bad XML" }),
    "Could not open w.mcl: bad XML",
  );
  assert.match(describeFailure("elsewhere", ""), /another tab/);
  assert.match(describeFailure("module", "no wasm"), /could not be loaded\. no wasm$/);
});

test("what the page found decides the shared memory and the session warnings", () => {
  const isolated = findingsFrom({
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    workers: true,
    privateFileSystem: false,
  });
  const blocks = createSharedBlocks(isolated);
  assert.equal(blocks.stopSignal?.byteLength, STOP_SIGNAL.BYTES);
  assert.equal(blocks.answerWindow?.byteLength, ANSWER_WINDOW.BYTES);
  assert.deepEqual(
    sessionWarnings(isolated, ["not-persistent"]).map((w) => w.id),
    ["no-storage", "not-persistent"],
  );
  const bare = findingsFrom({
    crossOriginIsolated: true,
    sharedArrayBuffer: false,
    workers: true,
    privateFileSystem: true,
  });
  assert.equal(bare.crossOriginIsolated, false, "isolation without SharedArrayBuffer is no use");
  assert.deepEqual(createSharedBlocks(bare), { stopSignal: null, answerWindow: null });
});

test("the page state counts whole characters in whole pixels", () => {
  const s = pageStateFrom({
    width: 801.6,
    height: 600.2,
    fontFamily: "monospace",
    fontSize: 14,
    charWidth: 8.4,
    lineHeight: 17,
    focused: false,
    dark: false,
    devicePixelRatio: 2,
  });
  assert.deepEqual(s.output, { width: 802, height: 600, columns: 95, rows: 35 });
  assert.equal(s.colourScheme, "light");
});

test("the columns and rows are what fits where the text is drawn (padding, scroll bar, text rectangle)", () => {
  const base = {
    width: 800,
    height: 600,
    fontFamily: "monospace",
    fontSize: 14,
    charWidth: 8,
    lineHeight: 16,
    focused: true,
    dark: true,
    devicePixelRatio: 1,
  };
  assert.deepEqual(pageStateFrom(base).output, { width: 800, height: 600, columns: 100, rows: 37 });
  assert.deepEqual(pageStateFrom({ ...base, textWidth: 785, textHeight: 300 }).output, {
    width: 800,
    height: 600,
    columns: 98,
    rows: 18,
  });
});
