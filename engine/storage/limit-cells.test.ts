// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The start table's cells, shared by limit-table.test.ts and
// limit-table-reload.test.ts (one per way a refusal lingers, so that the
// two run side by side). Named *.test.ts so that the browser build leaves it
// out; it holds no tests itself.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isError } from "./errors.ts";
import {
  copyOrigin,
  type FakeOrigin,
  fakeOrigin,
  type OriginFiles,
  originFiles,
  safari,
} from "./fake-opfs.ts";
import { decodeRecords, encodeRecord, limitFileName } from "./handle-limit.ts";
import { openOpfsBackend } from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, ok } from "./support.test.ts";

export const UA = "Safari/27.2";
export const STORES = [100, 230, 237, 245, 253, 254, 300];
export const FIGURES = ["none", "known", "too low", "other browser"] as const;
export const HOLDERS = [0, 16, 32, 48, 253];
export const LINGER = ["session", "reload"] as const;

/** Where the store's own files are, as the fake backend names refused paths. */
const STORE_PREFIX = "webmush-store/";

const built = new Map<number, OriginFiles>();

/** A store of exactly `n` backend files, each a file of the player's (no spares, no folders). */
export async function storeOf(n: number): Promise<OriginFiles> {
  const cached = built.get(n);
  if (cached !== undefined) return cached;
  const o = fakeOrigin(UA);
  const s = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 8 });
  ok(await s.prepare(n + 8));
  for (let i = 0; i < n; i++) ok(s.writeFile(`C:\\f${i}.txt`, bytes(`file ${i}`)));
  await s.shutdown();
  const t = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 0, maxSpare: 0 });
  await t.shutdown();
  const files = originFiles(o.root);
  built.set(n, files);
  return files;
}

export const slots = (o: FakeOrigin) =>
  [...o.root.dir("webmush-store").files.keys()].filter((k) => /^s\d+$/.test(k)).length;
export const folderOf = (o: FakeOrigin) => originFiles(o.root.dir("webmush-store"));
export const same = (a: OriginFiles, b: OriginFiles) =>
  a.files.size === b.files.size &&
  [...a.files].every(([p, d]) => {
    const e = b.files.get(p);
    return e !== undefined && e.length === d.length && e.every((x, i) => x === d[i]);
  });

export function setFigure(o: FakeOrigin, kind: (typeof FIGURES)[number]): void {
  if (kind === "none") return;
  const who = kind === "other browser" ? "Safari/27.1" : UA;
  const figure = kind === "too low" ? 205 : 253;
  o.root
    .file(limitFileName("webmush-store"))!
    .data.write(encodeRecord(new Map(), who, { figure, refused: [], empties: [] }, 0), 0);
}

/** This browser's own record, or null. */
export function recordNow(o: FakeOrigin) {
  const f = o.root.files.get(limitFileName("webmush-store"));
  return f === undefined ? null : (decodeRecords(f.bytes()).get(UA) ?? null);
}

/** The figure known for this browser (its own, or the newest of another), or null. */
export function figureNow(o: FakeOrigin): number | null {
  const f = o.root.files.get(limitFileName("webmush-store"));
  if (f === undefined) return null;
  const book = decodeRecords(f.bytes());
  const own = book.get(UA);
  if (own !== undefined) return own.figure;
  const other = [...book.values()].sort((x, y) => y.learnedMs - x.learnedMs)[0];
  return other?.figure ?? null;
}

export interface Load {
  readonly outcome: "normal" | "export only" | string;
  readonly storeRefused: number;
  readonly figureBefore: number | null;
  readonly figureAfter: number | null;
  /** Something in the store's folder changed (checked only where it did not open normally). */
  readonly wrote: boolean;
}

