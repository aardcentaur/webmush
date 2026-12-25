// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The storage measurement over a fake private file system: one that holds
// at most a set number of synchronous handles open at once and refuses
// writes past a set size, as a browser might, and one with no limits. The
// figures must say where each limit was met and with what exception; the
// store's budget must refuse the import whole with the plain sentence where
// a limit is met (and with a limit imposed) and take it where none is; a
// store filled to its budget must reopen and one larger than the limit open
// for export only, export everything, change nothing, and once emptied
// start again normal and empty; and every scratch folder, one left by
// another run included, must be gone afterwards, even where the browser refuses
// to remove a folder recursively.

import assert from "node:assert/strict";
import { test } from "node:test";
import { blobOf } from "../../engine/storage/fake-opfs.ts";
import type { HandleHelper } from "../../engine/storage/limit-facts.ts";
import { MemFile } from "../../engine/storage/memory-backend.ts";
import {
  type BudgetRun,
  generatedTree,
  measureStorage,
  type ScratchDirectory,
  spread,
} from "./measure.ts";
import type {
  FileHandleLike,
  OpfsEnvironment,
  SyncHandleLike,
} from "../../engine/storage/opfs-backend.ts";

function named(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}

interface Limits {
  handles: number;
  writeBytes: number;
  open: number;
}

class Dir implements ScratchDirectory {
  readonly files = new Map<string, { data: MemFile; held: boolean }>();
  readonly dirs = new Map<string, Dir>();
  /** Refuse recursive removal, as Safari did once. */
  refuseRecursive = false;
  private readonly limits: Limits;
  constructor(limits: Limits) {
    this.limits = limits;
  }
  getFileHandle(name: string, { create }: { create: boolean }): Promise<FileHandleLike> {
    let f = this.files.get(name);
    if (f === undefined) {
      if (!create) return Promise.reject(named("NotFoundError", `${name} not found`));
      f = { data: new MemFile(), held: false };
      this.files.set(name, f);
    }
    const file = f;
    const limits = this.limits;
    return Promise.resolve({
      getFile: () => Promise.resolve(blobOf(file.data.buf.slice(0, file.data.len))),
      createSyncAccessHandle(): Promise<SyncHandleLike> {
        if (file.held) return Promise.reject(named("NoModificationAllowedError", "held"));
        if (limits.open >= limits.handles) {
          return Promise.reject(named("UnknownError", "Invalid platform file handle"));
        }
        file.held = true;
        limits.open++;
        let closed = false;
        return Promise.resolve({
          read: (b: Uint8Array, { at }: { at: number }) => {
            const n = Math.max(0, Math.min(b.length, file.data.len - at));
            b.set(file.data.buf.subarray(at, at + n));
            return n;
          },
          write: (b: Uint8Array, { at }: { at: number }) => {
            if (at + b.length > limits.writeBytes) {
              throw named("QuotaExceededError", "The quota has been exceeded.");
            }
            file.data.write(b, at);
            return b.length;
          },
          truncate: (n: number) => file.data.truncate(n),
          getSize: () => file.data.len,
          flush: () => {},
          close: () => {
            if (!closed) {
              limits.open--;
              file.held = false;
            }
            closed = true;
          },
        });
      },
    });
  }
  getDirectoryHandle(name: string, { create }: { create: boolean }): Promise<ScratchDirectory> {
    let d = this.dirs.get(name);
    if (d === undefined) {
      if (!create) return Promise.reject(named("NotFoundError", `${name} not found`));
      d = new Dir(this.limits);
      this.dirs.set(name, d);
    }
    return Promise.resolve(d);
  }
  removeEntry(name: string, options: { recursive?: boolean } = {}): Promise<void> {
    const d = this.dirs.get(name);
    if (d !== undefined) {
      if (options.recursive && this.refuseRecursive) {
        return Promise.reject(
          named("NoModificationAllowedError", "The object can not be modified."),
        );
      }
      if (!options.recursive && (d.files.size > 0 || d.dirs.size > 0)) {
        return Promise.reject(named("InvalidModificationError", "not empty"));
      }
      this.dirs.delete(name);
      return Promise.resolve();
    }
    this.files.delete(name);
    return Promise.resolve();
  }
  async *keys(): AsyncIterable<string> {
    await Promise.resolve();
    yield* [...this.files.keys(), ...this.dirs.keys()];
  }
}

