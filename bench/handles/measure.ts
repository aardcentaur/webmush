// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A measurement of what this browser's private file system allows, for the
// storage measurement page (worker.ts runs it in a worker, where
// synchronous handles exist). Nothing in the engine imports it.
//
// First and last it sweeps away any scratch folders left behind
// (any `<prefix>-scratch-*` or `<prefix>-store-*` folder), saying what it
// removed and what `estimate()` showed before and after. Then, in a scratch
// folder of the private file system (never the store's own folder):
//
//   handles        how many synchronous access handles can be open at once:
//                  new files are opened, and each given a small write and a
//                  flush as the store gives its files, until the browser
//                  refuses one or `maxHandles` is reached; the count, the
//                  exception and the time each open took
//   afterClosing   whether closing some of them lets as many new ones open
//   reopenSame     whether a file's handle can be opened again at once after
//                  it was closed
//   openExisting   how long opening `existing` files that are already there
//                  takes, all at once and one after another
//   largestWrite   the largest single write that succeeds, doubling from
//                  1 MB to `maxWriteBytes`
//   estimate       what the browser reports for usage and quota before, at
//                  the largest write, and after
//
// Every handle is closed before anything is removed; a folder whose
// recursive removal is refused is emptied entry by entry (a removal refused
// because a handle is still letting go is tried again a few times).
//
// Then the real store's budget, twice: on the browser as it is, and with a
// limit of `imposedLimit` handles imposed on it (handle-limit.ts), so that
// a browser without a limit runs the store's handling of one. That second
// run is the store's logic on this browser's file system, not the other
// browser's. Each run, in scratch store folders of its own:
//
//   import         a zip of `importFiles` small files in a MUSHclient
//                  folder's shape imported as the page imports one: all
//                  written where no limit is met; refused whole, nothing
//                  written, with the plain sentence, where one is
//   plan           with the limit known, the same import planned again:
//                  refused at the plan, every file, with the sentence
//   budget         with a limit known, files written until the budget
//                  refuses one, then the store opened again
//   elsewhere      with a limit known, that store started twice while a
//                  second holder keeps 32 places (the second worker of the
//                  page in a real browser, `taken` under an imposed limit):
//                  open only to be copied out, nothing in its folder
//                  written, and in the second start not one of its files
//                  refused; then, the holder gone, it opens normally with
//                  every file as it was (tried at once and after 1, 5 and
//                  20 s)
//   reopen         the store after the import opened again five times as
//                  the store opens (groups of 64 at once) and five times
//                  all at once, alternating, with the time of each step of
//                  the start
//   overLimit      a store made larger than the limit (its backend files
//                  written one at a time, never all open), then started
//                  three times: the first meeting (at most a group of its
//                  files refused), then twice with the figure known (only
//                  a probe refused); the handles refused in each counted,
//                  the store's own apart; every file exported with its
//                  bytes, and the folder's files the same bytes afterwards

import type { BundleEntry, Storage } from "../../engine/api/storage.ts";
import {
  isError,
  plainReason,
  thrownDetail,
  thrownMessage,
  thrownName,
} from "../../engine/storage/errors.ts";
import {
  limitHandles,
  refusedForPlaces,
  SAFARI_MEASURED,
} from "../../engine/storage/handle-limit.ts";
import {
  type HandleHelper,
  type LimitFacts,
  limitFacts,
} from "../../engine/storage/limit-facts.ts";
import { MemoryBackend } from "../../engine/storage/memory-backend.ts";
import {
  type DirectoryLike,
  type FileHandleLike,
  openOpfsBackend,
  type OpfsEnvironment,
  slotName,
  type SyncHandleLike,
} from "../../engine/storage/opfs-backend.ts";
import { startStorage } from "../../engine/storage/start.ts";
import { Store } from "../../engine/storage/store.ts";
import {
  exportEverything,
  exportZip,
  listFiles,
  planImport,
  runImport,
} from "../../engine/storage/transfer.ts";
import { unzipEntries, zipEntries } from "../../engine/storage/zip.ts";