export async function load(
  o: FakeOrigin,
  taken: number,
  linger: (typeof LINGER)[number],
  n: number,
): Promise<Load> {
  const env = safari(o.env, 253, { taken, ...(linger === "reload" ? { poisonLoads: 1 } : {}) });
  const figureBefore = figureNow(o);
  const leftovers = new Set(recordNow(o)?.empties ?? []);
  const before = folderOf(o);
  // every file keeps a slot of its own, as `storeOf` made them
  const r = await startStorage(
    { backend: "browser", bundle: [] },
    { opfs: env, store: { packs: false } },
  );
  let outcome: string = r.kind;
  let wrote = false;
  if (r.kind === "exportOnly") {
    outcome = "export only";
    const x = await r.storage.exportAll();
    if (isError(x)) outcome = `export only, export failed: ${x.detail}`;
    else if (x.entries.length + x.notExported.length < n) outcome = "export only, files missing";
    await r.storage.shutdown();
    wrote = !same(before, folderOf(o));
  } else if (r.kind === "started") {
    outcome = "normal";
    if ((await r.storage.usage()).files !== n) outcome = "normal, files missing";
    await r.storage.shutdown();
  } else {
    outcome = `${r.kind}: ${r.message.slice(0, 60)}`;
  }
  // the store's own files: not the empty files a refused creation left,
  // which are not opened nor counted (one is asked for to remove it)
  const storeRefused = env
    .refusedPaths()
    .filter(
      (p) => p.startsWith(STORE_PREFIX) && !leftovers.has(p.slice(STORE_PREFIX.length)),
    ).length;
  return { outcome, storeRefused, figureBefore, figureAfter: figureNow(o), wrote };
}

/** The table for one way a refusal lingers: every cell, its pass lines checked, the summary printed. */
export function tableTest(linger: (typeof LINGER)[number]): void {
  test(`the start, cell by cell, refusals lingering ${linger === "session" ? "for the session" : "into the next load"}: no file of the store's refused where a figure was known, at most a group at a first meeting, nothing written where not normal, normal once the holder has gone wherever the store fits`, async () => {
    const failures: string[] = [];
    const summary = new Map<string, number>();
    const count = (key: string) => summary.set(key, (summary.get(key) ?? 0) + 1);
    let cells = 0;
    let firstMeetingRefused = 0;
    let maxFirstMeeting = 0;
    for (const n of STORES) {
      for (const figure of FIGURES) {
        for (const taken of HOLDERS) {
          cells++;
          const o = copyOrigin(await storeOf(n), {}, UA);
          assert.equal(slots(o), n);
          setFigure(o, figure);
          const loads = [
            await load(o, taken, linger, n),
            await load(o, taken, linger, n),
            await load(o, 0, linger, n),
          ];
          const cell = `n=${n} figure=${figure} holder=${taken}`;
          loads.forEach((l, i) => {
            const name = `${cell} load ${i + 1}`;
            if (l.figureBefore !== null && l.storeRefused !== 0) {
              failures.push(
                `${name}: ${l.storeRefused} of the store's files refused, figure known`,
              );
            }
            if (l.figureBefore === null) {
              maxFirstMeeting = Math.max(maxFirstMeeting, l.storeRefused);
              firstMeetingRefused += l.storeRefused;
              if (l.storeRefused > 64) failures.push(`${name}: ${l.storeRefused} refused`);
            }
            if (l.outcome !== "normal" && l.wrote) failures.push(`${name}: wrote in the folder`);
            if (l.outcome !== "normal" && l.outcome !== "export only") {
              failures.push(`${name}: ${l.outcome}`);
            }
            if (
              l.figureBefore !== null &&
              l.figureAfter !== null &&
              l.figureAfter < l.figureBefore &&
              figure !== "other browser"
            ) {
              failures.push(`${name}: the figure lowered ${l.figureBefore} -> ${l.figureAfter}`);
            }
          });
          const last = loads[2]!;
          if (n <= 253 && last.outcome !== "normal") {
            failures.push(`${cell}: not normal once the holder had gone (${last.outcome})`);
          }
          if (n <= 253 && last.figureAfter !== null && last.figureAfter < 253 && n > 109) {
            failures.push(`${cell}: the figure left at ${last.figureAfter} after a normal start`);
          }
          count(`${loads.map((l) => (l.outcome === "normal" ? "N" : "E")).join("")}`);
        }
      }
    }
    console.log(
      `start table (refusals lingering ${linger}): ${cells} cells, ${cells * 3} loads; ` +
        `outcomes by load (N normal, E export only): ` +
        [...summary]
          .sort()
          .map(([k, v]) => `${k} ${v}`)
          .join(", ") +
        `; store files refused at first meetings: ${firstMeetingRefused} in all, at most ` +
        `${maxFirstMeeting} in one load; ${failures.length} failures`,
    );
    assert.deepEqual(failures.slice(0, 20), []);
  });
}
