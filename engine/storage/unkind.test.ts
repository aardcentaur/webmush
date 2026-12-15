// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The store over a browser that limits the files open at once and answers
// every question nobody has measured in the unkind way, one at a time and
// all together: `getFile()` giving an old or a partial copy of a file
// written through a handle, or refused, or needing a place; a file whose
// handle is open removable; removal refused at the limit; a closed place
// freed late; a refused handle refused again; places taken by another page;
// every call letting other work run before it answers.
//
// Safari as it was measured is one more setting (a refused file stays
// refused and cannot be removed; places shared with another holder).
//
// The same work runs under each: a store of 200 files made where nothing
// limits handles is opened under a limit of 253 (for export only where the
// places left are too few, when it is exported and the store's folder must
// be byte for byte what it was before the session's first call);
// otherwise files are deleted, written, rewritten and renamed, an import is
// tried, everything is exported, and the store is opened again under the
// same browser. Then a browser without the limit opens it, and every file
// must be exactly where the operations that succeeded left it, with their
// bytes: none lost, moved or brought back.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "../api/storage.ts";
import { isError } from "./errors.ts";
import { copyOrigin, fakeOrigin, originFiles, type Unkind } from "./fake-opfs.ts";
import { type ImposedLimit, limitHandles, SAFARI_MEASURED } from "./handle-limit.ts";
import { openOpfsBackend } from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, ok, snapshot, str } from "./support.test.ts";
import { exportZip, listFiles } from "./transfer.ts";
import { unzipEntries } from "./zip.ts";

const L = "C:\\MUSHclient\\";

const SETTINGS: Array<[string, Unkind, ImposedLimit]> = [
  ["getFile gives an old copy", { getFile: "stale" }, {}],
  ["getFile gives half the file", { getFile: "partial" }, {}],
  ["getFile is refused", {}, { getFile: "refused" }],
  ["getFile needs a place", {}, { getFile: "counts" }],
  ["a file with an open handle can be removed", { removeHeld: "works" }, {}],
  ["removal is refused at the limit", {}, { removeAtLimit: "refused" }],
  ["a closed place is freed 30 ms late", {}, { releaseMs: 30 }],
  ["a refused handle stays refused", {}, { sticky: true }],
  ["another page holds 120 places", {}, { taken: 120 }],
  [
    "another page holds places, now more, now fewer",
    {},
    {
      taken: (() => {
        let n = 0;
        return () => [0, 60, 200, 30][Math.floor(n++ / 40) % 4]!;
      })(),
    },
  ],
  ["every call lets other work run first", { yields: true }, {}],
  [
    "all of them",
    { getFile: "stale", removeHeld: "works", yields: true },
    { removeAtLimit: "refused", releaseMs: 30, sticky: true, taken: 40 },
  ],
  ["Safari as measured, another worker holding 48 places", {}, { ...SAFARI_MEASURED, taken: 48 }],
  [
    "Safari as measured, another worker holding 120 places, a refused file refused for 200 ms",
    {},
    {
      ...SAFARI_MEASURED,
      poisonMs: 200,
      taken: 120,
    },
  ],
  [
    "Safari as measured with every unkind answer",
    {
      getFile: "partial",
      removeHeld: "works",
      yields: true,
    },
    { ...SAFARI_MEASURED, removeAtLimit: "refused", releaseMs: 30, taken: 120 },
  ],
];

/** A store of 200 files in three folders, made where nothing limits handles. */
async function made(): Promise<{
  files: ReturnType<typeof originFiles>;
  want: Map<string, string>;
}> {
  const o = fakeOrigin("AnotherBrowser/1.0");
  const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 8 });
  ok(await s.prepare(210));
  const want = new Map<string, string>();
  for (const d of ["a", "b", "c"]) ok(s.mkdir(`${L}${d}`));
  for (let i = 0; i < 200; i++) {
    const path = `${L}${"abc"[i % 3]}\\f${String(i).padStart(3, "0")}.txt`;
    ok(s.writeFile(path, bytes(`file ${i} `.repeat(1 + (i % 7)))));
    want.set(path, `file ${i} `.repeat(1 + (i % 7)));
  }
  await s.shutdown();
  return { files: originFiles(o.root), want };
}

async function betweenRuns(store: Storage): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await store.prepare(0);
  }
}