/** The browser's directory with recursive removal, which the scratch folders need. */
export interface ScratchDirectory extends DirectoryLike {
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

export interface MeasureOptions {
  readonly maxHandles?: number;
  readonly existing?: number;
  readonly maxWriteBytes?: number;
  readonly importFiles?: number;
  /** The limit imposed for the second budget run; 0 for none. */
  readonly imposedLimit?: number;
  /** The page's origin, recorded with the figures. */
  readonly origin?: string;
  /** A second worker of the page that holds handles, for the limit's facts. */
  readonly helper?: HandleHelper;
  /** When the limit's facts try removing refused files (default 0, 1, 5 and 20 s). */
  readonly removeLaterMs?: readonly number[];
  /** Scratch folder names are this plus a random suffix. */
  readonly prefix?: string;
  /** Progress, in words, for the page. */
  readonly progress?: (text: string) => void;
  /** The clock in milliseconds. */
  readonly now?: () => number;
}

/** A thrown exception, as the browser gave it. */
export interface Thrown {
  readonly name: string;
  readonly message: string;
}

export interface Estimate {
  readonly usage: number | null;
  readonly quota: number | null;
  readonly error?: Thrown;
}

export interface Spread {
  readonly count: number;
  readonly medianMs: number | null;
  readonly p90Ms: number | null;
  readonly maxMs: number | null;
  readonly totalMs: number;
}

export interface StorageFigures {
  readonly scratch: string;
  readonly estimateBefore: Estimate;
  readonly estimatePeak: Estimate | null;
  readonly estimateAfter: Estimate;
  readonly handles: {
    readonly tried: number;
    readonly opened: number;
    /** The call that failed (`getFileHandle`, `createSyncAccessHandle`, `write`, `flush`). */
    readonly stoppedBy: (Thrown & { readonly op: string; readonly at: number }) | null;
    readonly msEach: readonly number[];
    readonly spread: Spread;
    /** The same spread for each fifth of the opens, to show whether opening slows as more are held. */
    readonly byFifth: readonly Spread[];
  };
  readonly afterClosing: {
    readonly closed: number;
    readonly openedNew: number;
    readonly tried: number;
    readonly error: Thrown | null;
  };
  readonly reopenSame: {
    readonly tries: number;
    readonly ok: number;
    readonly errors: readonly Thrown[];
    readonly spread: Spread;
  };
  /** Where a limit was met: plain facts about it (limit-facts.ts); else null. */
  readonly limitFacts: LimitFacts | null;
  /** Where none was met: the same facts under the imposed model (not another browser). */
  readonly limitFactsImposed: LimitFacts | null;
  readonly openExisting: {
    readonly files: number;
    readonly made: number;
    readonly together: {
      readonly ms: number;
      readonly opened: number;
      readonly error: Thrown | null;
    };
    readonly oneByOne: {
      readonly ms: number;
      readonly opened: number;
      readonly error: Thrown | null;
      readonly spread: Spread;
    };
  };
  readonly largestWrite: {
    readonly tries: readonly {
      readonly bytes: number;
      readonly ms: number;
      readonly ok: boolean;
      readonly error?: Thrown;
    }[];
    readonly largestOk: number | null;
    readonly failedAt: number | null;
  };
  readonly budget: readonly BudgetRun[];
  readonly cleanup: { readonly ok: boolean; readonly error: Thrown | null };
  readonly sweepBefore: Sweep;
  readonly sweepAfter: Sweep;
  readonly origin: string | null;
  /** What this measurement itself wrote: its own scratch data, not the client's. */
  readonly written: {
    /** The most held on disk at one time (handle files, existing files, the largest write, a scratch store). */
    readonly peakBytes: number;
  };
  /** What the origin's private file system holds after the clean-up, walked from its root. */
  readonly leftAfter: Listing;
  readonly tookMs: number;
}

/** A walk of the private file system: every entry, with a file's size when it could be read. */
export interface Listing {
  readonly entries: ReadonlyArray<{
    readonly path: string;
    readonly kind: "file" | "folder";
    readonly size: number | null;
    readonly error?: string;
  }>;
  readonly files: number;
  readonly folders: number;
  /** The sum of the sizes that could be read. */
  readonly bytes: number;
  /** Entries beyond `MAX_LISTED` are counted, not listed. */
  readonly truncated: boolean;
}

/** Scratch folders left behind and removed, and the browser's estimate around it. */
export interface Sweep {
  readonly removed: readonly string[];
  readonly failed: ReadonlyArray<{ readonly folder: string; readonly error: Thrown }>;
  readonly estimateBefore: Estimate;
  readonly estimateAfter: Estimate;
}

/** The store's budget in one browser environment: as it is, or with a limit imposed. */
export interface BudgetRun {
  /** "as it is", or "a limit of N imposed". */
  readonly label: string;
  readonly imposed: number | null;
  /** The most bytes this run's scratch stores held at one time. */
  readonly storedPeak: number;
  readonly import: {
    readonly files: number;
    readonly folders: number;
    readonly zipBytes: number;
    readonly ms: number | null;
    /** "imported" (all), "refused" (nothing written), "partly", "did not run", "not started". */
    readonly outcome: "imported" | "refused" | "partly" | "did not run" | "not started";
    readonly written: number;
    readonly failed: number;
    readonly errno: number | null;
    /** The player's sentence of the refusal or of the first failure. */
    readonly sentence: string | null;
    /** The detail of the error (for the log). */
    readonly detail: string | null;
    /** Files of the player's own after the import (the store held one before it). */
    readonly ownFilesAfter: number | null;
    /** Backend files the store held after it, and the browser's limit as the store knew it. */
    readonly slotsAfter: number | null;
    readonly handleLimit: number | null;
    readonly fileBudget: number | null;
    readonly openError: string | null;
  };
  /** The import planned again with the limit known; null when no limit was known. */
  readonly plan: {
    readonly refused: number;
    readonly files: number;
    readonly folders: number;
    readonly sentence: string | null;
  } | null;
  /** Filled to its budget and opened again; null when no limit was known. */
  readonly budget: {
    readonly ownFiles: number;
    readonly fileBudget: number;
    readonly refusal: string | null;
    readonly reopen: {
      readonly ok: boolean;
      readonly ownFiles: number | null;
      readonly error: string | null;
    };
  } | null;
  /**
   * With a limit known, the store at its budget opened while another holder
   * keeps 32 places, then opened again once it lets go; null where no limit
   * was known or no second holder could be had.
   */
  readonly elsewhere: {
    readonly held: number;
    /** The two starts while the holder keeps its places. */
    readonly starts: ReadonlyArray<{
      readonly openedAs: string;
      readonly refusals: number;
      /** Refusals of the store's own files (the rest were probes). */
      readonly storeRefusals: number;
    }>;
    readonly unchanged: boolean | null;
    /** After the holder let go: each start's result, at once and 1, 5 and 20 s later, until normal. */
    readonly after: ReadonlyArray<{
      readonly afterMs: number;
      readonly openedAs: string;
      readonly ownFiles: number | null;
      /** Every file of the player's read back with the bytes it had before. */
      readonly intact: boolean | null;
      readonly refusals: number;
      readonly storeRefusals: number;
      /** Each step of that start and how long it took (the probes and the figure test among them). */
      readonly steps: ReadonlyArray<{ readonly step: string; readonly ms: number }>;
    }>;
    readonly ownFilesBefore: number;
  } | null;
  /**
   * Opened again after the import (as a new page opens it): five times in
   * groups as the store opens, five times all at once; `ms` the median in
   * groups; each step's median time in groups.
   */
  readonly reopen: {
    readonly ok: boolean;
    readonly ms: number;
    readonly error: string | null;
    readonly grouped: Spread;
    readonly together: Spread;
    readonly steps: ReadonlyArray<{ readonly step: string; readonly medianMs: number }>;
  } | null;
  readonly overLimit: {
    readonly files: number;
    /** The bytes of its backend files. */
    readonly storedBytes: number;
    readonly openError: string | null;
    /** How the store opened: normally, or for export only; null when it did not. */
    readonly openedAs: "started" | "exportOnly" | null;
    /** For export only: how many of its files the browser let be held at start. */
    readonly opened: number | null;
    readonly exported: number | null;
    readonly exportedSame: boolean | null;
    /** Files the export named as left out. */
    readonly notExported: number | null;
    readonly exportError: string | null;
    /** Files the last export read without a handle. */
    readonly notLatest: number | null;
    /** For export only: every backend file the same bytes after listing, exporting and shutting down. */
    readonly unchanged: boolean | null;
    /** Each start: how it opened and how many handles the browser refused in it (the store's own apart). */
    readonly sessions: ReadonlyArray<{
      readonly openedAs: string;
      readonly opened: number | null;
      readonly refusals: number;
      readonly storeRefusals: number;
    }>;
  };
}

function caught(err: unknown): Thrown {
  return { name: thrownName(err) ?? "(no name)", message: thrownMessage(err) };
}

/** Milliseconds rounded to a tenth. */
const tenth = (ms: number) => Math.round(ms * 10) / 10;

export function spread(ms: readonly number[]): Spread {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q: number) =>
    s.length === 0 ? null : s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  return {
    count: s.length,
    medianMs: at(0.5),
    p90Ms: at(0.9),
    maxMs: s.length === 0 ? null : s[s.length - 1]!,
    totalMs: tenth(s.reduce((a, b) => a + b, 0)),
  };
}

