// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The pattern for receiving messages, for engine/ and ui/ to copy.
// Copy `receive` and `dispatch`, then write one handler per
// kind in an object declared with `satisfies PageHandlers<...>` (in ui/) or
// `satisfies EngineHandlers<...>` (in engine/). The compiler fails if a kind
// has no handler, or a handler has no kind (handlers.test.ts shows both).
// This file is also a test, so the pattern is checked and run by the gate.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isEnvelope, PROTOCOL_VERSION } from "./envelope.ts";
import type { EngineHandlers, Handlers, PageHandlers } from "./handlers.ts";
import type { EngineToPage, PageToEngine } from "./messages.ts";
import { ENGINE_TO_PAGE, PAGE_TO_ENGINE } from "./messages.ts";

/**
 * Calls the handler for a message's kind. The cast is the one place the
 * compiler cannot follow (it does not relate `handlers[kind]` to `message`);
 * `Handlers` has already checked that each handler takes its own kind.
 */
function dispatch<M extends { readonly kind: string }, C>(
  handlers: Handlers<M, C>,
  message: M,
  context: C,
): void {
  const handler = handlers[message.kind as M["kind"]] as (message: M, context: C) => void;
  handler(message, context);
}

/**
 * What a side does with anything it receives; call it
 * with the union spelt out, `receive<EngineToPage, PageContext>(...)` on the
 * page. A value
 * with another version is a version mismatch, reported; an unknown kind is
 * ignored and logged, never fatal; anything else goes to its handler.
 */
function receive<M extends { readonly kind: string }, C>(
  handlers: Handlers<M, C>,
  value: unknown,
  context: C,
  report: { mismatch(value: unknown): void; unknown(value: unknown): void },
): void {
  if (!isEnvelope(value)) {
    report.mismatch(value);
    return;
  }
  if (!Object.hasOwn(handlers, value.kind)) {
    report.unknown(value);
    return;
  }
  dispatch(handlers, value as unknown as M, context);
}

// --- The page's side (ui/) -------------------------------------------------

interface PageContext {
  readonly seen: string[];
}

const pageHandlers = {
  ready: (m, c) => c.seen.push(`ready with ${m.worlds.length} worlds`),
  failed: (m, c) => c.seen.push(`failed: ${m.reason}`),
  exportOnly: (m, c) => c.seen.push(`export only: ${m.files} files in ${m.folders} folders`),
  lines: (m, c) => c.seen.push(`${m.changes.length} line changes`),
  status: (m, c) => c.seen.push(`status ${m.connection.state}`),
  ask: (m, c) => c.seen.push(`ask ${m.id} ${m.request.type}`),
  paused: (m, c) => c.seen.push(`paused ${m.ask}`),
  resumed: (m, c) => c.seen.push(`resumed ${m.ask} ${m.status}`),
  askAck: (m, c) => c.seen.push(`ack ${m.ask} ${m.received}`),
  surface: (m, c) => c.seen.push(`surface ${m.change.op}`),
  sound: (m, c) => c.seen.push(`sound ${m.sound.op}`),
  notify: (m, c) => c.seen.push(`notice ${m.notice.notice}`),
  engineRestarting: (_m, c) => c.seen.push("restarting"),
  engineRestarted: (_m, c) => c.seen.push("restarted"),
  effect: (m, c) => c.seen.push(`effect ${m.effect.effect}`),
  reply: (m, c) => c.seen.push(`reply ${m.id} ${m.op} ${m.outcome}`),
  log: (m, c) => c.seen.push(`log ${m.level}`),
  storageSpace: (m, c) => c.seen.push(`storage ${m.level}`),
  requestPersistence: (_m, c) => c.seen.push("asked to keep the data"),
  fontFile: (m, c) => c.seen.push(`font file ${m.answer.kind}`),
  notepad: (m, c) => c.seen.push(`${m.changes.length} notepad changes`),
  threadStart: (m, c) => c.seen.push(`thread ${m.id} starts`),
  threadEnd: (m, c) => c.seen.push(`thread ${m.id} ends`),
} satisfies PageHandlers<PageContext>;

// --- The engine's side (engine/) -------------------------------------------

interface EngineContext {
  readonly seen: string[];
}

const engineHandlers = {
  start: (m, c) => c.seen.push(`start, isolated ${m.found.crossOriginIsolated}`),
  openWorld: (_m, c) => c.seen.push("open world"),
  closeWorld: (_m, c) => c.seen.push("close world"),
  connect: (_m, c) => c.seen.push("connect"),
  disconnect: (_m, c) => c.seen.push("disconnect"),
  command: (m, c) => c.seen.push(`command ${m.origin}`),
  pageState: (m, c) => c.seen.push(`page ${m.page.output.columns} columns`),
  pointer: (m, c) => c.seen.push(`pointer ${m.event}`),
  request: (m, c) => c.seen.push(`request ${m.id} ${m.request.op}`),
  persistenceResult: (m, c) => c.seen.push(`kept ${m.granted}`),
  accelerator: (m, c) => c.seen.push(`key ${m.key}`),
  commandLine: (m, c) => c.seen.push(`command line ${m.text.length} bytes`),
  selection: (m, c) => c.seen.push(`selection ${m.selection === null ? "none" : "made"}`),
  soundEnded: (m, c) => c.seen.push(`sound ${m.buffer} ended`),
  fontWanted: (m, c) => c.seen.push(`font wanted, bold ${m.bold}`),
  notepadAction: (m, c) => c.seen.push(`notepad ${m.action.op}`),
  sendToWorld: (m, c) => c.seen.push(`send ${m.action.op}`),
  debugPackets: (m, c) => c.seen.push(`debug packets ${m.on}`),
  pageCommand: (m, c) => c.seen.push(`page command ${m.command}`),
  threadFiles: (m, c) => c.seen.push(`thread files ${m.id}`),
} satisfies EngineHandlers<EngineContext>;

// --- Checks ----------------------------------------------------------------

test("each side's handlers cover exactly its received kinds", () => {
  assert.deepEqual(Object.keys(pageHandlers).sort(), Object.keys(ENGINE_TO_PAGE).sort());
  assert.deepEqual(Object.keys(engineHandlers).sort(), Object.keys(PAGE_TO_ENGINE).sort());
});

test("messages reach their handlers; unknown kinds and other versions are reported", () => {
  const page: PageContext = { seen: [] };
  const problems: string[] = [];
  const report = {
    mismatch: () => problems.push("mismatch"),
    unknown: (v: unknown) => problems.push(`unknown ${(v as { kind: string }).kind}`),
  };
  const fromEngine: EngineToPage = {
    version: PROTOCOL_VERSION,
    kind: "paused",
    ask: 7,
  };
  receive<EngineToPage, PageContext>(pageHandlers, fromEngine, page, report);
  receive<EngineToPage, PageContext>(
    pageHandlers,
    { version: PROTOCOL_VERSION, kind: "teleport" },
    page,
    report,
  );
  receive<EngineToPage, PageContext>(
    pageHandlers,
    { version: PROTOCOL_VERSION + 1, kind: "ready" },
    page,
    report,
  );
  assert.deepEqual(page.seen, ["paused 7"]);
  assert.deepEqual(problems, ["unknown teleport", "mismatch"]);

  const engine: EngineContext = { seen: [] };
  const fromPage: PageToEngine = {
    version: PROTOCOL_VERSION,
    kind: "command",
    text: new Uint8Array([108, 111, 111, 107]),
    origin: "typed",
  };
  receive<PageToEngine, EngineContext>(engineHandlers, fromPage, engine, report);
  assert.deepEqual(engine.seen, ["command typed"]);
});
