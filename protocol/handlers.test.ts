// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Proof that the handler check (handlers.ts) works at compile time.
//
// Each `@ts-expect-error` below marks a declaration the compiler must refuse.
// If the check ever stopped working, the compiler would find nothing to
// refuse there, report the directive as unused, and `tsc -p protocol` (a
// gate stage) would fail. The run-time test only makes Node load the file.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EngineHandlers, PageHandlers } from "./handlers.ts";

const ignore = (): void => {};

/** Every handler the engine needs. */
const complete = {
  start: ignore,
  openWorld: ignore,
  closeWorld: ignore,
  connect: ignore,
  disconnect: ignore,
  command: ignore,
  pageState: ignore,
  pointer: ignore,
  request: ignore,
  persistenceResult: ignore,
  accelerator: ignore,
  commandLine: ignore,
  selection: ignore,
  soundEnded: ignore,
  fontWanted: ignore,
  notepadAction: ignore,
  sendToWorld: ignore,
  debugPackets: ignore,
  pageCommand: ignore,
  threadFiles: ignore,
} satisfies EngineHandlers;

const { request: _dropped, ...missingOne } = complete;

// @ts-expect-error -- the engine has no handler for `request`, which the page sends.
const missing: EngineHandlers = missingOne;

const extra = {
  ...complete,
  // @ts-expect-error -- `teleport` is not a message the page sends.
  teleport: ignore,
} satisfies EngineHandlers;

const wrongType = {
  ...complete,
  // @ts-expect-error -- the `pointer` handler must take a pointer message.
  pointer: (m: { readonly kind: "command" }) => void m,
} satisfies EngineHandlers;

// @ts-expect-error -- a page with no handlers at all handles none of the engine's messages.
const empty: PageHandlers = {};

test("the handler declarations above are refused by the compiler", () => {
  // At run time these are ordinary objects; the checks happened in tsc.
  assert.equal(Object.keys(missing).length, 19);
  assert.equal(Object.keys(extra).length, 21);
  assert.equal(typeof wrongType.pointer, "function");
  assert.equal(Object.keys(empty).length, 0);
});