async function estimateOf(env: OpfsEnvironment): Promise<Estimate> {
  try {
    const e = await env.estimate();
    return { usage: e?.usage ?? null, quota: e?.quota ?? null };
  } catch (err) {
    return { usage: null, quota: null, error: caught(err) };
  }
}

/** A small tree in a MUSHclient folder's shape: worlds, plugins, state, lua, sounds, logs. */
export function generatedTree(files: number): BundleEntry[] {
  const folders = [
    "worlds",
    "worlds\\plugins",
    "worlds\\plugins\\state",
    "worlds\\plugins\\images",
    "lua",
    "lua\\lib",
    "sounds",
    "sounds\\combat",
    "logs",
    "scripts",
  ];
  const out: BundleEntry[] = folders.map((f) => ({ path: `MUSHclient\\${f}`, kind: "folder" }));
  for (let i = 0; i < files; i++) {
    const folder = folders[i % folders.length]!;
    const size = 200 + ((i * 7919) % 1800);
    const data = new Uint8Array(size);
    for (let j = 0; j < size; j++) data[j] = 32 + ((i + j) % 90);
    out.push({
      path: `MUSHclient\\${folder}\\file${String(i).padStart(4, "0")}.txt`,
      kind: "file",
      data,
    });
  }
  return out;
}

function randomSuffix(): string {
  return Math.floor(Math.random() * 2 ** 32)
    .toString(16)
    .padStart(8, "0");
}

/**
 * `env` with the handles it refuses counted: every `createSyncAccessHandle`
 * that fails with the limit's signature, however many are held; `in(folder)`
 * counts those of files inside `folder` (a store's own files, not probes).
 */
export function countRefusals(
  env: OpfsEnvironment,
): OpfsEnvironment & { readonly refusals: () => number; readonly in: (folder: string) => number } {
  const refused: string[] = [];
  const wrapFile = (f: FileHandleLike, path: string): FileHandleLike => ({
    ...(f.getFile === undefined ? {} : { getFile: f.getFile.bind(f) }),
    createSyncAccessHandle: async () => {
      try {
        return await f.createSyncAccessHandle();
      } catch (err) {
        if (refusedForPlaces(err)) refused.push(path);
        throw err;
      }
    },
  });
  const wrapDir = (d: DirectoryLike, path: string): DirectoryLike => {
    const removable = d as DirectoryLike & {
      removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
    };
    const join = (name: string) => (path === "" ? name : `${path}/${name}`);
    return {
      getFileHandle: async (name, o) => wrapFile(await d.getFileHandle(name, o), join(name)),
      getDirectoryHandle: async (name, o) =>
        wrapDir(await d.getDirectoryHandle(name, o), join(name)),
      removeEntry: (name: string, options?: { recursive?: boolean }) =>
        options === undefined ? d.removeEntry(name) : removable.removeEntry(name, options),
      keys: () => d.keys(),
    } as DirectoryLike;
  };
  return {
    ...env,
    root: async () => wrapDir(await env.root(), ""),
    refusals: () => refused.length,
    in: (folder) => refused.filter((p) => p.startsWith(`${folder}/`)).length,
  };
}

