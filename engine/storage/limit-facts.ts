// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Plain facts about a browser's limit on synchronous handles open at once,
// for the storage measurement: run only where a limit is met, in a scratch
// folder, every handle closed at the end. Each fact is one parameter of the
// model `limitHandles` imposes (handle-limit.ts), so that the model can be
// set to what the browser was seen to do.
//
//   closeThenNew   with the limit reached, k handles closed (k = 1, 16) and
//                  at once k new files opened, each with a fresh file
//                  handle: how many open (a place freed late, or at once)
//   existing       with the limit reached, k files that exist refused; then
//                  k handles closed and those files tried again at once and
//                  10, 50, 200 and 1,000 ms later, with a fresh file handle
//                  each time (`fresh`) or the refused one again (`reused`):
//                  how many have opened by each moment
//   getFile        with the limit reached, `getFile()` and `arrayBuffer()` of
//                  a 4 KB and a 1 MB file: whether it works and how long it
//                  takes (a read that needs no synchronous handle)
//   remove         with the limit reached, removing a file with no handle,
//                  and one whose `createSyncAccessHandle` was just refused
//   removeLater    files refused at the limit, then every handle let go of,
//                  and their removal tried at once and 1, 5 and 20 s later
//                  (a file of its own for each moment): how long a refused
//                  file's removal stays refused
//   worker         a second dedicated worker of the page holding handles:
//                  whether they count against the same limit

import type { DirectoryLike, FileHandleLike, SyncHandleLike } from "./opfs-backend.ts";
import { thrownMessage, thrownName } from "./errors.ts";

/** A second worker of the page that holds `count` handles in `folder` (a path from the root). */
export type HandleHelper = (
  folder: readonly string[],
  count: number,
) => Promise<{ readonly held: number; readonly release: () => Promise<void> }>;

export interface LimitFacts {
  /** Handles this worker could open when the facts began (all else closed). */
  readonly limitSeen: number;
  readonly closeThenNew: ReadonlyArray<{ readonly k: number; readonly opened: number }>;
  readonly existing: ReadonlyArray<{
    readonly k: number;
    /** Files refused while the limit was reached, before any was closed. */
    readonly refusedFirst: number;
    readonly atMs: readonly number[];
    /** Opened by each moment of `atMs`, with a fresh file handle each try. */
    readonly fresh: readonly number[];
    /** The same, trying the file handle that was refused. */
    readonly reused: readonly number[];
  }>;
  readonly getFile: ReadonlyArray<{
    readonly bytes: number;
    readonly ok: boolean;
    readonly ms: number | null;
    readonly error: string | null;
  }>;
  readonly remove: {
    readonly noHandle: { readonly ok: boolean; readonly error: string | null };
    readonly justRefused: { readonly ok: boolean; readonly error: string | null };
  };
  /** Each file refused at the limit, its removal tried this long after every handle was let go of. */
  readonly removeLater: ReadonlyArray<{
    readonly atMs: number;
    /** Whether its handle was refused first (else the fact is not shown). */
    readonly refused: boolean;
    readonly removed: boolean;
    readonly error: string | null;
  }>;
  /** Null where no second worker could be started. */
  readonly worker: {
    readonly helperHeld: number;
    /** What this worker could open while the helper held its handles. */
    readonly openedBeside: number;
    readonly error: string | null;
  } | null;
}

const AT_MS = [0, 10, 50, 200, 1000];

