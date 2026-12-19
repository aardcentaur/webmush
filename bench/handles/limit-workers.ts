// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Facts about a browser's limit on synchronous handles that need a worker
// started after another has ended, for the storage measurement: the page
// runs `refuseAndEnd` in one worker, ends that worker with its handles still
// open (as a reload ends a page's worker), then runs `tryInNewWorker` in a
// new one, in the same scratch folder.
//
//   refuseAndEnd    files made while below the limit: `victims` to be tried
//                   later, and `latest`, written through a handle, flushed,
//                   closed, then written again with other bytes of the same
//                   length and flushed, its handle left open; then new files
//                   opened until the browser refuses one; then each victim
//                   asked for at the limit (refused, if the limit is met)
//   tryInNewWorker  in the new worker, `latest` read through `getFile()`:
//                   the second bytes, the first, or neither; then each victim
//                   asked for once, the first at once and the others 1, 5
//                   and 20 s after the worker began (a victim for each
//                   moment, so that one try does not spoil the next)

import type { DirectoryLike, SyncHandleLike } from "../../engine/storage/opfs-backend.ts";
import { thrownMessage, thrownName } from "../../engine/storage/errors.ts";

/** What the first worker saw before it was ended. */
export interface EndedWorkerFacts {
  /** Handles it held when the browser refused one (or `maxHandles`). */
  readonly limitSeen: number;
  /** Whether each victim was refused at the limit. */
  readonly victimsRefused: readonly boolean[];
  /** Both writes of `latest` done and flushed. */
  readonly latestWritten: boolean;
  readonly error: string | null;
}

/** What the new worker found. */
export interface NewWorkerFacts {
  /** `latest` through `getFile()`: the second write's bytes, the first's, or something else. */
  readonly latest: "second" | "first" | "neither" | null;
  readonly latestError: string | null;
  readonly tries: ReadonlyArray<{
    readonly atMs: number;
    readonly opened: boolean;
    readonly error: string | null;
  }>;
}

const LATEST = "latest";
const FIRST = 0x31;
const SECOND = 0x32;
const LATEST_BYTES = 4096;

function said(err: unknown): string {
  return `${thrownName(err) ?? "(no name)"}: ${thrownMessage(err)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The first worker's part, in `dir`. Returns its facts and the handles it
 * holds (the page ends the worker without closing them; a test closes them
 * itself).
 */
export async function refuseAndEnd(
  dir: DirectoryLike,
  options: { readonly victims: number; readonly maxHandles: number },
): Promise<{ readonly facts: EndedWorkerFacts; readonly held: SyncHandleLike[] }> {
  const held: SyncHandleLike[] = [];
  const victimsRefused: boolean[] = [];
  let limitSeen = 0;
  let latestWritten = false;
  try {
    for (let i = 0; i < options.victims; i++) {
      const h = await (await dir.getFileHandle(`v${i}`, { create: true })).createSyncAccessHandle();
      h.write(new Uint8Array(16).fill(7), { at: 0 });
      h.flush();
      h.close();
    }
    const fh = await dir.getFileHandle(LATEST, { create: true });
    const first = await fh.createSyncAccessHandle();
    first.write(new Uint8Array(LATEST_BYTES).fill(FIRST), { at: 0 });
    first.flush();
    first.close();
    const second = await fh.createSyncAccessHandle();
    held.push(second);
    second.write(new Uint8Array(LATEST_BYTES).fill(SECOND), { at: 0 });
    second.flush();
    latestWritten = true;
    for (let i = 0; held.length < options.maxHandles; i++) {
      try {
        held.push(
          await (await dir.getFileHandle(`n${i}`, { create: true })).createSyncAccessHandle(),
        );
      } catch {
        break;
      }
    }
    limitSeen = held.length;
    for (let i = 0; i < options.victims; i++) {
      try {
        held.push(
          await (await dir.getFileHandle(`v${i}`, { create: false })).createSyncAccessHandle(),
        );
        victimsRefused.push(false);
      } catch {
        victimsRefused.push(true);
      }
    }
    return { facts: { limitSeen, victimsRefused, latestWritten, error: null }, held };
  } catch (err) {
    return { facts: { limitSeen, victimsRefused, latestWritten, error: said(err) }, held };
  }
}

/** The new worker's part, in the same folder; `now` is the time since this worker began. */
export async function tryInNewWorker(
  dir: DirectoryLike,
  options: { readonly atMs: readonly number[]; readonly now: () => number },
): Promise<NewWorkerFacts> {
  let latest: NewWorkerFacts["latest"] = null;
  let latestError: string | null = null;
  try {
    const fh = await dir.getFileHandle(LATEST, { create: false });
    if (fh.getFile === undefined) throw new Error("getFile is missing");
    const data = new Uint8Array(await (await fh.getFile()).arrayBuffer());
    latest =
      data.length === LATEST_BYTES && data.every((b) => b === SECOND)
        ? "second"
        : data.length === LATEST_BYTES && data.every((b) => b === FIRST)
          ? "first"
          : "neither";
  } catch (err) {
    latestError = said(err);
  }
  const tries: Array<NewWorkerFacts["tries"][number]> = [];
  for (const [i, at] of options.atMs.entries()) {
    const wait = at - options.now();
    if (wait > 0) await delay(wait);
    try {
      const h = await (
        await dir.getFileHandle(`v${i}`, { create: false })
      ).createSyncAccessHandle();
      h.close();
      tries.push({ atMs: at, opened: true, error: null });
    } catch (err) {
      tries.push({ atMs: at, opened: false, error: said(err) });
    }
  }
  return { latest, latestError, tries };
}