/** Runs the whole measurement; never throws for a refusal by the browser (that is a figure). */
export async function measureStorage(
  env: OpfsEnvironment,
  options: MeasureOptions = {},
): Promise<StorageFigures> {
  const maxHandles = options.maxHandles ?? 5000;
  const existing = options.existing ?? 500;
  const maxWrite = options.maxWriteBytes ?? 256 * 1024 * 1024;
  const importCount = options.importFiles ?? 1000;
  const imposed = options.imposedLimit ?? 253;
  const prefix = options.prefix ?? "webmush-measure";
  const say = options.progress ?? (() => {});
  const now = options.now ?? (() => performance.now());
  const t0 = now();
  const root = (await env.root()) as ScratchDirectory;
  say("Removing scratch folders an earlier run left");
  const sweepBefore = await sweep(env, root, prefix);
  const scratch = `${prefix}-scratch-${randomSuffix()}`;
  const dir = (await root.getDirectoryHandle(scratch, { create: true })) as ScratchDirectory;
  const estimateBefore = await estimateOf(env);
  // A few bytes per handle file: enough for a write and a flush, as the
  // store gives each of its files, and nothing more on disk.
  const header = new Uint8Array(16).fill(1);

  // ---- how many handles can be open at once ----
  const held: SyncHandleLike[] = [];
  const msEach: number[] = [];
  let stoppedBy: StorageFigures["handles"]["stoppedBy"] = null;
  for (let i = 0; i < maxHandles; i++) {
    if (i % 250 === 0) say(`Opening handles: ${i} open so far (up to ${maxHandles})`);
    const t = now();
    let op = "getFileHandle";
    try {
      const fh = await dir.getFileHandle(`h${i}`, { create: true });
      op = "createSyncAccessHandle";
      const h = await fh.createSyncAccessHandle();
      held.push(h);
      op = "write";
      h.write(header, { at: 0 });
      op = "flush";
      h.flush();
    } catch (err) {
      stoppedBy = { op, at: i, ...caught(err) };
      break;
    }
    msEach.push(tenth(now() - t));
  }
  const fifth = Math.max(1, Math.ceil(msEach.length / 5));
  const byFifth: Spread[] = [];
  for (let i = 0; i < msEach.length; i += fifth) byFifth.push(spread(msEach.slice(i, i + fifth)));
  const handles = {
    tried: maxHandles,
    opened: held.length,
    stoppedBy,
    msEach,
    spread: spread(msEach),
    byFifth,
  };

  // ---- closing some: do as many new ones open? ----
  say("Closing ten handles and opening ten new files");
  const closeCount = Math.min(10, held.length);
  for (let i = 0; i < closeCount; i++) held.pop()!.close();
  let openedNew = 0;
  let newError: Thrown | null = null;
  for (let i = 0; i < 10; i++) {
    try {
      const fh = await dir.getFileHandle(`n${i}`, { create: true });
      held.push(await fh.createSyncAccessHandle());
      openedNew++;
    } catch (err) {
      newError = caught(err);
      break;
    }
  }
  const afterClosing = { closed: closeCount, openedNew, tried: 10, error: newError };

  // ---- a handle reopened at once after closing ----
  say("Reopening a file's handle at once after closing it");
  let reopenOk = 0;
  const reopenErrors: Thrown[] = [];
  const reopenMs: number[] = [];
  const tries = Math.min(20, held.length);
  for (let i = 0; i < tries; i++) {
    const h = held.shift()!;
    h.close();
    const t = now();
    try {
      const fh = await dir.getFileHandle(`h${i}`, { create: false });
      held.push(await fh.createSyncAccessHandle());
      reopenOk++;
      reopenMs.push(tenth(now() - t));
    } catch (err) {
      reopenErrors.push(caught(err));
    }
  }
  const reopenSame = {
    tries,
    ok: reopenOk,
    errors: reopenErrors.slice(0, 5),
    spread: spread(reopenMs),
  };
  for (const h of held.splice(0)) {
    try {
      h.close();
    } catch {
      // already closed
    }
  }

  // ---- plain facts about the limit, where one was met ----
  let facts: LimitFacts | null = null;
  if (stoppedBy !== null && stoppedBy.op === "createSyncAccessHandle") {
    const met = { name: stoppedBy.name, message: stoppedBy.message };
    if (refusedForPlaces(Object.assign(new Error(met.message), { name: met.name }))) {
      say("Recording what the browser does at its limit");
      await delay(200);
      const fd = (await dir.getDirectoryHandle("facts", { create: true })) as ScratchDirectory;
      facts = await limitFacts(fd, [scratch, "facts"], {
        maxHandles,
        now,
        ...(options.helper === undefined ? {} : { helper: options.helper }),
        ...(options.removeLaterMs === undefined ? {} : { removeLaterMs: options.removeLaterMs }),
      });
    }
  }
  // Where none was met, the same facts under the imposed model, so that the
  // facts' own code runs in this browser and shows the model's parameters.
  let factsImposed: LimitFacts | null = null;
  if (facts === null && imposed > 0) {
    say("Recording the same facts under the imposed limit");
    const wrapped = limitHandles(env, imposed, SAFARI_MEASURED);
    const wroot = await wrapped.root();
    const wscratch = await wroot.getDirectoryHandle(scratch, { create: true });
    const fd = (await wscratch.getDirectoryHandle("facts-imposed", {
      create: true,
    })) as DirectoryLike & { removeEntry(name: string): Promise<void> };
    factsImposed = await limitFacts(fd, [scratch, "facts-imposed"], {
      maxHandles,
      now,
      ...(options.helper === undefined ? {} : { helper: options.helper }),
      ...(options.removeLaterMs === undefined ? {} : { removeLaterMs: options.removeLaterMs }),
    });
  }

  // ---- opening files that exist already ----
  say(`Making ${existing} files, then opening them all at once and one by one`);
  const ex = (await dir.getDirectoryHandle("existing", { create: true })) as ScratchDirectory;
  let made = 0;
  for (let i = 0; i < existing; i++) {
    try {
      const fh = await ex.getFileHandle(`e${i}`, { create: true });
      const h = await fh.createSyncAccessHandle();
      h.write(header, { at: 0 });
      h.close();
      made++;
    } catch {
      break;
    }
  }
  const openAllOf = async (together: boolean) => {
    const opened: SyncHandleLike[] = [];
    const each: number[] = [];
    let error: Thrown | null = null;
    const t = now();
    const one = async (i: number) => {
      const s = now();
      const fh = await ex.getFileHandle(`e${i}`, { create: false });
      const h = await fh.createSyncAccessHandle();
      opened.push(h);
      each.push(tenth(now() - s));
    };
    if (together) {
      const settled = await Promise.allSettled(Array.from({ length: made }, (_, i) => one(i)));
      const bad = settled.find((r) => r.status === "rejected");
      if (bad !== undefined) error = caught((bad as PromiseRejectedResult).reason);
    } else {
      for (let i = 0; i < made; i++) {
        try {
          await one(i);
        } catch (err) {
          error = caught(err);
          break;
        }
      }
    }
    const ms = tenth(now() - t);
    for (const h of opened) h.close();
    return { ms, opened: opened.length, error, spread: spread(each) };
  };
  const tog = await openAllOf(true);
  const seq = await openAllOf(false);
  const openExisting = {
    files: existing,
    made,
    together: { ms: tog.ms, opened: tog.opened, error: tog.error },
    oneByOne: { ms: seq.ms, opened: seq.opened, error: seq.error, spread: seq.spread },
  };

  // ---- the largest single write ----
  const writes: Array<{ bytes: number; ms: number; ok: boolean; error?: Thrown }> = [];
  let largestOk: number | null = null;
  let failedAt: number | null = null;
  let estimatePeak: Estimate | null = null;
  try {
    const fh = await dir.getFileHandle("big", { create: true });
    const h = await fh.createSyncAccessHandle();
    for (let bytes = 1024 * 1024; bytes <= maxWrite; bytes *= 2) {
      say(`Writing ${bytes / (1024 * 1024)} MB in one write`);
      const t = now();
      try {
        // one file, emptied before each write: the peak on disk is the
        // largest single write, not the sum of the series
        h.truncate(0);
        h.flush();
        const n = h.write(new Uint8Array(bytes), { at: 0 });
        h.flush();
        if (n !== bytes) {
          throw Object.assign(new Error(`wrote ${n} of ${bytes}`), { name: "ShortWrite" });
        }
        writes.push({ bytes, ms: tenth(now() - t), ok: true });
        largestOk = bytes;
      } catch (err) {
        writes.push({ bytes, ms: tenth(now() - t), ok: false, error: caught(err) });
        failedAt = bytes;
        break;
      }
    }
    estimatePeak = await estimateOf(env);
    h.truncate(0);
    h.flush();
    h.close();
    await removeOne(dir, "big");
  } catch (err) {
    writes.push({ bytes: 0, ms: 0, ok: false, error: caught(err) });
  }

  // ---- the raw scratch folder goes before the store's runs ----
  say("Removing the scratch folder");
  let cleanupError: Thrown | null = null;
  try {
    await removeFolder(root, scratch);
  } catch (err) {
    cleanupError = caught(err);
  }

  const budget: BudgetRun[] = [];
  // The second holder of places: the page's second worker where the
  // browser has a limit of its own, `taken` where one is imposed.
  const helper = options.helper;
  const realHolder: Holder | null =
    helper === undefined
      ? null
      : (count) => helper([`${prefix}-store-holder-${randomSuffix()}`], count);
  const runs: Array<[string, (taken: number) => OpfsEnvironment, number | null, Holder | null]> = [
    ["as it is", () => env, null, realHolder],
  ];
  if (imposed > 0) {
    // as Safari was measured: a refused file stays refused for the session
    // (each start is a session of its own: a new wrapper), getFile needs
    // no place, places come free at once; another holder's places taken
    runs.push([
      `a limit of ${imposed} imposed`,
      (taken) => limitHandles(env, imposed, { ...SAFARI_MEASURED, taken }),
      imposed,
      null,
    ]);
  }
  for (const [label, make, limit, holder] of runs) {
    budget.push(
      await budgetRun(root, {
        label,
        imposed: limit,
        make,
        holder,
        reference: imposed > 0 ? imposed : 253,
        prefix,
        count: importCount,
        say,
        now,
      }),
    );
  }
  say("Removing scratch folders");
  const sweepAfter = await sweep(env, root, prefix);
  for (const f of sweepAfter.failed) cleanupError ??= f.error;
  const estimateAfter = await estimateOf(env);
  say("Listing what the private file system still holds");
  const leftAfter = await listAll(root);
  const handleBytes = (handles.opened + afterClosing.openedNew) * header.length;
  const peakBytes = Math.max(
    handleBytes + made * header.length + (largestOk ?? 0),
    ...budget.map((b) => b.storedPeak),
  );
  return {
    scratch,
    estimateBefore,
    estimatePeak,
    estimateAfter,
    handles,
    afterClosing,
    reopenSame,
    limitFacts: facts,
    limitFactsImposed: factsImposed,
    openExisting,
    largestWrite: { tries: writes, largestOk, failedAt },
    budget,
    cleanup: { ok: cleanupError === null, error: cleanupError },
    sweepBefore,
    sweepAfter,
    origin: options.origin ?? null,
    written: { peakBytes },
    leftAfter,
    tookMs: Math.round(now() - t0),
  };
}

