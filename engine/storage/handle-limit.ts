// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The browser's limit on synchronous file handles open at once, and the
// budget of the player's own files that the store keeps below it.
//
// Every backend file of the private file system is held open while the
// store is open, because the browser allows synchronous access only to an
// open file. Some browsers cap how many can be open at once: Safari 27.2
// allows 253 and refuses the 254th `createSyncAccessHandle` with
// `UnknownError: Invalid platform file handle` (opened one by one, with
// `InvalidStateError`); closing some lets as many new ones open. Chromium
// opened 5,000 without a refusal.
//
// What Safari 27.2 was measured to do, which the rest of the store is
// built on:
//
//   - A file whose `createSyncAccessHandle` was refused at the limit stays
//     refused although places are free: of 1 refused, none opened again at
//     0, 10, 50, 200 or 1,000 ms with a fresh file handle; of 16 refused, 1
//     had opened by 1,000 ms; never with the refused handle object. Removing
//     a file just refused is refused too (`NoModificationAllowedError`). So
//     every refused request spoils that file for an unknown while, and the
//     store never asks for a handle it has reason to think it will not get.
//   - Closing k handles lets k new files open at once.
//   - The places are shared by every worker of the site: beside a second
//     worker holding 32, a worker opened 221.
//   - `getFile()` and `arrayBuffer()` work at the limit (no place needed).
//   - The refusal reads `UnknownError: Invalid platform file handle` for a
//     file not yet opened in the session and `InvalidStateError: The object
//     is in an invalid state.` for one that was.
//
// A refusal counts as "for want of places" only with exactly one of those
// two names and messages (`refusedForPlaces`): Firefox and Chromium throw
// other errors, which are failures as they always were, never a limit.
//
// The figure is "the most handles this site could hold when the browser
// refused the next one": the count held (the store's files and any probe
// files) at a refusal with that signature, or more where a later session
// held more. It is kept in a small file of its own beside the store's
// folder, never in it (`limitFileName`), keyed by the browser's exact
// description of itself (`LimitRecord`). It is used for two things only:
// the store never asks for more handles than the figure without first
// asking for a probe file beside the folder, and the budget below. It never
// decides how a start ends without the browser being asked in that start.
// A smaller count met later (another tab held places) never lowers it; a
// start that holds more raises it. The record also names the store's files
// refused lately (a later start asks for those last) and the empty files a
// refused creation left behind (a later start does not open them while they
// read as empty without a handle). A record may hold names and no figure:
// the browser refused with fewer than `MIN_LIMIT` handles held, which shows
// no limit but does show that the site has met one.

// With a figure L, the store's numbers (`budgetFor`):
//
//   headroom   max(4, ceil(L / 16)) handles never held: for the store's own
//              small file (the remembered figure) and anything else of the
//              site the browser counts against the same limit (16 for
//              L = 253)
//   ceiling    L - headroom: the most backend files the store holds open
//              (237)
//   sqlite     min(12, floor(ceiling / 8)) places only SQLite's own files
//              may take: a rollback journal (while a database is in a write
//              transaction, or for good in the persistent journal modes),
//              the write-ahead log of a database in that mode, a
//              super-journal during a commit across attached databases (12).
//              Once they are all taken, SQLite's next file takes a place of
//              the player's budget, and only when that is full too is it
//              refused. At L = 253 twenty databases in write-ahead mode hold
//              twenty logs: twelve in SQLite's places and eight counted with
//              the player's files (the twenty databases themselves are
//              player's files too), so the player's 217 places hold 189 other
//              files and folders beside them.
//   marks      min(8, floor(ceiling / 16)) places above the budget that only
//              the marks of deleted bundle files (and the folders a mark
//              needs) may take, so that a file can still be deleted with the
//              budget reached (8)
//   files      ceiling - sqlite - marks: the files, folders and marks of the
//              player's own layer that are in slots, and SQLite's files
//              beyond its own places (217). The player's small files that
//              the pack holds (pack.ts) take none of them, and the pointer
//              to the pack takes one.
//
// The spare files the store keeps ready are counted against the ceiling,
// not the budget: the pool shrinks as the player's files grow, and new
// files of the player's never take the last spare files SQLite's places
// still need. A log being written, a database open, a file open in a script
// hold no handle beyond their own file's. The read-only bundle is in memory
// and holds none.

import type {
  DirectoryLike,
  FileHandleLike,
  OpfsEnvironment,
  SyncHandleLike,
} from "./opfs-backend.ts";
import { thrownMessage, thrownName } from "./errors.ts";

