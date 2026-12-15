// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// SetClipboard: the arguments joined as MUSHclient joins them, given to the
// page's side as bytes, nothing returned and nothing waited for.

import assert from "node:assert/strict";
import { test } from "node:test";
import { testWorld } from "../world-testing.test.ts";
import { createClipboardRegistry } from "./clipboard.ts";

test("SetClipboard joins its arguments, hands the bytes on and returns nothing", async () => {
  const put: string[] = [];
  const w = await testWorld({
    setup: { sessionRegistries: () => [createClipboardRegistry((t) => put.push(t))] },
  });
  assert.deepEqual(w.lua(null, `return SetClipboard ("a", 1, "b")`), []);
  assert.deepEqual(w.lua(null, `return select ("#", SetClipboard ("x"))`), [0]);
  assert.deepEqual(w.lua(null, `SetClipboard ("caf\\233 \\0 end")`), []);
  // Bytes as given; MUSHclient passes the joined text as a C string, so it
  // ends at a zero byte.
  assert.deepEqual(put, ["a1b", "x", "caf\xe9 "]);
  // No dialog was asked: the script did not wait for the page.
  assert.equal(w.asker.asked.length, 0);
});