const MAX_LISTED = 200;

/**
 * Every entry under `root`, with each file's size (read through a handle
 * opened and closed at once). Reads only; a file another page holds is
 * listed with the browser's refusal instead of a size.
 */
export async function listAll(root: ScratchDirectory): Promise<Listing> {
  const entries: Array<Listing["entries"][number]> = [];
  let files = 0;
  let folders = 0;
  let bytes = 0;
  const walk = async (dir: ScratchDirectory, prefix: string): Promise<void> => {
    const names: string[] = [];
    for await (const n of dir.keys()) names.push(n);
    for (const n of names.sort()) {
      const path = prefix + n;
      let sub: ScratchDirectory | null = null;
      try {
        sub = (await dir.getDirectoryHandle(n, { create: false })) as ScratchDirectory;
      } catch {
        sub = null;
      }
      if (sub !== null) {
        folders++;
        if (entries.length < MAX_LISTED) {
          entries.push({ path: path + "/", kind: "folder", size: null });
        }
        await walk(sub, path + "/");
        continue;
      }
      files++;
      let size: number | null = null;
      let error: string | undefined;
      try {
        const h = await (await dir.getFileHandle(n, { create: false })).createSyncAccessHandle();
        try {
          size = h.getSize();
        } finally {
          h.close();
        }
        bytes += size;
      } catch (err) {
        error = thrownDetail(err);
      }
      if (entries.length < MAX_LISTED) {
        entries.push({ path, kind: "file", size, ...(error === undefined ? {} : { error }) });
      }
    }
  };
  await walk(root, "");
  return { entries, files, folders, bytes, truncated: files + folders > entries.length };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Removes a folder of `parent`: recursively when the browser allows it, and
 * otherwise entry by entry, each removal refused for a handle still letting
 * go tried again a few times.
 */
export async function removeFolder(parent: ScratchDirectory, name: string): Promise<void> {
  try {
    await parent.removeEntry(name, { recursive: true });
    return;
  } catch {
    // emptied one entry at a time below
  }
  const dir = (await parent.getDirectoryHandle(name, { create: false })) as ScratchDirectory;
  const names: string[] = [];
  for await (const n of dir.keys()) names.push(n);
  for (const n of names) {
    let sub = false;
    try {
      await dir.getDirectoryHandle(n, { create: false });
      sub = true;
    } catch {
      sub = false;
    }
    if (sub) await removeFolder(dir, n);
    else await removeOne(dir, n);
  }
  await removeOne(parent, name);
}

async function removeOne(dir: ScratchDirectory, name: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      await dir.removeEntry(name);
      return;
    } catch (err) {
      if (thrownName(err) === "NotFoundError") return;
      if (tries >= 8) throw err;
      await delay(25 * 2 ** Math.min(tries, 5));
    }
  }
}