/**
 * A refusal with fewer handles held than this teaches no figure: learning a
 * tiny one from places another tab held, or from one odd failure, would
 * cripple the store's budget.
 */
export const MIN_LIMIT = 16;

/** The store's figures for a known limit (see the file's head). */
export interface Budget {
  /** Handles the browser allowed open at once. */
  readonly limit: number;
  readonly headroom: number;
  /** The most backend files the store holds open. */
  readonly ceiling: number;
  /** Places only SQLite's journals, write-ahead logs and super-journals may take. */
  readonly sqlite: number;
  /** Places above `files` that only deletion marks (and the folders they need) may take. */
  readonly marks: number;
  /** Files, folders and deletion marks of the player's own layer. */
  readonly files: number;
}

/** The most places kept for SQLite's own files (see the file's head). */
export const SQLITE_PLACES = 12;
/** The most places above the budget for deletion marks. */
export const MARK_PLACES = 8;

export function budgetFor(limit: number): Budget {
  const headroom = Math.max(4, Math.ceil(limit / 16));
  const ceiling = Math.max(0, limit - headroom);
  const sqlite = Math.min(SQLITE_PLACES, Math.floor(ceiling / 8));
  const marks = Math.min(MARK_PLACES, Math.floor(ceiling / 16));
  return { limit, headroom, ceiling, sqlite, marks, files: Math.max(0, ceiling - sqlite - marks) };
}

/**
 * Whether a name is one SQLite gives its own files beside a database: the
 * rollback journal, the write-ahead log, a super-journal.
 */
export function isSqliteOwnName(name: string): boolean {
  return /-(journal|wal)$/i.test(name) || /-mj[0-9a-f]{8}$/i.test(name);
}

/** Safari's two refusals for want of places: exact name and message (see the file's head). */
const SAFARI_REFUSALS: ReadonlyArray<readonly [string, string]> = [
  ["UnknownError", "Invalid platform file handle"],
  ["InvalidStateError", "The object is in an invalid state."],
];

/**
 * Whether a refused `createSyncAccessHandle` has the limit's exact
 * signature (one of Safari's two refusals, name and message), however
 * many handles are held. Nothing else is: a quota refusal, a handle held
 * by another page, or any error Firefox or Chromium give.
 */
export function refusedForPlaces(err: unknown): boolean {
  const name = thrownName(err);
  const message = thrownMessage(err);
  return SAFARI_REFUSALS.some(([n, m]) => n === name && m === message);
}

/** The file beside the store's folder `folder` that keeps the figure. */
export function limitFileName(folder: string): string {
  return `${folder}.handle-limit.json`;
}

/** The most file names kept in each list of a record. */
const MAX_NAMES = 256;

/** What the figure's file holds for one browser. */
export interface LimitRecord {
  /** The figure (see the file's head), or null where none could be learned. */
  readonly figure: number | null;
  /** The store's files refused a handle in recent sessions: asked for last. */
  readonly refused: readonly string[];
  /** Empty files a refused creation left: not opened while they read as empty. */
  readonly empties: readonly string[];
}

/** A record as read for the browser asking. */
export interface ReadRecord extends LimitRecord {
  /** Kept for this very description of the browser (not another's). */
  readonly own: boolean;
}

/** One browser's entry in the figure's file. */
interface KeptRecord extends LimitRecord {
  readonly learnedMs: number;
}

/** The figure's file: one record per description of the browser, the newest few kept. */
export type RecordBook = ReadonlyMap<string, KeptRecord>;

/** How many descriptions of the browser the figure's file keeps (the newest). */
const MAX_BROWSERS = 8;

/** A figure as kept: a whole number of at least `MIN_LIMIT`, or null. */
function figureOf(x: unknown): number | null {
  return typeof x === "number" && Number.isInteger(x) && x >= MIN_LIMIT ? x : null;
}

function namesOf(x: unknown): string[] {
  return Array.isArray(x)
    ? x.filter((v): v is string => typeof v === "string").slice(-MAX_NAMES)
    : [];
}

/** The figure's file with `browser`'s record set to `r`. */
export function encodeRecord(
  book: RecordBook,
  browser: string,
  r: LimitRecord,
  nowMs = Date.now(),
): Uint8Array {
  const all = new Map(book);
  all.delete(browser);
  all.set(browser, {
    figure: r.figure,
    refused: r.refused,
    empties: r.empties,
    learnedMs: nowMs,
  });
  const kept = [...all].sort((x, y) => y[1].learnedMs - x[1].learnedMs).slice(0, MAX_BROWSERS);
  const browsers: Record<string, KeptRecord> = {};
  for (const [name, k] of kept) browsers[name] = k;
  return new TextEncoder().encode(JSON.stringify({ version: 3, browsers }));
}

