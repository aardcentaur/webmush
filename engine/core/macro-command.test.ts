// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A "send now" macro's line (`SendMacro`): processed as a typed line, with
// auto-say off for it, the action source a macro's, and the command history
// as the world's `do_not_add_macros_to_command_history` says.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ACTION_SOURCE } from "./core.ts";
import { harness } from "./testing.test.ts";

function mudSent(trace: readonly string[]): string[] {
  return trace.filter((t) => t.startsWith("mud ")).map((t) => JSON.parse(t.slice(4)) as string);
}

test("a macro's line skips auto-say and goes into the history unless the world says not", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_auto_say", 1);
      core.model.options.setAlpha("auto_say_string", "say ");
    },
  });
  h.take();
  h.type("hello");
  h.core.submit({ kind: "command", text: "score", origin: "macro" });
  h.loop.run();
  assert.deepEqual(mudSent(h.take()), ["say hello\r\n", "score\r\n"]);
  assert.deepEqual(h.core.commandHistory(), ["hello", "score"]);
  h.core.model.options.setNumber("do_not_add_macros_to_command_history", 1);
  h.core.submit({ kind: "command", text: "inventory", origin: "macro" });
  h.loop.run();
  assert.deepEqual(mudSent(h.take()), ["inventory\r\n"]);
  assert.deepEqual(h.core.commandHistory(), ["hello", "score"]);
  // GetInfo (239) reads it as 2 while a macro's line runs (worker-input.test.ts).
  assert.equal(ACTION_SOURCE.USER_MACRO, 2);
});