/** Removes every scratch folder left behind (`<prefix>-scratch-*`, `<prefix>-store-*`). */
async function sweep(env: OpfsEnvironment, root: ScratchDirectory, prefix: string): Promise<Sweep> {
  const estimateBefore = await estimateOf(env);
  const removed: string[] = [];
  const failed: Array<{ folder: string; error: Thrown }> = [];
  const names: string[] = [];
  for await (const n of root.keys()) {
    if (n.startsWith(`${prefix}-scratch-`) || n.startsWith(`${prefix}-store-`)) names.push(n);
  }
  for (const n of names.sort()) {
    try {
      await removeFolder(root, n);
      removed.push(n);
    } catch (err) {
      failed.push({ folder: n, error: caught(err) });
    }
  }
  return { removed, failed, estimateBefore, estimateAfter: await estimateOf(env) };
}

/** A second holder of `count` places, for as long as it is not released. */
type Holder = (
  count: number,
) => Promise<{ readonly held: number; readonly release: () => Promise<void> }>;

interface RunOptions {
  readonly label: string;
  readonly imposed: number | null;
  /** The browser for one session (one page), with `taken` places held by another holder. */
  readonly make: (taken: number) => OpfsEnvironment;
  /** A real second holder of places; null where `make`'s `taken` stands in for one. */
  readonly holder: Holder | null;
  /** The limit a store is made larger than where none is met. */
  readonly reference: number;
  readonly prefix: string;
  readonly count: number;
  readonly say: (text: string) => void;
  readonly now: () => number;
}

/**
 * The budget is measured on stores that keep every file in a slot of its
 * own. With a pack, small files take none of the budget's places.
 */
const SLOTS_ONLY = { packs: false } as const;

/** The store's budget on `env`: the import, the plan, the budget filled, a store over the limit. */
async function budgetRun(root: ScratchDirectory, o: RunOptions): Promise<BudgetRun> {
  const { say, now } = o;
  const folder = `${o.prefix}-store-${randomSuffix()}`;
  const openStore = async (opfs: Parameters<typeof openOpfsBackend>[1] = {}) =>
    await Store.open(await openOpfsBackend(o.make(0), { folder, ...opfs }), [], SLOTS_ONLY);
  const tree = generatedTree(o.count);
  say(`${o.label}: packing ${o.count} files into a zip`);
  const zip = await zipEntries(tree);
  const picked = [{ name: "measure.zip", data: zip }];
  const imp = {
    files: o.count,
    folders: tree.filter((e) => e.kind === "folder").length,
    zipBytes: zip.length,
  };
  let result: BudgetRun["import"];
  let plan: BudgetRun["plan"] = null;
  let budget: BudgetRun["budget"] = null;
  let reopen: BudgetRun["reopen"] = null;
  let elsewhere: BudgetRun["elsewhere"] = null;
  let store: Store | null = null;
  let storedPeak = 0;
  try {
    store = await openStore();
  } catch (err) {
    result = {
      ...imp,
      ms: null,
      outcome: "not started",
      written: 0,
      failed: 0,
      errno: null,
      sentence: null,
      detail: null,
      ownFilesAfter: null,
      slotsAfter: null,
      handleLimit: null,
      fileBudget: null,
      openError: thrownDetail(err),
    };
  }
  if (store !== null) {
    // one file of the player's own before the import
    store.writeFile(store.installFolder + "worlds\\before.txt", new Uint8Array([1]));
    const ownBefore = (await store.usage()).ownFiles;
    say(`${o.label}: importing the zip of ${o.count} files into a scratch store`);
    const t = now();
    const outcome = await runImport(store, picked);
    const ms = Math.round(now() - t);
    const u = await store.usage();
    storedPeak = Math.max(storedPeak, u.storedBytes);
    const after = {
      ownFilesAfter: u.ownFiles,
      slotsAfter: u.slots,
      handleLimit: u.handleLimit,
      fileBudget: u.fileBudget,
      openError: null,
    };
    if (isError(outcome)) {
      result = {
        ...imp,
        ms,
        outcome: u.ownFiles === ownBefore ? "refused" : "did not run",
        written: 0,
        failed: 0,
        errno: outcome.errno,
        sentence: plainReason(outcome),
        detail: outcome.detail,
        ...after,
      };
    } else {
      const first = outcome.failed[0];
      // refused at the plan: every file refused for the budget, nothing written
      const refusedWhole =
        outcome.written.length === 0 &&
        outcome.failed.length > 0 &&
        outcome.failed.every((f) => f.error.errno === 24) &&
        u.ownFiles === ownBefore;
      result = {
        ...imp,
        ms,
        outcome: outcome.failed.length === 0 ? "imported" : refusedWhole ? "refused" : "partly",
        written: outcome.written.length,
        failed: outcome.failed.length,
        errno: first?.error.errno ?? null,
        sentence: first === undefined ? null : plainReason(first.error),
        detail: first === undefined ? null : `${first.source}: ${first.error.detail}`,
        ...after,
      };
    }
    if (u.handleLimit !== null) {
      say(`${o.label}: planning the import again with the limit known`);
      const again = await planImport(store, picked);
      if (!isError(again)) {
        const refused = again.files.filter((f) => f.status === "refused");
        plan = {
          refused: refused.length,
          files: again.files.length,
          folders: again.folders.length,
          sentence: refused[0]?.error === undefined ? null : plainReason(refused[0].error),
        };
      }
      say(`${o.label}: writing files until the budget refuses one`);
      let refusal: string | null = null;
      for (let i = 0; i < 10_000; i++) {
        const r = store.writeFile(`${store.installFolder}logs\\b${i}.txt`, new Uint8Array([2]));
        if (r === undefined) continue;
        if (r.errno !== 28) {
          refusal = plainReason(r);
          break;
        }
        const more = await store.prepare(1);
        if (more !== undefined) {
          refusal = plainReason(more);
          break;
        }
        i--;
      }
      const filled = await store.usage();
      storedPeak = Math.max(storedPeak, filled.storedBytes);
      const snapshot = filesOf(store);
      await store.shutdown();
      store = null;
      let again2: NonNullable<BudgetRun["budget"]>;
      try {
        const s2 = await openStore();
        const u2 = await s2.usage();
        await s2.shutdown();
        again2 = {
          ownFiles: filled.ownFiles,
          fileBudget: filled.fileBudget ?? 0,
          refusal,
          reopen: { ok: true, ownFiles: u2.ownFiles, error: null },
        };
      } catch (err) {
        again2 = {
          ownFiles: filled.ownFiles,
          fileBudget: filled.fileBudget ?? 0,
          refusal,
          reopen: { ok: false, ownFiles: null, error: thrownDetail(err) },
        };
      }
      budget = again2;
      elsewhere = await elsewhereRun(root, o, folder, filled.ownFiles, snapshot);
    }
    if (store !== null) await store.shutdown();
    say(`${o.label}: opening the scratch store again, in groups and all at once`);
    const grouped: number[] = [];
    const together: number[] = [];
    const steps = new Map<string, number[]>();
    let error: string | null = null;
    for (let k = 0; k < 10 && error === null; k++) {
      const all = k % 2 === 1;
      const marks: Array<[string, number]> = [];
      const r0 = now();
      try {
        const s3 = await Store.open(
          await openOpfsBackend(o.make(0), {
            folder,
            ...(all ? { group: 1e9 } : {}),
            onMark: (step, ms) => marks.push([step, ms]),
          }),
          [],
          { ...SLOTS_ONLY, onMark: (step, ms) => marks.push([step, ms]) },
        );
        (all ? together : grouped).push(tenth(now() - r0));
        await s3.shutdown();
      } catch (err) {
        error = thrownDetail(err);
      }
      if (!all) {
        for (const [step, ms] of marks) steps.set(step, [...(steps.get(step) ?? []), ms]);
      }
    }
    reopen = {
      ok: error === null,
      ms: spread(grouped).medianMs ?? 0,
      error,
      grouped: spread(grouped),
      together: spread(together),
      steps: [...steps].map(([step, ms]) => ({ step, medianMs: spread(ms).medianMs ?? 0 })),
    };
  }
  // larger than the limit met, or than the imposed one where none was
  const over = (result!.handleLimit ?? o.reference) + 50;
  const overLimit = await overLimitRun(root, o, over);
  try {
    await removeFolder(root, folder);
  } catch {
    // the sweep at the end tries again and reports it
  }
  storedPeak = Math.max(storedPeak, overLimit.storedBytes);
  return {
    label: o.label,
    imposed: o.imposed,
    storedPeak,
    import: result!,
    plan,
    budget,
    elsewhere,
    reopen,
    overLimit,
  };
}

