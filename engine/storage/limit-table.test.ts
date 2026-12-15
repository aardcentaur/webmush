// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The start, cell by cell, on Safari as measured: stores of 100 to 300
// backend files, with no figure known, the right figure, a figure learned
// too low (while another tab held places), or a figure kept for another
// version of the browser; another holder keeping 0, 16, 32, 48 or every
// place; three loads (the holder there, there again, gone); refusals that
// linger for the session (limit-table-reload.test.ts: into the next load as
// well). The cells are in limit-cells.test.ts. For every load:
// how it ended, how many of the store's own files the browser refused (none
// wherever a figure was known at the start of that load; at most a group at
// a first meeting), that nothing in the store's folder was written where it
// did not open normally, and that the load after the holder has gone opens
// normally wherever the store fits. The summary is printed.
//
// Then the cases that once stayed stuck, each normal again on the
// first start after the holder has gone, with the figure tested back up to
// the browser's: 230 files beside a holder of 32, 200 beside 60, 237 and an
// empty file beside 16; and what `getFile()` giving an older copy does to an
// export: every file read that way named.

import assert from "node:assert/strict";
import { test } from "node:test";
import { copyOrigin, fakeOrigin, safari, storeFolder } from "./fake-opfs.ts";
import { budgetFor } from "./handle-limit.ts";
import {
  figureNow,
  folderOf,
  type Load,
  load,
  same,
  storeOf,
  tableTest,
  UA,
} from "./limit-cells.test.ts";
import { openOpfsBackend } from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, ok, str } from "./support.test.ts";

tableTest("session");

/** `n` files, one start beside a holder of `taken` (a first meeting), one more, then none. */
async function stuckCase(
  n: number,
  taken: number,
  extraEmpty: boolean,
): Promise<{ loads: Load[]; figure: number | null; budget: number | null; files: number }> {
  const o = copyOrigin(await storeOf(n), {}, UA);
  if (extraEmpty) (await storeFolder(o.root)).file("s000999")!; // an empty file, unnamed
  const loads = [
    await load(o, taken, "session", n),
    await load(o, taken, "session", n),
    await load(o, 0, "session", n),
  ];
  // the next session's budget comes from the figure the third start tested
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: safari(o.env, 253) });
  assert.equal(r.kind, "started");
  let budget: number | null = null;
  let files = 0;
  if (r.kind === "started") {
    const u = await r.storage.usage();
    budget = u.fileBudget;
    files = u.files;
    for (let i = 0; i < n; i++) {
      assert.equal(str(ok(r.storage.readFile(`C:\\f${i}.txt`))), `file ${i}`);
    }
    await r.storage.shutdown();
  }
  return { loads, figure: figureNow(o), budget, files };
}

for (const [n, taken, extra] of [
  [230, 32, false],
  [200, 60, false],
  [237, 16, true],
] as const) {
  test(`${n} files${extra ? " and an empty file" : ""} beside a holder of ${taken}, twice, then none: normal on the first start after it has gone, the figure tested back to 253 and the budget its right size`, async () => {
    const { loads, figure, budget, files } = await stuckCase(n, taken, extra);
    assert.deepEqual(
      loads.map((l) => l.outcome),
      ["export only", "export only", "normal"],
    );
    assert.ok(loads[0]!.storeRefused <= 64);
    assert.equal(loads[1]!.storeRefused, 0, "the figure known: probes only");
    assert.equal(loads[2]!.storeRefused, 0);
    assert.ok((loads[0]!.figureAfter ?? 0) < 253, "learned while the holder held places");
    assert.equal(figure, 253);
    assert.equal(budget, budgetFor(253).files);
    assert.equal(files, n);
  });
}

test("getFile giving an older copy in a session that could not open every file: every file read without a handle is named, so a stale one is never passed off as the latest", async () => {
  const o0 = fakeOrigin(UA, { getFile: "stale" });
  const s = await Store.open(await openOpfsBackend(o0.env), [], { poolTarget: 8 });
  ok(await s.prepare(70));
  for (let i = 0; i < 60; i++) ok(s.writeFile(`C:\\f${i}.txt`, bytes(`old ${i}`)));
  await s.shutdown();
  const s2 = await Store.open(await openOpfsBackend(o0.env), [], { poolTarget: 0, maxSpare: 0 });
  for (let i = 0; i < 60; i++) {
    const fd = ok(s2.open(`C:\\f${i}.txt`, "r+b"));
    ok(s2.write(fd, bytes("NEW")));
    ok(s2.close(fd));
  }
  await s2.shutdown();
  // a first meeting with 20 places: the files past them refused, read without a handle
  const env = safari(o0.env, 40, { taken: 20 });
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: env });
  assert.equal(r.kind, "exportOnly");
  if (r.kind !== "exportOnly") return;
  const x = ok(await r.storage.exportAll());
  await r.storage.shutdown();
  const unsure = new Set(x.notLatest.map((u) => u.path));
  for (const e of x.entries) {
    if (e.kind !== "file") continue;
    const text = str(e.data!);
    if (!text.startsWith("NEW")) {
      assert.ok(unsure.has(`C:\\${e.path}`), `${e.path} is old and not named`);
    }
  }
  assert.ok(unsure.size > 0);
});

test("a session that could not open every file offers nothing that writes: no clear, no check of a copy, nothing past the export", async () => {
  const o = copyOrigin(await storeOf(100), {}, UA);
  const before = folderOf(o);
  const r = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: safari(o.env, 253, { taken: 200 }),
    },
  );
  assert.equal(r.kind, "exportOnly");
  if (r.kind !== "exportOnly") return;
  const offered = new Set<string>();
  for (let p: object | null = r.storage; p !== null && p !== Object.prototype; ) {
    for (const k of Object.getOwnPropertyNames(p)) offered.add(k);
    p = Object.getPrototypeOf(p) as object | null;
  }
  for (const gone of ["clear", "checkCopy", "copyChecked", "exportedAll", "why"]) {
    assert.equal(offered.has(gone), false, gone);
  }
  ok(await r.storage.exportZip());
  await r.storage.shutdown();
  assert.ok(same(before, folderOf(o)));
});
