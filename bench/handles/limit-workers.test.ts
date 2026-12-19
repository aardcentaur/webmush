// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The facts that need a new worker, run against the fake private file
// system: a refusal that lingers across workers for a while shows in the
// new worker's tries, and what `getFile()` gives of a file written through
// a handle left open shows as the second bytes or not.

import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeOrigin } from "../../engine/storage/fake-opfs.ts";
import { limitHandles } from "../../engine/storage/handle-limit.ts";
import { refuseAndEnd, tryInNewWorker } from "./limit-workers.ts";

async function run(getFile: "fresh" | "stale", poisonMs: number) {
  const o = fakeOrigin("TestBrowser/1.0", { getFile });
  const first = limitHandles(o.env, 40, { poisonMs });
  const dir = await (await first.root()).getDirectoryHandle("x", { create: true });
  const ended = await refuseAndEnd(dir, { victims: 4, maxHandles: 500 });
  for (const h of ended.held) h.close(); // the worker is ended
  const second = limitHandles(o.env, 40, { poisonMs });
  const dir2 = await (await second.root()).getDirectoryHandle("x", { create: false });
  const t0 = performance.now();
  const fresh = await tryInNewWorker(dir2, {
    atMs: [0, 10, 60, 90],
    now: () => performance.now() - t0,
  });
  return { ended: ended.facts, fresh };
}

test("a refusal that lingers 40 ms across workers: refused at once and at 10 ms, opened by 60 ms; getFile gives the bytes last written", async () => {
  const { ended, fresh } = await run("fresh", 40);
  assert.deepEqual(ended, {
    limitSeen: 40,
    victimsRefused: [true, true, true, true],
    latestWritten: true,
    error: null,
  });
  assert.equal(fresh.latest, "second");
  assert.deepEqual(
    fresh.tries.map((t) => [t.atMs, t.opened]),
    [
      [0, false],
      [10, false],
      [60, true],
      [90, true],
    ],
  );
});

test("getFile giving an older copy shows as not the second bytes", async () => {
  const { fresh } = await run("stale", 0);
  assert.notEqual(fresh.latest, "second");
  assert.ok(fresh.tries.every((t) => t.opened));
});
