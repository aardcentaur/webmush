// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// TextRectangle runs the start-up's hook (where the worker has the core
// work out the wrap column again), and only when the call succeeds.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MiniwinScripts } from "../api/miniwin.ts";
import type { WorldContext } from "../api/world.ts";
import { E } from "./engine.ts";
import { MiniwinSession } from "./session.ts";

test("TextRectangle calls the session's hook after a successful call", () => {
  let calls = 0;
  const session = new MiniwinSession({
    page: { surface: () => undefined, effect: () => undefined },
    scripts: {} as MiniwinScripts,
    onTextRectangle: () => void calls++,
  });
  const ctx = { owner: "world", name: "x" } as unknown as WorldContext;
  const entry = session.registry.functions["world.TextRectangle"]!;
  const call = (args: number[]) =>
    (entry as { implementation: (c: WorldContext, a: unknown[]) => unknown }).implementation(
      ctx,
      args,
    );
  assert.equal(call([10, 10, -10, -10, 5, 0, 1, 0, 0]), E.eOK);
  assert.equal(calls, 1);
  // A brush style it refuses changes nothing and runs no hook.
  assert.equal(call([10, 10, -10, -10, 5, 0, 1, 0, 99]), E.eBrushStyleNotValid);
  assert.equal(calls, 1);
  // Without a hook the call still works.
  const plain = new MiniwinSession({
    page: { surface: () => undefined, effect: () => undefined },
    scripts: {} as MiniwinScripts,
  });
  const e2 = plain.registry.functions["world.TextRectangle"]!;
  assert.equal(
    (e2 as { implementation: (c: WorldContext, a: unknown[]) => unknown }).implementation(
      ctx,
      [0, 0, 0, 0, 0, 0, 0, 0, 0],
    ),
    E.eOK,
  );
});