/** The work: each operation that succeeds is applied to `want`. */
async function work(
  s: Storage,
  want: Map<string, string>,
  round: number,
): Promise<{ notes: string[]; tally: string }> {
  const notes: string[] = [];
  const done = { removed: 0, rewritten: 0, renamed: 0, made: 0 };
  const removals = round === 1 ? 20 : 100;
  for (const f of ok(listFiles(s))) {
    if (!want.has(L + f.path)) notes.push(`listed ${L + f.path}, which is not there`);
  }
  const reachable = () =>
    ok(listFiles(s))
      .filter((f) => want.has(L + f.path))
      .map((f) => L + f.path);
  for (const path of reachable().slice(0, removals)) {
    if (s.remove(path) === undefined) {
      want.delete(path);
      done.removed++;
    }
  }
  await betweenRuns(s);
  for (const path of reachable().slice(0, 10)) {
    const text = `rewritten in round ${round}`;
    if (s.writeFile(path, bytes(text)) === undefined) {
      want.set(path, text);
      done.rewritten++;
    }
  }
  for (const [i, path] of reachable().slice(10, 20).entries()) {
    const to = `${L}${"abc"[i % 3]}\\moved-${round}-${i}.txt`;
    const was = want.get(path)!;
    if (s.rename(path, to) === undefined) {
      want.delete(path);
      want.set(to, was);
      done.renamed++;
    }
  }
  for (let i = 0; i < 20; i++) {
    const path = `${L}new\\round-${round}-${i}.txt`;
    if (i === 0) s.mkdir(`${L}new`);
    const text = `new ${round} ${i}`;
    if (s.writeFile(path, bytes(text)) === undefined) {
      want.set(path, text);
      done.made++;
    }
    if (i % 5 === 4) await betweenRuns(s);
  }
  const report = await s.importEntries(`${L}imported`, [
    { path: `r${round}\\one.txt`, kind: "file", data: bytes(`imported ${round}`) },
  ]);
  if (!isError(report) && report.files === 1) {
    want.set(`${L}imported\\r${round}\\one.txt`, `imported ${round}`);
  }
  // an export: refused, or every file with the bytes it has now
  const zip = await exportZip(s);
  const exported = isError(zip) ? "refused" : "made";
  if (isError(zip)) {
    notes.push(`export refused: ${zip.detail.slice(0, 60)}`);
  } else {
    for (const x of ok(await unzipEntries(zip))) {
      if (x.kind !== "file") continue;
      const path = "C:\\" + x.path;
      if (!want.has(path)) {
        notes.push(`exported ${path}, which is not there`);
        continue;
      }
      if (str(x.data!) !== want.get(path)) notes.push(`exported ${path} with other bytes`);
    }
  }
  await betweenRuns(s);
  const tally =
    `${done.removed}/${removals} removed, ` +
    `${done.rewritten}/10 ` +
    `rewritten, ${done.renamed}/10 renamed, ${done.made}/20 made; export ${exported}`;
  return { notes, tally };
}

for (const [what, unkind, imposed] of SETTINGS) {
  test(`unkind: ${what}: no file lost, moved or brought back`, async () => {
    const { files, want } = await made();
    const o = copyOrigin(files, unkind);
    const exportNotes: string[] = [];
    const tallies: string[] = [];
    for (let round = 1; round <= 2; round++) {
      const env = limitHandles(o.env, 253, imposed);
      // the store's folder before the session's first call
      const before = originFiles(o.root.dir("webmush-store"));
      const r = await startStorage(
        { backend: "browser", bundle: [] },
        {
          opfs: env,
          store: { poolTarget: 8 },
        },
      );
      if (r.kind === "exportOnly") {
        // too few places: exported, and nothing in the store's folder changed
        const x = await r.storage.exportAll();
        const got = isError(x) ? null : x;
        if (got !== null) {
          for (const e of got.entries) {
            if (e.kind !== "file") continue;
            if (want.get(`C:\\${e.path}`) !== str(e.data!)) {
              exportNotes.push(`exported C:\\${e.path} with other bytes`);
            }
          }
        }
        await r.storage.shutdown();
        assert.deepEqual(
          originFiles(o.root.dir("webmush-store")),
          before,
          "export only wrote nothing",
        );
        tallies.push(
          `round ${round}: export only, ${got?.entries.length ?? 0} entries, ` +
            `${got?.notExported.length ?? "all"} left out`,
        );
      } else {
        assert.equal(r.kind, "started", JSON.stringify(r).slice(0, 200));
        if (r.kind !== "started") return;
        const w = await work(r.storage, want, round);
        exportNotes.push(...w.notes);
        tallies.push(`round ${round}: ${w.tally}`);
        await r.storage.shutdown();
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    // a browser without the limit, and kind
    const kind = copyOrigin(originFiles(o.root), {}, "AnotherBrowser/1.0");
    const s = await Store.open(await openOpfsBackend(kind.env), [], { poolTarget: 8 });
    const got = snapshot(s);
    await s.shutdown();
    const problems: string[] = [];
    for (const [path, text] of want) {
      const g = got.get(path);
      if (g === undefined) problems.push(`lost ${path}`);
      else if (g !== text) problems.push(`${path} has other bytes`);
    }
    for (const [path, g] of got) {
      if (g !== "<folder>" && !want.has(path)) problems.push(`${path} should not be there`);
    }
    problems.push(...exportNotes.filter((n) => n.startsWith("listed ")));
    console.log(`unkind: ${what}: ${tallies.join("; ")}; ${problems.length} problems`);
    assert.deepEqual(problems.slice(0, 10), [], `${problems.length} problems`);
    // every file exported has the bytes it has; one read without a handle
    // whose bytes could not be checked is left out, never exported wrong
    assert.deepEqual(
      exportNotes.filter((n) => !n.startsWith("export refused")),
      [],
    );
  });
}