/** A second worker that holds handles on the same origin (the same count of open handles). */
function helperOn(root: Dir): HandleHelper {
  return async (folder, count) => {
    let d = root;
    for (const name of folder) d = (await d.getDirectoryHandle(name, { create: true })) as Dir;
    const hs: SyncHandleLike[] = [];
    for (let i = 0; i < count; i++) {
      try {
        hs.push(await (await d.getFileHandle(`w${i}`, { create: true })).createSyncAccessHandle());
      } catch {
        break;
      }
    }
    return {
      held: hs.length,
      release: () => {
        for (const h of hs) h.close();
        return Promise.resolve();
      },
    };
  };
}

function browser(handles: number, writeBytes: number) {
  const limits: Limits = { handles, writeBytes, open: 0 };
  const root = new Dir(limits);
  const env: OpfsEnvironment = {
    root: () => Promise.resolve(root),
    locks: null,
    estimate: () => Promise.resolve({ usage: 100, quota: 1000 }),
    persisted: () => Promise.resolve(null),
  };
  return { root, limits, env };
}

const SMALL = {
  maxHandles: 300,
  existing: 50,
  maxWriteBytes: 8 * 1024 * 1024,
  importFiles: 200,
  imposedLimit: 60,
  origin: "http://127.0.0.1:1",
  removeLaterMs: [0, 5, 10, 20],
};

/** A store's budget refused the import whole, refused it at the plan, filled, reopened, and opened larger than the limit for export only. */
function assertLimited(r: BudgetRun, limit: number): void {
  const i = r.import;
  assert.equal(i.outcome, "refused", JSON.stringify(i));
  assert.equal(i.errno, 24);
  assert.match(
    i.sentence ?? "",
    /^WebMUSH can keep about \d+ databases, logs, large files and files changed lately in this browser\. There are 3 now and this import would add 209, so nothing was imported\./,
  );
  assert.equal(i.handleLimit, limit);
  assert.equal(i.ownFilesAfter, 3);
  assert.deepEqual(r.plan, {
    refused: 200,
    files: 200,
    folders: 0,
    sentence: i.sentence,
  });
  assert.ok(r.budget !== null);
  assert.equal(r.budget!.ownFiles, r.budget!.fileBudget);
  assert.match(r.budget!.refusal ?? "", /and there are \d+ now, so no more can be made/);
  assert.deepEqual(r.budget!.reopen, { ok: true, ownFiles: r.budget!.ownFiles, error: null });
  assert.equal(r.reopen?.ok, true);
  assert.equal(r.reopen?.grouped.count, 5);
  assert.equal(r.reopen?.together.count, 5);
  assert.ok(r.reopen?.steps.some((x) => x.step === "open"));
  // the store at its budget started twice with 32 places held elsewhere:
  // open only to copy out, not one of its files refused, nothing written,
  // normal again with every file once they are let go of
  const e = r.elsewhere!;
  assert.deepEqual([e.held, e.unchanged], [32, true]);
  assert.deepEqual(
    e.starts.map((x) => [x.openedAs, x.storeRefusals]),
    [
      ["exportOnly", 0],
      ["exportOnly", 0],
    ],
  );
  assert.ok(
    e.starts.every((x) => x.refusals > 0),
    "probes refused",
  );
  const back = e.after.at(-1)!;
  assert.deepEqual(
    [back.openedAs, back.ownFiles, back.intact, back.storeRefusals],
    ["started", e.ownFilesBefore, true, 0],
  );
  const o = r.overLimit;
  assert.equal(o.files, limit + 50);
  assert.equal(o.openError, null);
  assert.deepEqual(
    o.sessions.map((x) => x.openedAs),
    ["exportOnly", "exportOnly", "exportOnly"],
    JSON.stringify(o),
  );
  assert.ok(o.sessions[0]!.storeRefusals > 0 && o.sessions[0]!.storeRefusals <= 64);
  for (const later of o.sessions.slice(1)) {
    assert.deepEqual([later.refusals, later.storeRefusals], [1, 0], "a probe, never the store's");
    assert.equal(later.opened, limit);
  }
  assert.equal(o.exported, limit + 50);
  assert.equal(o.exportedSame, true);
  // the files refused at the first meeting are not asked for again: read without a handle, named
  assert.equal(o.notExported, 0);
  assert.ok((o.notLatest ?? 0) <= o.sessions[0]!.storeRefusals);
  assert.equal(o.unchanged, true);
}