/** Every record of the figure's file, by description of the browser. Unreadable: empty. */
export function decodeRecords(data: Uint8Array): Map<string, KeptRecord> {
  const out = new Map<string, KeptRecord>();
  try {
    const r = JSON.parse(new TextDecoder().decode(data)) as Record<string, unknown>;
    if (r["version"] === 3 && typeof r["browsers"] === "object" && r["browsers"] !== null) {
      for (const [name, v] of Object.entries(r["browsers"] as Record<string, unknown>)) {
        const e = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
        const figure = figureOf(e["figure"]);
        const refused = namesOf(e["refused"]);
        const empties = namesOf(e["empties"]);
        if (figure === null && refused.length === 0 && empties.length === 0) continue;
        const learnedMs = typeof e["learnedMs"] === "number" ? e["learnedMs"] : 0;
        out.set(name, { figure, refused, empties, learnedMs });
      }
    }
  } catch {
    // remembers nothing
  }
  return out;
}

/** The record for `browser`: its own; where it has none, the newest of another description. */
export function recordFor(book: RecordBook, browser: string): ReadRecord | null {
  const own = book.get(browser);
  if (own !== undefined) {
    return { figure: own.figure, refused: own.refused, empties: own.empties, own: true };
  }
  const other = [...book.values()].sort((x, y) => y.learnedMs - x.learnedMs)[0];
  if (other === undefined) return null;
  return { figure: other.figure, refused: other.refused, empties: [], own: false };
}

const merged = (a: readonly string[], b: readonly string[]) =>
  [...new Set([...a, ...b])].slice(-MAX_NAMES);

/**
 * The record after the browser refused a handle with `held` handles held
 * (files `refusedNow` of the store's, `emptiedNow` made empty by a refused
 * creation). The figure is set where none of this browser's own was known,
 * raised where `held` is more, and never lowered; a count below `MIN_LIMIT`
 * is no figure. Where the record read was another description's (the
 * browser before an update), a count met now replaces its figure, so that a
 * limit an update lowered is learned (a figure too low is raised again by
 * the test a later start makes once the store comes near it; one too high
 * would never come down); a refusal
 * that shows no count keeps that figure, which this browser was using.
 */
export function afterRefusal(
  prev: ReadRecord | null,
  held: number,
  refusedNow: readonly string[],
  emptiedNow: readonly string[] = [],
): LimitRecord {
  const refused = merged(prev?.refused ?? [], refusedNow);
  const empties = merged(prev?.own === true ? prev.empties : [], emptiedNow);
  const count = figureOf(held);
  const kept = prev?.own === true ? prev.figure : null;
  const figure = kept === null ? (count ?? prev?.figure ?? null) : Math.max(kept, count ?? 0);
  return { figure, refused, empties };
}

/**
 * The record after a start held every file of the store and `held` handles
 * at most: the figure raised where `held` is more; the refused names
 * forgotten; `empties` as given. Null where nothing changes.
 */
export function afterHolding(
  prev: ReadRecord | null,
  held: number,
  empties: readonly string[],
): LimitRecord | null {
  if (prev === null) return null;
  const own = prev.own ? prev.figure : null;
  const figure = prev.figure !== null && held > prev.figure ? held : prev.figure;
  const same =
    prev.own &&
    figure === own &&
    prev.refused.length === 0 &&
    empties.length === prev.empties.length &&
    empties.every((e, i) => e === prev.empties[i]);
  return same ? null : { figure, refused: [], empties: [...empties] };
}

// ---- the plain sentences ----
//
// They say what WebMUSH found in this session ("in this browser", "now"),
// never that the browser holds at most a number: the figure counts places
// the browser gave WebMUSH, and other pages of the site may hold some.

const ELSEWHERE = "use a browser without this limit, such as Chrome";

/**
 * What takes one of the budget's places each. The player's other files are
 * kept together in the pack (pack.ts) and take none.
 */
const PLACED = "databases, logs, large files and files changed lately";

/** A new file refused for the budget. */
export function budgetSentence(b: Budget, own: number): string {
  return (
    `WebMUSH can keep about ${b.files} ${PLACED} in this browser, and ` +
    `there are ${own} now, so no more can be made. Delete some you do not need, or ${ELSEWHERE}.`
  );
}

/**
 * A folder's move refused. Its files are kept together in the pack, the
 * move copies each into a place of its own, and one call can take only the
 * `room` places that are ready.
 */