/** Every file of the player's in a store, by path, with its bytes. */
function filesOf(store: Storage): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const listed = listFiles(store);
  if (isError(listed)) return out;
  for (const f of listed) {
    const data = store.readFile(store.installFolder + f.path);
    if (!isError(data)) out.set(f.path, data);
  }
  return out;
}

/** Every file of a scratch store folder, read one at a time through a handle opened for it. */
async function folderBytes(
  root: ScratchDirectory,
  folder: string,
): Promise<Map<string, Uint8Array>> {
  const dir = await root.getDirectoryHandle(folder, { create: false });
  const out = new Map<string, Uint8Array>();
  for await (const name of dir.keys()) {
    const h = await (await dir.getFileHandle(name, { create: false })).createSyncAccessHandle();
    try {
      const data = new Uint8Array(h.getSize());
      if (data.length > 0) h.read(data, { at: 0 });
      out.set(name, data);
    } finally {
      h.close();
    }
  }
  return out;
}

function sameFolder(a: Map<string, Uint8Array>, b: Map<string, Uint8Array>): boolean {
  if (a.size !== b.size) return false;
  for (const [name, x] of a) {
    const y = b.get(name);
    if (y === undefined || y.length !== x.length || !x.every((v, i) => v === y[i])) return false;
  }
  return true;
}

/**
 * A store of `count` files whose backend files are written one at a time
 * (built in memory, then copied file by file, never all open), then started
 * three times on the browser, each a session of its own: the first meeting
 * with the limit, then twice with the figure known; exported each time.
 */