test("a browser that holds 120 handles and refuses writes past 3 MB: where each limit was met", async () => {
  const b = browser(120, 3 * 1024 * 1024);
  const said: string[] = [];
  const f = await measureStorage(b.env, {
    ...SMALL,
    progress: (t) => said.push(t),
    helper: helperOn(b.root),
  });
  assert.equal(f.handles.opened, 120);
  // the limit's facts: this fake frees a closed place at once, takes no
  // place for getFile, removes at the limit, and counts a second worker's
  // handles with this one's
  assert.deepEqual(f.limitFacts, {
    limitSeen: 88 + 32,
    closeThenNew: [
      { k: 1, opened: 1 },
      { k: 16, opened: 16 },
    ],
    existing: [
      {
        k: 1,
        refusedFirst: 1,
        atMs: [0, 10, 50, 200, 1000],
        fresh: [1, 1, 1, 1, 1],
        reused: [1, 1, 1, 1, 1],
      },
      {
        k: 16,
        refusedFirst: 16,
        atMs: [0, 10, 50, 200, 1000],
        fresh: [16, 16, 16, 16, 16],
        reused: [16, 16, 16, 16, 16],
      },
    ],
    getFile: f.limitFacts!.getFile,
    remove: { noHandle: { ok: true, error: null }, justRefused: { ok: true, error: null } },
    removeLater: [0, 5, 10, 20].map((atMs) => ({
      atMs,
      refused: true,
      removed: true,
      error: null,
    })),
    worker: { helperHeld: 32, openedBeside: 88, error: null },
  });
  assert.deepEqual(
    f.limitFacts!.getFile.map((g) => [g.bytes, g.ok]),
    [
      [4096, true],
      [1048576, true],
    ],
  );
  assert.deepEqual(f.handles.stoppedBy, {
    op: "createSyncAccessHandle",
    at: 120,
    name: "UnknownError",
    message: "Invalid platform file handle",
  });
  assert.equal(f.handles.msEach.length, 120);
  assert.equal(f.handles.byFifth.length, 5);
  assert.deepEqual(
    [f.afterClosing.closed, f.afterClosing.openedNew, f.afterClosing.tried],
    [10, 10, 10],
  );
  assert.deepEqual([f.reopenSame.tries, f.reopenSame.ok], [20, 20]);
  assert.equal(f.openExisting.made, 50);
  assert.equal(f.openExisting.together.opened, 50);
  assert.equal(f.openExisting.oneByOne.opened, 50);
  assert.equal(f.largestWrite.largestOk, 2 * 1024 * 1024);
  assert.equal(f.largestWrite.failedAt, 4 * 1024 * 1024);
  assert.equal(f.largestWrite.tries.at(-1)?.error?.name, "QuotaExceededError");
  // the store's budget: 200 files and their folders need more than 120
  // handles; the second run imposes 60 within those
  assert.deepEqual(
    f.budget.map((r) => [r.label, r.imposed]),
    [
      ["as it is", null],
      ["a limit of 60 imposed", 60],
    ],
  );
  assertLimited(f.budget[0]!, 120);
  assertLimited(f.budget[1]!, 60);
  assert.ok(f.cleanup.ok, JSON.stringify(f.cleanup));
  assert.deepEqual([...b.root.dirs.keys()], [], "every scratch folder is removed");
  assert.equal(b.limits.open, 0, "no handle is left open");
  assert.equal(f.origin, "http://127.0.0.1:1");
  assert.ok(said.some((t) => /Opening handles/.test(t)));
  assert.deepEqual(f.estimateBefore, { usage: 100, quota: 1000 });
});