function said(err: unknown): string {
  return `${thrownName(err) ?? "(no name)"}: ${thrownMessage(err)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type Dir = DirectoryLike & {
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
};

/**
 * The facts, in `dir` (a scratch folder), whose path from the root is
 * `path` (for the helper). Nothing else of this worker may hold a handle.
 */
export async function limitFacts(
  dir: Dir,
  path: readonly string[],
  options: {
    readonly maxHandles: number;
    readonly helper?: HandleHelper;
    readonly now: () => number;
    /** When removals of refused files are tried (default 0, 1, 5 and 20 s). */
    readonly removeLaterMs?: readonly number[];
  },
): Promise<LimitFacts> {
  const now = options.now;
  const held: SyncHandleLike[] = [];
  let serial = 0;
  const newFile = async (): Promise<SyncHandleLike> => {
    const fh = await dir.getFileHandle(`n${serial++}`, { create: true });
    return await fh.createSyncAccessHandle();
  };
  /** Opens new files until the browser refuses one; how many it opened. */
  const fill = async (): Promise<number> => {
    let n = 0;
    while (held.length < options.maxHandles) {
      try {
        held.push(await newFile());
        n++;
      } catch {
        break;
      }
    }
    return n;
  };
  const closeSome = (k: number) => {
    for (let i = 0; i < k; i++) held.pop()?.close();
  };
  const write = async (name: string, bytes: number) => {
    const h = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
    try {
      if (bytes > 0) h.write(new Uint8Array(bytes).fill(7), { at: 0 });
      h.flush();
    } finally {
      h.close();
    }
  };

  try {
    // ---- made while below the limit ----
    await write("r4k", 4096);
    await write("r1m", 1024 * 1024);
    await write("gone", 16);
    for (let i = 0; i < 16; i++) await write(`e${i}`, 16);
    const laterMs = options.removeLaterMs ?? [0, 1000, 5000, 20000];
    for (let i = 0; i < laterMs.length; i++) await write(`later${i}`, 16);
    // places of the handles just closed, if the browser frees them late
    await delay(200);

    // ---- a second worker's handles ----
    let worker: LimitFacts["worker"] = null;
    if (options.helper !== undefined) {
      try {
        const h = await options.helper([...path, "helper"], 32);
        const openedBeside = await fill();
        closeSome(held.length);
        await h.release();
        worker = { helperHeld: h.held, openedBeside, error: null };
      } catch (err) {
        closeSome(held.length);
        worker = { helperHeld: 0, openedBeside: 0, error: said(err) };
      }
      await delay(200);
    }

    const limitSeen = await fill();

    // ---- getFile at the limit ----
    const getFile: Array<LimitFacts["getFile"][number]> = [];
    for (const [name, bytes] of [
      ["r4k", 4096],
      ["r1m", 1024 * 1024],
    ] as const) {
      const fh = await dir.getFileHandle(name, { create: false });
      const t = now();
      try {
        if (fh.getFile === undefined) throw new Error("getFile is missing");
        const data = await (await fh.getFile()).arrayBuffer();
        getFile.push({
          bytes,
          ok: data.byteLength === bytes,
          ms: Math.round((now() - t) * 10) / 10,
          error: data.byteLength === bytes ? null : `${data.byteLength} bytes read`,
        });
      } catch (err) {
        getFile.push({ bytes, ok: false, ms: null, error: said(err) });
      }
    }

    // ---- removing at the limit ----
    const tryRemove = async (name: string) => {
      try {
        await dir.removeEntry(name);
        return { ok: true, error: null };
      } catch (err) {
        return { ok: false, error: said(err) };
      }
    };
    const noHandle = await tryRemove("gone");
    let justRefused: LimitFacts["remove"]["justRefused"];
    const extra = await dir.getFileHandle("refused", { create: true });
    try {
      held.push(await extra.createSyncAccessHandle());
      justRefused = { ok: false, error: "not refused: a place was free" };
    } catch {
      justRefused = await tryRemove("refused");
    }
    const remove = { noHandle, justRefused };
    closeSome(held.length);
    await fill();

    // ---- closing k, then k new files at once ----
    const closeThenNew: Array<{ k: number; opened: number }> = [];
    for (const k of [1, 16]) {
      closeSome(k);
      const got = await Promise.allSettled(Array.from({ length: k }, () => newFile()));
      let opened = 0;
      for (const r of got) {
        if (r.status === "fulfilled") {
          held.push(r.value);
          opened++;
        }
      }
      closeThenNew.push({ k, opened });
      await fill();
    }

    // ---- files that exist, refused, then tried again after closing k ----
    const existing: Array<LimitFacts["existing"][number]> = [];
    for (const k of [1, 16]) {
      const counts: Record<"fresh" | "reused", number[]> = { fresh: [], reused: [] };
      let refusedFirst = 0;
      for (const how of ["fresh", "reused"] as const) {
        const names = Array.from({ length: k }, (_, i) => `e${i}`);
        const refusedHandles = new Map<string, FileHandleLike>();
        for (const name of names) {
          const fh = await dir.getFileHandle(name, { create: false });
          try {
            held.push(await fh.createSyncAccessHandle());
          } catch {
            refusedHandles.set(name, fh);
          }
        }
        if (how === "fresh") refusedFirst = refusedHandles.size;
        closeSome(k);
        const t0 = now();
        let opened = 0;
        const pending = new Map(refusedHandles);
        for (const at of AT_MS) {
          const wait = at - (now() - t0);
          if (wait > 0) await delay(wait);
          for (const [name, old] of [...pending]) {
            try {
              const fh = how === "fresh" ? await dir.getFileHandle(name, { create: false }) : old;
              held.push(await fh.createSyncAccessHandle());
              pending.delete(name);
              opened++;
            } catch {
              // still refused at this moment
            }
          }
          counts[how].push(opened);
        }
        // back to the limit, with the existing files closed again
        closeSome(held.length);
        await fill();
      }
      existing.push({ k, refusedFirst, atMs: AT_MS, fresh: counts.fresh, reused: counts.reused });
    }

    // ---- removal of files refused at the limit, once every handle is let go of ----
    const refusedLater: boolean[] = [];
    for (let i = 0; i < laterMs.length; i++) {
      const fh = await dir.getFileHandle(`later${i}`, { create: false });
      try {
        held.push(await fh.createSyncAccessHandle());
        refusedLater.push(false);
      } catch {
        refusedLater.push(true);
      }
    }
    closeSome(held.length);
    const removeLater: Array<LimitFacts["removeLater"][number]> = [];
    const t0 = now();
    for (const [i, at] of laterMs.entries()) {
      const wait = at - (now() - t0);
      if (wait > 0) await delay(wait);
      const r = await tryRemove(`later${i}`);
      removeLater.push({ atMs: at, refused: refusedLater[i]!, removed: r.ok, error: r.error });
    }
    return { limitSeen, closeThenNew, existing, getFile, remove, removeLater, worker };
  } finally {
    closeSome(held.length);
  }
}
