// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A probe file is the store's own test of the places free: its failing for
// another reason than Safari's refusal must never be worse than not
// probing. Errors are made to happen where a probe is made, opened or
// removed, with and without a record, Safari- and Chromium-shaped:
//
// - with no record (a first meeting), a probe that fails another way is let
//   be and the start goes on normally; refused with the signature, the
//   store is open only to be copied out and no file of it is asked for;
// - with a record, a probe that fails another way (made or opened) leaves
//   the store open only to be copied out, nothing learned, the record as it
//   was, no file of the store's refused and nothing in its folder written;
//   a probe whose removal fails changes nothing.
//
// And a file the record names as left empty that in fact holds data is
// opened and counted like any other.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  copyOrigin,
  type FakeOrigin,
  fakeOrigin,
  named,
  type OriginFiles,
  originFiles,
  safari,
} from "./fake-opfs.ts";
import { encodeRecord, limitFileName } from "./handle-limit.ts";
import { type DirectoryLike, openOpfsBackend, type OpfsEnvironment } from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, ok, str } from "./support.test.ts";

type Where = "make" | "open" | "remove";

/** `env` whose probe files fail with `err` where they are made, opened or removed. */
function probesFail(env: OpfsEnvironment, err: () => unknown, at: Where): OpfsEnvironment {
  const wrap = (d: DirectoryLike, top: boolean): DirectoryLike => ({
    getFileHandle: async (n, o) => {
      const probe = top && n.includes(".probe-");
      if (probe && at === "make") throw err();
      const fh = await d.getFileHandle(n, o);
      if (!probe || at !== "open") return fh;
      return {
        ...(fh.getFile === undefined ? {} : { getFile: fh.getFile.bind(fh) }),
        createSyncAccessHandle: () => Promise.reject(err()),
      };
    },
    getDirectoryHandle: async (n, o) => wrap(await d.getDirectoryHandle(n, o), false),
    removeEntry: (n) =>
      top && n.includes(".probe-") && at === "remove" ? Promise.reject(err()) : d.removeEntry(n),
    keys: () => d.keys(),
  });
  return { ...env, root: async () => wrap(await env.root(), true) };
}

async function storeOf(browser: string, n: number): Promise<OriginFiles> {
  const o = fakeOrigin(browser);
  const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 8 });
  ok(await s.prepare(n + 8));
  for (let i = 0; i < n; i++) ok(s.writeFile(`C:\\f${i}.txt`, bytes(`file ${i}`)));
  await s.shutdown();
  return originFiles(o.root);
}

const OTHER: Array<[string, () => unknown]> = [
  ["a quota refusal", () => named("QuotaExceededError", "The quota has been exceeded.")],
  [
    "a lock held elsewhere",
    () =>
      named(
        "NoModificationAllowedError",
        "Access Handles cannot be created if there is another open Access Handle",
      ),
  ],
  ["a security error", () => named("SecurityError", "The operation is insecure.")],
];
const SIGNATURE = () => named("InvalidStateError", "The object is in an invalid state.");

const record = (o: FakeOrigin) => o.root.files.get(limitFileName("webmush-store"))?.bytes();
const storeFiles = (o: FakeOrigin) => originFiles(o.root.dir("webmush-store"));

for (const browser of ["Chrome/140", "Safari/27.2"]) {
  for (const [what, err] of OTHER) {
    for (const at of ["make", "open", "remove"] as const) {
      test(`${browser}, ${what} where a probe is ${at === "make" ? "made" : at === "open" ? "opened" : "removed"}: with no record the start goes on normally; with a record ${at === "remove" ? "nothing changes" : "the store is open only to be copied out, nothing learned or written"}`, async () => {
        const base = await storeOf(browser, 50);
        // no record: a first meeting's probe failing another way is let be
        const first = copyOrigin(base, {}, browser);
        const env1 = browser.startsWith("Safari") ? safari(first.env, 253) : first.env;
        const r1 = await startStorage(
          { backend: "browser", bundle: [] },
          {
            opfs: probesFail(env1, err, at),
          },
        );
        assert.equal(r1.kind, "started", JSON.stringify(r1).slice(0, 200));
        if (r1.kind === "started") {
          assert.equal(str(ok(r1.storage.readFile("C:\\f49.txt"))), "file 49");
          await r1.storage.shutdown();
        }
        assert.equal(record(first), undefined, "nothing learned");
        // a record: a probe failing another way says nothing about places
        const o = copyOrigin(base, {}, browser);
        o.root
          .file(limitFileName("webmush-store"))!
          .data.write(
            encodeRecord(new Map(), browser, { figure: 253, refused: [], empties: [] }, 0),
            0,
          );
        const kept = record(o)!;
        const before = storeFiles(o);
        const env = browser.startsWith("Safari") ? safari(o.env, 253) : o.env;
        const r = await startStorage(
          { backend: "browser", bundle: [] },
          {
            opfs: probesFail(env, err, at),
          },
        );
        if (at === "remove") {
          assert.equal(r.kind, "started", JSON.stringify(r).slice(0, 200));
          if (r.kind === "started") await r.storage.shutdown();
          return;
        }
        assert.equal(r.kind, "exportOnly", JSON.stringify(r).slice(0, 200));
        if (r.kind !== "exportOnly") return;
        assert.equal((await r.storage.list()).length, 50);
        await r.storage.shutdown();
        assert.deepEqual(record(o), kept, "the record as it was");
        assert.deepEqual(storeFiles(o), before, "nothing in the store's folder written");
        if ("refusedPaths" in env) {
          const own = (env as ReturnType<typeof safari>)
            .refusedPaths()
            .filter((p) => p.startsWith("webmush-store/"));
          assert.deepEqual(own, []);
        }
      });
    }
  }
}

test("Safari's refusal of the first meeting's probe: open only to be copied out, no file of the store's asked for", async () => {
  const o = copyOrigin(await storeOf("Safari/27.2", 50), {}, "Safari/27.2");
  const before = storeFiles(o);
  const env = safari(o.env, 253);
  const r = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: probesFail(env, SIGNATURE, "open"),
    },
  );
  assert.equal(r.kind, "exportOnly");
  if (r.kind === "exportOnly") await r.storage.shutdown();
  assert.deepEqual(
    env.refusedPaths().filter((p) => p.startsWith("webmush-store/")),
    [],
  );
  assert.deepEqual(storeFiles(o), before);
});

test("a file the record names as left empty that holds data: opened and counted like any other", async () => {
  const o = copyOrigin(await storeOf("Safari/27.2", 20), {}, "Safari/27.2");
  const dir = o.root.dir("webmush-store");
  const listed = [...dir.files.keys()]
    .filter((k) => /^s\d+$/.test(k))
    .find((k) => str(dir.files.get(k)!.bytes()).includes("file 7"))!;
  o.root
    .file(limitFileName("webmush-store"))!
    .data.write(
      encodeRecord(new Map(), "Safari/27.2", { figure: 253, refused: [], empties: [listed] }, 0),
      0,
    );
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: safari(o.env, 253) });
  assert.equal(r.kind, "started");
  if (r.kind !== "started") return;
  assert.equal(str(ok(r.storage.readFile("C:\\f7.txt"))), "file 7");
  assert.equal((await r.storage.usage()).files, 20);
  await r.storage.shutdown();
  assert.ok(dir.files.has(listed));
});