export function folderMoveSentence(files: number, room: number): string {
  return (
    `This folder holds ${files} files that WebMUSH keeps together in this browser, and a ` +
    `script can move only about ${room} of them in one step. Move its files a few at a time, ` +
    "or export the folder, delete it, and import it under the new name."
  );
}

/** A deletion of the client's own file refused because its mark has no place. */
export function markSentence(b: Budget, own: number): string {
  return (
    `WebMUSH cannot record more deletions of its own files now. It can keep about ${b.files} ` +
    `${PLACED} in this browser, and there are ${own}. Delete some you do not need first, or ` +
    `${ELSEWHERE}.`
  );
}

/** SQLite's own file refused: its places and the player's budget are all taken. */
export function sqliteSentence(b: Budget): string {
  return (
    `A database could not get room for its journal. WebMUSH keeps ${b.sqlite} places for ` +
    "databases' journals and logs in this browser, and all of them are in use, and your own " +
    `files fill the ${b.files} places beside them. Close some databases or delete some files, ` +
    "and try again."
  );
}

/** A new file refused because the browser gave no place for it now. */
export function placesSentence(): string {
  return (
    "The browser gave WebMUSH no room for another file just now, so it was not made. Delete " +
    "some files you do not need and try again, or close other tabs and windows of this site and " +
    "reload this page."
  );
}

/** An import refused for the budget. */
export function importSentence(b: Budget, own: number, adding: number): string {
  const room = Math.max(0, b.files - own);
  const advice =
    room === 0
      ? "There is no room for more. Delete some you do not need"
      : `There is room for ${room} more in total. Import fewer of them`;
  return (
    `WebMUSH can keep about ${b.files} ${PLACED} in this browser. There ` +
    `are ${own} now and this import would add ${adding}, so nothing was imported. ` +
    `${advice}, or ${ELSEWHERE}.`
  );
}

// ---- a limit imposed on a real or fake browser ----

/**
 * How `limitHandles` behaves, beyond the number: one parameter for each
 * fact the storage measurement records where a browser has a limit, so that
 * the model can be set to what a browser was seen to do.
 */
export interface ImposedLimit {
  /**
   * Places someone else holds (another tab, another worker of the page,
   * the browser's own bookkeeping): a number, or read at each open.
   */
  readonly taken?: number | (() => number);
  /** A closed handle frees its place only this many milliseconds later. */
  readonly releaseMs?: number;
  /** A file handle refused once keeps refusing, even with places free. */
  readonly sticky?: boolean;
  /**
   * A file refused a handle for want of places stays refused, with any
   * file handle and although places are free, and its removal is refused
   * meanwhile: for this many milliseconds (kept across sessions on the same
   * browser, as long as the same `env` is wrapped again), or for the rest
   * of this wrapper's session ("session").
   */
  readonly poisonMs?: number | "session";
  /**
   * With `poisonMs` "session": a refused file stays refused for the rest of
   * this wrapper's session and the next this many wrappers of the same
   * `env` (the loads after a reload).
   */
  readonly poisonLoads?: number;
  /**
   * `getFile()` at the limit: "free" (needs no place: the default), "counts"
   * (refused when no place is left) or "refused" (never works).
   */
  readonly getFile?: "free" | "counts" | "refused";
  /** Removing a file with no place left: "works" (the default) or "refused". */
  readonly removeAtLimit?: "works" | "refused";
}

/**
 * Safari 27.2 as measured: a refused file stays refused (and cannot be
 * removed) for the session, `getFile()` needs no place, a closed place is
 * free at once. Places other workers hold are given with `taken`.
 */
export const SAFARI_MEASURED: ImposedLimit = { poisonMs: "session", getFile: "free" };

/** Files refused for want of places, by path, until when: one book per browser wrapped. */
const POISON = new WeakMap<object, Map<string, number>>();
/** Files refused for want of places, by path, until which load: one book per browser wrapped. */
const LOADS = new WeakMap<object, { load: number; until: Map<string, number> }>();

/**
 * The browser's private file system with at most `limit` synchronous handles
 * open at once through it, refused as Safari refuses them: `UnknownError:
 * Invalid platform file handle` for a file just made, `InvalidStateError:
 * The object is in an invalid state.` for one that was there. For the
 * storage measurement, to run the store's handling of a limit in a browser
 * that has none, and for tests. Counts only the handles opened through it,
 * plus `taken`; `refusals()` counts every handle it refused.
 */