async function overLimitRun(
  root: ScratchDirectory,
  o: RunOptions,
  count: number,
): Promise<BudgetRun["overLimit"]> {
  const folder = `${o.prefix}-store-${randomSuffix()}`;
  o.say(`${o.label}: making a store of ${count} files without opening them all`);
  const mem = new MemoryBackend();
  const built = await Store.open(mem, [], { poolTarget: 8 });
  const expected = new Map<string, number>();
  await built.prepare(count + 8);
  for (let i = 0; i < count; i++) {
    const path = `worlds\\plugins\\o${String(i).padStart(5, "0")}.lua`;
    const data = new Uint8Array(100 + (i % 50)).fill(48 + (i % 10));
    if (built.writeFile(built.installFolder + path, data) === undefined) {
      expected.set(path, data.length);
    }
  }
  await built.shutdown();
  const base = { files: count, storedBytes: mem.bytes() };
  const none = {
    openedAs: null,
    opened: null,
    exported: null,
    exportedSame: null,
    notExported: null,
    notLatest: null,
    exportError: null,
    unchanged: null,
    sessions: [],
  };
  try {
    const dir = await root.getDirectoryHandle(folder, { create: true });
    for (const [n, f] of mem.files) {
      const fh = await dir.getFileHandle(slotName(n), { create: true });
      const h = await fh.createSyncAccessHandle();
      try {
        h.write(f.buf.subarray(0, f.len), { at: 0 });
        h.flush();
      } finally {
        h.close();
      }
    }
  } catch (err) {
    return { ...base, ...none, openError: `making it: ${thrownDetail(err)}` };
  }
  /** Whether a zip holds every file of the store with its bytes. */
  const holdsAll = async (zip: Uint8Array): Promise<{ count: number; same: boolean } | string> => {
    const entries = await unzipEntries(zip);
    if (isError(entries)) return entries.detail;
    const files = entries.filter((e) => e.kind === "file");
    const same =
      files.length === expected.size &&
      files.every((e) => {
        const key = e.path.replace(/^MUSHclient\\/, "");
        const want = expected.get(key);
        const n = Number(/o(\d{5})\.lua$/.exec(key)?.[1]);
        return (
          want !== undefined && e.data!.length === want && e.data!.every((b) => b === 48 + (n % 10))
        );
      });
    return { count: files.length, same };
  };
  const sessions: Array<BudgetRun["overLimit"]["sessions"][number]> = [];
  let out: BudgetRun["overLimit"] = { ...base, ...none, openError: null };
  try {
    const before = await folderBytes(root, folder);
    for (let session = 1; session <= 3; session++) {
      o.say(`${o.label}: starting the store of ${count} files (start ${session} of 3)`);
      const env = countRefusals(o.make(0));
      const r = await startStorage(
        { backend: "browser", bundle: [] },
        {
          opfs: env,
          opfsOptions: { folder },
          store: SLOTS_ONLY,
        },
      );
      const counted = { refusals: env.refusals(), storeRefusals: env.in(folder) };
      if (r.kind === "started") {
        const zip = await exportZip(r.storage);
        const got = isError(zip) ? zip.detail : await holdsAll(zip);
        await r.storage.shutdown();
        sessions.push({ openedAs: "started", opened: null, ...counted });
        out = {
          ...out,
          openedAs: "started",
          exported: typeof got === "string" ? null : got.count,
          exportedSame: typeof got === "string" ? null : got.same,
          exportError: typeof got === "string" ? got : null,
          sessions: [...sessions],
        };
        break;
      }
      if (r.kind !== "exportOnly") {
        sessions.push({ openedAs: r.kind, opened: null, ...counted });
        out = { ...out, openError: r.message, sessions: [...sessions] };
        break;
      }
      const eo = r.storage;
      const x = await exportEverything(eo);
      const got = isError(x) ? x.detail : await holdsAll(x.zip);
      await eo.shutdown();
      sessions.push({
        openedAs: "exportOnly",
        opened: eo.opened,
        refusals: env.refusals(),
        storeRefusals: env.in(folder),
      });
      const unchanged = sameFolder(before, await folderBytes(root, folder));
      out = {
        ...out,
        openedAs: "exportOnly",
        opened: eo.opened,
        exported: typeof got === "string" ? null : got.count,
        exportedSame: typeof got === "string" ? null : got.same,
        notExported: isError(x) ? null : x.notExported.length,
        notLatest: isError(x) ? null : x.notLatest.length,
        exportError: typeof got === "string" ? got : null,
        unchanged: out.unchanged === false ? false : unchanged,
        sessions: [...sessions],
      };
    }
  } catch (err) {
    out = { ...out, openError: thrownDetail(err), sessions: [...sessions] };
  }
  try {
    await removeFolder(root, folder);
  } catch {
    // the sweep at the end tries again and reports it
  }
  return out;
}

/**
 * The store at its budget (in `folder`) started twice while another holder
 * keeps 32 places, then again once it lets go: at once, then 1, 5 and 20
 * seconds later, until it opens normally, with every file read back.
 */
async function elsewhereRun(
  root: ScratchDirectory,
  o: RunOptions,
  folder: string,
  ownFilesBefore: number,
  snapshot: ReadonlyMap<string, Uint8Array>,
): Promise<BudgetRun["elsewhere"]> {
  const TAKEN = 32;
  let held = TAKEN;
  let release = async () => {};
  if (o.imposed === null) {
    if (o.holder === null) return null;
    o.say(`${o.label}: a second worker holding ${TAKEN} places`);
    try {
      const h = await o.holder(TAKEN);
      held = h.held;
      release = h.release;
    } catch {
      return null;
    }
  }
  const before = await folderBytes(root, folder);
  const starts: Array<NonNullable<BudgetRun["elsewhere"]>["starts"][number]> = [];
  try {
    for (const k of [1, 2]) {
      o.say(`${o.label}: the store at its budget started while ${held} places are held (${k})`);
      const env = countRefusals(o.make(o.imposed === null ? 0 : TAKEN));
      const r = await startStorage(
        { backend: "browser", bundle: [] },
        {
          opfs: env,
          opfsOptions: { folder },
          store: SLOTS_ONLY,
        },
      );
      if (r.kind === "started" || r.kind === "exportOnly") await r.storage.shutdown();
      starts.push({ openedAs: r.kind, refusals: env.refusals(), storeRefusals: env.in(folder) });
    }
  } finally {
    await release();
  }
  const unchanged = sameFolder(before, await folderBytes(root, folder));
  const after: Array<NonNullable<BudgetRun["elsewhere"]>["after"][number]> = [];
  let waited = 0;
  for (const wait of [0, 1000, 4000, 15000]) {
    await delay(wait);
    waited += wait;
    o.say(`${o.label}: the store opened again, ${waited / 1000} s after the holder let go`);
    const again = countRefusals(o.make(0));
    const steps: Array<{ step: string; ms: number }> = [];
    const r = await startStorage(
      { backend: "browser", bundle: [] },
      {
        opfs: again,
        opfsOptions: { folder, onMark: (step, ms) => steps.push({ step, ms }) },
        store: SLOTS_ONLY,
      },
    );
    let own: number | null = null;
    let intact: boolean | null = null;
    if (r.kind === "started") {
      own = (await r.storage.usage()).ownFiles;
      const now = filesOf(r.storage);
      intact =
        now.size === snapshot.size &&
        [...snapshot].every(([path, data]) => {
          const d = now.get(path);
          return d !== undefined && d.length === data.length && d.every((b, i) => b === data[i]);
        });
    }
    if (r.kind === "started" || r.kind === "exportOnly") await r.storage.shutdown();
    after.push({
      afterMs: waited,
      openedAs: r.kind,
      ownFiles: own,
      intact,
      refusals: again.refusals(),
      storeRefusals: again.in(folder),
      steps,
    });
    if (r.kind === "started") break;
  }
  return { held, starts, unchanged, after, ownFilesBefore };
}