test("a browser with no limit in reach: the figures run to the end and the import completes", async () => {
  const b = browser(Infinity, Infinity);
  const f = await measureStorage(b.env, SMALL);
  assert.equal(f.handles.opened, 300);
  assert.equal(f.handles.stoppedBy, null);
  assert.equal(f.largestWrite.largestOk, 8 * 1024 * 1024);
  assert.equal(f.largestWrite.failedAt, null);
  assert.equal(f.limitFacts, null, "no limit met: no facts");
  // the same facts under the imposed model instead: its parameters show
  const m = f.limitFactsImposed!;
  assert.equal(m.limitSeen, 60);
  // Safari as measured: places freed at once; a refused file stays refused
  assert.deepEqual(m.closeThenNew, [
    { k: 1, opened: 1 },
    { k: 16, opened: 16 },
  ]);
  assert.deepEqual(
    m.existing.map((e) => [e.fresh[4], e.reused[4]]),
    [
      [0, 0],
      [0, 0],
    ],
  );
  assert.deepEqual([m.remove.justRefused.ok, m.getFile.every((g) => g.ok)], [false, true]);
  // the model keeps a refused file's removal refused for the whole session
  assert.deepEqual(
    m.removeLater.map((x) => [x.refused, x.removed]),
    [
      [true, false],
      [true, false],
      [true, false],
      [true, false],
    ],
  );
  const r = f.budget[0]!;
  assert.equal(r.import.outcome, "imported");
  assert.equal(r.import.written, 200);
  assert.equal(r.import.handleLimit, null);
  assert.ok((r.import.slotsAfter ?? 0) > 200);
  assert.deepEqual([r.plan, r.budget], [null, null]);
  assert.equal(r.reopen?.ok, true);
  assert.deepEqual(
    [r.overLimit.files, r.overLimit.openedAs, r.overLimit.exported, r.overLimit.exportedSame],
    [110, "started", 110, true],
  );
  assertLimited(f.budget[1]!, 60);
  assert.deepEqual([...b.root.dirs.keys()], []);
  assert.equal(b.limits.open, 0);
});

test("scratch folders of an earlier run are removed first, entry by entry where removing a folder whole is refused", async () => {
  const b = browser(Infinity, Infinity);
  b.root.refuseRecursive = true;
  for (const name of ["webmush-measure-scratch-0badf00d", "webmush-measure-store-0badf00d"]) {
    const d = (await b.root.getDirectoryHandle(name, { create: true })) as Dir;
    for (let i = 0; i < 5; i++) await d.getFileHandle(`h${i}`, { create: true });
    const sub = (await d.getDirectoryHandle("existing", { create: true })) as Dir;
    await sub.getFileHandle("e0", { create: true });
  }
  await b.root.getDirectoryHandle("webmush-store", { create: true });
  const f = await measureStorage(b.env, { ...SMALL, importFiles: 20, imposedLimit: 0 });
  assert.deepEqual(f.sweepBefore.removed, [
    "webmush-measure-scratch-0badf00d",
    "webmush-measure-store-0badf00d",
  ]);
  assert.deepEqual(f.sweepBefore.failed, []);
  assert.deepEqual(f.sweepAfter.removed, []);
  assert.deepEqual(f.sweepBefore.estimateBefore, { usage: 100, quota: 1000 });
  assert.ok(f.cleanup.ok, JSON.stringify(f.cleanup));
  assert.equal(f.budget.length, 1);
  assert.deepEqual([...b.root.dirs.keys()], ["webmush-store"], "the store's own folder is kept");
  // what is left is listed from the root, read only
  assert.deepEqual(f.leftAfter, {
    entries: [{ path: "webmush-store/", kind: "folder", size: null }],
    files: 0,
    folders: 1,
    bytes: 0,
    truncated: false,
  });
  // the test's own scratch data at its peak: the largest write and the small files beside it
  assert.ok(f.written.peakBytes >= 8 * 1024 * 1024 && f.written.peakBytes < 16 * 1024 * 1024);
});

test("the generated tree and the spread of timings", () => {
  const t = generatedTree(25);
  assert.equal(t.filter((e) => e.kind === "file").length, 25);
  assert.ok(t.every((e) => e.path.startsWith("MUSHclient\\")));
  assert.deepEqual(spread([3, 1, 2, 10]), {
    count: 4,
    medianMs: 3,
    p90Ms: 10,
    maxMs: 10,
    totalMs: 16,
  });
  assert.equal(spread([]).medianMs, null);
});