export function limitHandles(
  env: OpfsEnvironment,
  limit: number,
  how: ImposedLimit = {},
): OpfsEnvironment & {
  readonly openNow: () => number;
  readonly refusals: () => number;
  readonly refusedPaths: () => readonly string[];
} {
  let open = 0;
  let refusals = 0;
  const refusedPaths: string[] = [];
  const taken = () => (typeof how.taken === "function" ? how.taken() : (how.taken ?? 0));
  const session = new Map<string, number>();
  let book = POISON.get(env);
  if (book === undefined) {
    book = new Map();
    POISON.set(env, book);
  }
  const poisonBook = how.poisonMs === "session" ? session : book;
  let loads = LOADS.get(env);
  if (loads === undefined) {
    loads = { load: 0, until: new Map() };
    LOADS.set(env, loads);
  }
  const load = ++loads.load;
  const later = loads.until;
  const poisoned = (path: string) =>
    (poisonBook.get(path) ?? 0) > Date.now() || (later.get(path) ?? 0) >= load;
  const refusal = (existing: boolean): unknown => {
    const [message, name] = existing
      ? ["The object is in an invalid state.", "InvalidStateError"]
      : ["Invalid platform file handle", "UnknownError"];
    return typeof DOMException === "function"
      ? new DOMException(message, name)
      : Object.assign(new Error(message), { name });
  };
  const notNow = (): unknown =>
    typeof DOMException === "function"
      ? new DOMException("The object can not be modified.", "NoModificationAllowedError")
      : Object.assign(new Error("The object can not be modified."), {
          name: "NoModificationAllowedError",
        });
  const release = () => {
    const ms = how.releaseMs ?? 0;
    if (ms <= 0) open--;
    else setTimeout(() => open--, ms);
  };
  const wrapSync = (h: SyncHandleLike): SyncHandleLike => {
    let closed = false;
    return {
      read: (b, o) => h.read(b, o),
      write: (b, o) => h.write(b, o),
      truncate: (n) => h.truncate(n),
      getSize: () => h.getSize(),
      flush: () => h.flush(),
      close: () => {
        if (!closed) release();
        closed = true;
        h.close();
      },
    };
  };
  const wrapFile = (f: FileHandleLike, existing: boolean, path: string): FileHandleLike => {
    let refused = false;
    const getFile = f.getFile?.bind(f);
    const mode = how.getFile ?? "free";
    return {
      ...(getFile === undefined
        ? {}
        : {
            getFile: () => {
              if (mode === "refused" || (mode === "counts" && open + taken() >= limit)) {
                return Promise.reject(refusal(true));
              }
              return getFile();
            },
          }),
      createSyncAccessHandle: async () => {
        const full = open + taken() >= limit;
        if (full || (refused && how.sticky === true) || poisoned(path)) {
          refused = true;
          refusals++;
          refusedPaths.push(path);
          if (how.poisonMs !== undefined) {
            const ms = how.poisonMs === "session" ? Infinity : how.poisonMs;
            if (!poisoned(path)) poisonBook.set(path, Date.now() + ms);
            if (how.poisonLoads !== undefined) {
              later.set(path, Math.max(later.get(path) ?? 0, load + how.poisonLoads));
            }
          }
          throw refusal(existing);
        }
        open++;
        try {
          return wrapSync(await f.createSyncAccessHandle());
        } catch (err) {
          open--;
          throw err;
        }
      },
    };
  };
  const wrapDir = (d: DirectoryLike, path: string): DirectoryLike => {
    const removable = d as DirectoryLike & {
      removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
    };
    const join = (name: string) => (path === "" ? name : `${path}/${name}`);
    return {
      getFileHandle: async (name, o) => {
        let existing = true;
        if (o.create) {
          try {
            await d.getFileHandle(name, { create: false });
          } catch {
            existing = false;
          }
        }
        return wrapFile(await d.getFileHandle(name, o), existing, join(name));
      },
      getDirectoryHandle: async (name, o) =>
        wrapDir(await d.getDirectoryHandle(name, o), join(name)),
      removeEntry: (name: string, options?: { recursive?: boolean }) => {
        if (poisoned(join(name))) return Promise.reject(notNow());
        if (how.removeAtLimit === "refused" && open + taken() >= limit) {
          return Promise.reject(refusal(false));
        }
        return options === undefined ? d.removeEntry(name) : removable.removeEntry(name, options);
      },
      keys: () => d.keys(),
    } as DirectoryLike;
  };
  return {
    ...env,
    root: async () => wrapDir(await env.root(), ""),
    openNow: () => open,
    refusals: () => refusals,
    refusedPaths: () => [...refusedPaths],
  };
}
