// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The limit's facts read back the model they were run against: each
// parameter of `limitHandles` shows in the fact that measures it, so that
// a browser's recorded facts say how to set the model.

import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeOrigin } from "./fake-opfs.ts";
import { type ImposedLimit, limitHandles } from "./handle-limit.ts";
import { limitFacts } from "./limit-facts.ts";
import type { DirectoryLike } from "./opfs-backend.ts";

async function factsUnder(how: ImposedLimit) {
  const o = fakeOrigin();
  const env = limitHandles(o.env, 60, how);
  const root = await env.root();
  const dir = await root.getDirectoryHandle("facts", { create: true });
  const facts = await limitFacts(
    dir as DirectoryLike & { removeEntry(name: string): Promise<void> },
    ["facts"],
    { maxHandles: 500, now: () => performance.now(), removeLaterMs: [0, 5, 40, 80] },
  );
  assert.equal(env.openNow() <= 60, true);
  return facts;
}

test("a browser that frees places at once and needs none to read or remove", async () => {
  const f = await factsUnder({});
  assert.equal(f.limitSeen, 60);
  assert.deepEqual(f.closeThenNew, [
    { k: 1, opened: 1 },
    { k: 16, opened: 16 },
  ]);
  assert.deepEqual(
    f.existing.map((e) => [e.refusedFirst, e.fresh[0], e.reused[0]]),
    [
      [1, 1, 1],
      [16, 16, 16],
    ],
  );
  assert.deepEqual(
    f.getFile.map((g) => g.ok),
    [true, true],
  );
  assert.deepEqual([f.remove.noHandle.ok, f.remove.justRefused.ok], [true, true]);
  assert.equal(f.worker, null);
});

test("each parameter of the model shows in its fact", async () => {
  const f = await factsUnder({
    releaseMs: 30,
    sticky: true,
    getFile: "counts",
    removeAtLimit: "refused",
  });
  // a place freed 30 ms late: nothing opens at once, everything by 50 ms
  assert.deepEqual(f.closeThenNew, [
    { k: 1, opened: 0 },
    { k: 16, opened: 0 },
  ]);
  for (const e of f.existing) {
    assert.equal(e.fresh[0], 0);
    assert.equal(e.fresh[2], e.k, `fresh handles by 50 ms, k = ${e.k}`);
    // a refused file handle stays refused
    assert.deepEqual(e.reused, [0, 0, 0, 0, 0]);
  }
  assert.deepEqual(
    f.getFile.map((g) => g.ok),
    [false, false],
  );
  assert.deepEqual([f.remove.noHandle.ok, f.remove.justRefused.ok], [false, false]);
});

test("places held by someone else lower the limit seen", async () => {
  const f = await factsUnder({ taken: 20 });
  assert.equal(f.limitSeen, 40);
});

test("a refused file whose removal stays refused for a while: the moment it can be removed shows", async () => {
  const f = await factsUnder({ poisonMs: 25 });
  assert.deepEqual(
    f.removeLater.map((x) => [x.atMs, x.refused, x.removed]),
    [
      [0, true, false],
      [5, true, false],
      [40, true, true],
      [80, true, true],
    ],
  );
});
