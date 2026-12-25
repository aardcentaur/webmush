// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The store: one copy of every file, two layers, Windows rules,
// built once on any backend.
//
// Each file is a numbered backend file (a "slot") with a header that names
// it and its parent (header.ts); the tree is rebuilt from the headers at
// start.
//
// - Two layers. The bundle is a read-only tree in memory; the
//   player layer is the tree of slots. A script sees them merged: a player
//   entry hides the bundle's entry of the same name; a player "whiteout"
//   entry hides a deleted bundle entry; a player folder merges with the
//   bundle's folder of the same name unless it is "opaque" (made where the
//   bundle's folder had been deleted). Writing to a bundle file copies it
//   into the player layer first ("copy-up"). A file the player never changed
//   is always the bundle's, so a new bundle updates it.
// - Corner cases where the C library on Windows does something unexpected
//   (text-mode seek after a line read, a trailing backslash, device names,
//   NTFS streams, long names, `*.`) are handled here and in winpath.ts; each
//   has a test in faults.test.ts.
//
// Crash safety. A kill can stop the worker only between two backend calls.
// Every change of the tree takes effect with a header write, ordered so
// that every state on disk between two calls is either before or after the
// change, per path:
//
//   create            data (if any) into a free slot, then its header
//   remove            header to free (or to whiteout), then truncate the data
//   rename/move       one header write; a whiteout left behind is written
//                     first (a real entry wins over a whiteout of the same
//                     name at start-up), a whiteout replaced is freed after
//   rename a file     a copy at the new path first, then a whiteout at the
//   of the bundle     old one: a kill between leaves the file at both paths,
//                     never at neither (the other order would), and whole
//                     wherever it is
//   remove a folder   over a folder of the bundle: header to whiteout first,
//   with whiteouts    then the whiteouts in it freed (entries left under a
//                     whiteout are discarded at start-up); otherwise the
//                     whiteouts in it are freed first, then its header
//   save a whole      data into a free slot, then that slot's header as the
//   file              same entry with a later modified time, then the old
//                     slot freed; a start that finds both keeps the later
//
// A whole-file save (`writeFile` without append) therefore leaves the old
// file or the new one, never an empty or partial file; a file not yet the
// player's (new, deleted, or the bundle's) is made in one creation, so a
// kill leaves what was there or the whole new file. The save is written in
// place instead, as `open` with "w" writes it (emptied, then written: a kill
// between can leave it empty or partial), where a handle is open on the
// file or SQLite holds a lock on it, where no spare slot is ready, and where
// the quota has no room for the copy beside the old bytes. A script's own
// `open` with "w", appends and streams are written in place, as Windows
// writes them.
//
// Start-up repairs only what it can prove: a slot whose header
// was never completed, data left in a freed slot, entries under a whiteout,
// a whiteout beside a real entry of the same name, and the older of two
// copies of one file a save cut short left. Anything else that
// cannot be placed (its parent's header unreadable) is moved to the root as
// `orphan-<uid>-<name>` and reported, never dropped.
//
// The browser's limit on files open at once (handle-limit.ts). Every
// backend file is held open while the store is open. Where the backend knows
// a figure, the store keeps every backend file it holds under its ceiling,
// keeps the player's entries within the budget below it, SQLite's own files
// in places of their own (and in the player's budget once those are taken)
// and deletion marks a little past the budget, and refuses a new entry past
// its share with "Too many open files" and a plain sentence, before anything
// is written; an import or a bulk copy is refused whole. A store whose files
// the browser will not all let be held open at start is never opened here:
// the backend throws `HandleShortage` and the store is opened for export
// only (export-only.ts).
//
// The pack (pack.ts). Where the backend knows such a limit, the player's
// own small files are kept together in one backend file that is never held
// open, and their slots are freed. The pack is read into memory at start
// and its entries join the bundle's tree as the lower layer, marked as the
// player's own. Reading one takes no slot, writing one copies it up into a
// slot and deleting one leaves a whiteout, as for a file of the bundle. A
// file goes into the pack only if it is the player's own (no file of the
// bundle at its path, no opaque folder above it), smaller than
// `PACK_FILE_CEILING`, closed, not a SQLite database or one of SQLite's own
// files, without a second stream, and not the record of default files. A
// repack writes a new pack that takes in slots and frees them:
//
//   repack            the new pack file whole, flushed, read back and
//                     compared, then the pointer's header, which puts it in
//                     use, then the slots it took in freed, then the old
//                     pack file removed. A kill before the pointer leaves a
//                     pack file nobody names, which the start removes. A
//                     kill after it leaves slots beside pack entries of the
//                     same content, which hide them, and the start frees
//                     the slots the pack's retire list names
//
// Scripts can run while the new pack is written and read back. From the
// check that no slot it took in has changed until the last slot is freed
// nothing else runs.
//
// The store never deletes or truncates a backend file, and never writes a
// header that moves an entry, on evidence it did not read whole through a
// handle it holds at that moment. A header of a newer version of the store
// is the store's own, not damage: a store holding one is not opened at all
// (`NewerStore`), and nothing is written.

import type {
  Backend,
  BackendFile,
  BundleEntry,
  ByteString,
  DeletedDefault,
  DirEntry,
  FileId,
  FileOrigin,
  FileStat,
  ImportReport,
  SeekWhence,
  SqliteFiles,
  SqliteLockLevel,
  SqliteOpenFlags,
  Storage,
  StorageError,
  StorageUsage,
  WholeFileOptions,
} from "../api/storage.ts";
import { type BNode, bundleTree, type LockState, ownNode } from "./bundle.ts";
import {
  decodeRecord,
  DEFAULTS_RECORD,
  type DefaultStart,
  encodeRecord,
  hash64,
} from "./defaults.ts";
import {
  EACCES,
  EBADF,
  EEXIST,
  EINVAL,
  EIO,
  EMFILE,
  ENOENT,
  ENOSPC,
  ENOTDIR,
  ENOTEMPTY,
  fail,
  fromThrown,
  isError,
  isQuotaThrown,
  NewerStore,
  PackUnreadable,
  PlacesWithheld,
  ReadOnlySession,
  refuse,
  RemovalRefused,
  SlotTaken,
  thrownDetail,
  thrownName,
} from "./errors.ts";
import {
  type Budget,
  budgetFor,
  budgetSentence,
  folderMoveSentence,
  importSentence,
  isSqliteOwnName,
  markSentence,
  placesSentence,
  refusedForPlaces,
  sqliteSentence,
} from "./handle-limit.ts";
import {
  COPY,
  encodeHeader,
  HEADER,
  NAME_MAX,
  newerVersion,
  newestHeader,
  type SlotType,
  T_DIR,
  T_FILE,
  T_FREE,
  T_POINTER,
  T_WHITEOUT,
} from "./header.ts";
import { MemFile } from "./memory-backend.ts";
import {
  decodePack,
  decodePointer,
  encodePack,
  encodePointer,
  isSqliteDatabase,
  PACK_CAP,
  PACK_FILE_CEILING,
  type PackEntry,
  type PackSource,
  type Pointer,
  type Retired,
  sha256Hex,
} from "./pack.ts";
import { decodeText, encodeText, rawLengthOfLast } from "./textmode.ts";
import {
  compileWildcard,
  fold,
  hasWildcards,
  INSTALL_FOLDER,
  INSTALL_SEGMENTS,
  joinPath,
  type ParsedPath,
  parsePath,
} from "./winpath.ts";

export interface StoreOptions {
  /** Spare slots the store keeps ready; at least 32 file creations need about 40. */
  readonly poolTarget?: number;
  /** Spare slots above this are deleted at start; default `poolTarget`. */
  readonly maxSpare?: number;
  /** The clock (tests). */
  readonly now?: () => number;
  /**
   * Called when a write, a resize or preparing room fails because the
   * browser's quota is reached ("No space left on device"): on the first
   * such failure, and again after a later write has succeeded. Never called
   * for the spare-file pool running dry between runs, which is not a full
   * store.
   */
  readonly onNoSpace?: () => void;
  /**
   * Called after each write or resize that reached the backend, so that
   * whoever watches the store's size knows something changed. Must be cheap:
   * it runs on every write.
   */
  readonly onWrite?: () => void;
  /**
   * Called with a line for the engine's log when the store meets the
   * browser's limit on files open at once, and when it refuses a new entry
   * for the budget (once, and again after a later entry was made).
   */
  readonly onLimit?: (line: string) => void;
  /** Told each step of the start and how long it took (ms): for the storage measurement. */
  readonly onMark?: (step: string, ms: number) => void;
  /**
   * Opened on a copy of a store's headers, only to read its tree (a store
   * open only to be copied out): the record of default files is neither
   * read nor written, and no default file is copied in at start.
   */
  readonly readOnly?: boolean;
  /**
   * False makes no pack (pack.ts). Every file of the player's then keeps a
   * slot of its own, also where the backend knows a limit on files open at
   * once. A pack the store already has is still read. Tests of the budget
   * use it.
   */
  readonly packs?: boolean;
}

/** The record's path from the drive's root. */
const RECORD_SEGS: readonly ByteString[] = [...INSTALL_SEGMENTS, ...DEFAULTS_RECORD.split("\\")];

/** A byte string's bytes. */
function latin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Bytes as a byte string. */
function byteString(u8: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u8.length; i += 8192) {
    s += String.fromCharCode(...u8.subarray(i, i + 8192));
  }
  return s;
}

/**
 * How a file of the bundle stands in the merged view: served from the
 * bundle; something of the player's at its path; nothing at its path
 * (deleted, or gone with a folder); or a file of the player's where one of
 * the folders above it should be.
 */
type DefaultState = "bundle" | "player" | "gone" | "blocked";

interface Slot {
  readonly n: number;
  readonly file: BackendFile;
  seq: number;
}

/** A file, folder or whiteout of the player layer (the root has no slot). */
interface PNode {
  uid: number;
  type: 1 | 2 | 3;
  name: ByteString;
  parent: PNode | null;
  /** A folder's entries, or a file's streams. */
  readonly children: Map<ByteString, PNode>;
  slot: Slot | null;
  size: number;
  ctime: number;
  mtime: number;
  opaque: boolean;
  opens: number;
  lock: LockState | null;
  gone: boolean;
  /** One of SQLite's own files (a journal, a write-ahead log): it takes SQLite's places. */
  sql: boolean;
}

type Target =
  | { readonly kind: "player"; readonly node: PNode }
  | { readonly kind: "bundle"; readonly node: BNode }
  | { readonly kind: "memory"; readonly mem: MemFile; lock: LockState | null; readonly id: number }
  | { readonly kind: "null" };

interface Open {
  readonly id: FileId;
  target: Target;
  readonly canRead: boolean;
  readonly canWrite: boolean;
  readonly append: boolean;
  readonly text: boolean;
  readonly deleteOnClose: boolean;
  pos: number;
  /** A text-mode read stopped at Ctrl-Z. */
  eof: boolean;
  /** Where the current run of reads began (for `unread`). */
  readStart: number;
  dirty: boolean;
  lock: SqliteLockLevel;
}

/** A folder of the merged view: its player node and its bundle node, either may be absent. */
interface Level {
  readonly p: PNode | null;
  readonly b: BNode | null;
  readonly name: ByteString;
}

/** The result of looking a path up in the merged view. */
interface Found {
  /** The folders from the root down to the parent. */
  readonly levels: Level[];
  /** The last name: as stored when it exists, else as written. */
  readonly name: ByteString;
  /** The player's entry (not a whiteout). */
  readonly p: PNode | null;
  /** A whiteout hiding the bundle's entry. */
  readonly w: PNode | null;
  /** The bundle's entry at this name (visible only when p and w are null). */
  readonly b: BNode | null;
  readonly kind: "file" | "folder" | null;
  /** The path named the root. */
  readonly root: boolean;
}

interface Mode {
  readonly read: boolean;
  readonly write: boolean;
  readonly create: boolean;
  readonly truncate: boolean;
  readonly append: boolean;
  readonly text: boolean;
  readonly exclusive: boolean;
  readonly deleteOnClose: boolean;
}

/** A slot a planned pack makes unnecessary, as it stood when the plan was made. */
interface Fold {
  readonly node: PNode;
  readonly slot: Slot;
  readonly seq: number;
  readonly type: 1 | 2 | 3;
}

/** What a new pack would hold, and the slots it would make unnecessary, children before parents. */
interface PackPlan {
  readonly entries: Array<PackEntry | PackSource>;
  readonly retire: Fold[];
  /** File data the entries hold. */
  readonly bytes: number;
}

/** An entry an import puts into the pack. */
interface Extra {
  readonly entry: BundleEntry;
  readonly item: PackEntry;
}

/**
 * Where an import's entry goes. That is into a slot, as every entry does
 * where no pack is kept, into the pack, or nowhere, because the folder is
 * there already or the file is and may not be replaced.
 */
type Route =
  | { readonly kind: "slot" }
  | { readonly kind: "pack"; readonly item: PackEntry }
  | { readonly kind: "there" }
  | { readonly kind: "skip" };

/** An import's entries by where they go. */
interface Split {
  readonly rest: BundleEntry[];
  readonly extras: Extra[];
  readonly skipped: ByteString[];
  /** Folders that exist already. */
  readonly there: number;
}

/** How a repack ended. "retry" means it was given up because a slot it took in changed meanwhile. */
type Repacked = "done" | "nothing" | "retry" | StorageError;

const NO_BYTES = new Uint8Array(0);

/** Whether two byte arrays hold the same bytes. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The C library's `fopen` modes, as the Microsoft C runtime accepts them. */
export function parseMode(mode: string): Mode | StorageError {
  const bad = () => fail(EINVAL, `bad mode ${JSON.stringify(mode)}`);
  const first = mode[0];
  if (first !== "r" && first !== "w" && first !== "a") return bad();
  let plus = false;
  let binary = false;
  let text = false;
  let exclusive = false;
  let deleteOnClose = false;
  for (const c of mode.slice(1)) {
    if (c === "+") {
      if (plus) return bad();
      plus = true;
    } else if (c === "b" || c === "t") {
      if (binary || text) return bad();
      if (c === "b") binary = true;
      else text = true;
    } else if (c === "x") {
      if (first !== "w") return bad();
      exclusive = true;
    } else if (c === "D") {
      deleteOnClose = true;
    } else if (!"cnNSRT".includes(c)) {
      return bad();
    }
  }
  return {
    read: first === "r" || plus,
    write: first !== "r" || plus,
    create: first !== "r",
    truncate: first === "w",
    append: first === "a",
    text: !binary,
    exclusive,
    deleteOnClose,
  };
}

const ROOT_UID = 0;

/** The time now in ms, as finely as the platform gives it. */
function clock(): number {
  return typeof performance === "object" ? performance.now() : Date.now();
}

/** Two slots of one uid that both hold a file of one name in one folder. */
function sameFile(
  a: { node: PNode; parentUid: number },
  b: { node: PNode; parentUid: number },
): boolean {
  return (
    a.node.type === T_FILE &&
    b.node.type === T_FILE &&
    a.parentUid === b.parentUid &&
    a.node.name === b.node.name
  );
}

/** Whether SQLite holds any lock on a file. */
function lockHeld(l: LockState | null): boolean {
  return l !== null && (l.shared.size > 0 || l.reserved > 0 || l.pending > 0 || l.exclusive > 0);
}

/**
 * Whether a failure making spare files at open leaves the store usable: all
 * but a store a newer WebMUSH wrote, one open elsewhere, a session that may
 * only read, and files that could not all be held.
 */
function topUpMayFail(err: unknown): boolean {
  if (err instanceof NewerStore || err instanceof ReadOnlySession) return false;
  const name = thrownName(err);
  return name !== "StoreInUseError" && name !== "HandleShortage";
}

/** `save` declined: the file is written in place, as `open` with "w" writes it. */
const IN_PLACE = Symbol("in place");

/** A new file refused for want of places: by the browser, or not asked for by the backend. */
function placesRefusal(err: unknown): boolean {
  return refusedForPlaces(err) || err instanceof PlacesWithheld;
}

export class Store implements Storage {
  readonly installFolder: ByteString = INSTALL_FOLDER;
  readonly sqlite: SqliteFiles;
  /** What start-up repaired, in English. */
  readonly repairs: string[] = [];

  private readonly backend: Backend;
  private readonly poolTarget: number;
  private readonly maxSpare: number;
  private readonly now: () => number;
  /** The current folder, where relative paths start: the install folder
   * until `changeDir` moves it. */
  private cwd: readonly ByteString[] = INSTALL_SEGMENTS;
  private readonly slots = new Map<number, Slot>();
  private readonly free: Slot[] = [];
  private readonly uids = new Set<number>([ROOT_UID]);
  private readonly opens = new Map<FileId, Open>();
  private readonly proot: PNode;
  private broot: BNode;
  private bundleFiles = 0;
  private bundleBytes = 0;
  private nextSlot = 0;
  private nextFd = 3;
  private nextMemId = 1;
  private topUp: Promise<void> | null = null;
  private closed = false;
  private scratch = new Uint8Array(4096);
  /** The last error the background top-up met (for the page and tests). */
  lastTopUpError: StorageError | null = null;
  private readonly onNoSpace: (() => void) | null;
  private readonly onWrite: (() => void) | null;
  /** The next quota failure is reported (cleared by one, set again by a write that succeeds). */
  private noSpaceArmed = true;
  private readonly onLimit: ((line: string) => void) | null;
  private readonly onMark: ((step: string, ms: number) => void) | null;
  /** The next budget refusal is logged (cleared by one, set again by an entry made). */
  private limitArmed = true;
  /**
   * Held backend files the store does not use: a spare the browser would
   * not let go of as it was asked to. Counted as held, never handed out.
   */
  private readonly untouched = new Set<Slot>();
  /** SQLite's own files of the tree. */
  private readonly sqlNodes = new Set<PNode>();
  /** What new entries are being made: the player's, deletion marks, SQLite's own files. */
  private mode: "entry" | "mark" | "sqlite" = "entry";
  /** The last new spare file was refused for want of places (and none made since). */
  private placesShort = false;
  /** Opened only to read a copy of the headers: no record, no copies at start. */
  private readonly readOnly: boolean;
  /** New packs are made where the backend knows a limit (`StoreOptions.packs`). */
  private readonly packsWanted: boolean;
  /**
   * The record of default files the player's layer hides (defaults.ts), by
   * folded full path: what each default was when it was first hidden. The
   * copy in memory is the truth for the session; the file follows it.
   */
  private readonly defaults = new Map<ByteString, DefaultStart>();
  /** The record in memory differs from the file (or the file could not be written). */
  private recordDirty = false;
  /** The record is being written (its own folder and file are not noted in it). */
  private savingRecord = false;
  /** Above 0 while an import runs: the record is written after it. */
  private holdRecord = 0;
  /** The pointer's slot (pack.ts), or null while the store has no pack. */
  private pointer: Slot | null = null;
  /** The pack in use, as the pointer names it. */
  private pack: Pointer | null = null;
  /** The highest generation of any pack in use, on disk or tried. */
  private lastGeneration = 0;
  /** Repacks run one after another. */
  private packQueue: Promise<unknown> = Promise.resolve();
  /** A repack waits for the script that is running to end. */
  private repackDue = false;
  /** How many entries the player's layer held when a repack last found nothing to take in. */
  private futileAt = -1;
  /** No more packs are written in this session, because what the pointer holds on disk is not known. */
  private packsOff = false;
  /** Above 0 while entries are made that the budget does not refuse. */
  private exempt = 0;
  /** Why the pack could not be read, in a store opened only to read its tree, or null. */
  packProblem: string | null = null;

  /** Opens a store on `backend` with `bundle` as its read-only layer. */
  static async open(
    backend: Backend,
    bundle: readonly BundleEntry[],
    options: StoreOptions = {},
  ): Promise<Store> {
    const s = new Store(backend, bundle, options);
    await s.load();
    return s;
  }

  private constructor(backend: Backend, bundle: readonly BundleEntry[], options: StoreOptions) {
    this.backend = backend;
    this.poolTarget = options.poolTarget ?? 64;
    this.maxSpare = Math.max(options.maxSpare ?? this.poolTarget, this.poolTarget);
    this.now = options.now ?? Date.now;
    this.onNoSpace = options.onNoSpace ?? null;
    this.onWrite = options.onWrite ?? null;
    this.onLimit = options.onLimit ?? null;
    this.onMark = options.onMark ?? null;
    this.readOnly = options.readOnly === true;
    this.packsWanted = options.packs !== false;
    this.proot = this.makeNode(ROOT_UID, T_DIR, "", null, null);
    const t = bundleTree(bundle, this.now());
    this.broot = t.root;
    this.bundleFiles = t.files;
    this.bundleBytes = t.bytes;
    for (const p of t.problems) this.repairs.push(p);
    this.sqlite = this.makeSqlite();
  }

  /** A backend method threw: the store's error for it, telling `onNoSpace` of a full store. */
  private thrown(err: unknown, what: string): StorageError {
    const e = fromThrown(
      err,
      what,
      `the store holds ${this.slots.size} backend files, ${this.free.length} of them spare`,
    );
    if (e.errno === ENOSPC && this.noSpaceArmed) {
      this.noSpaceArmed = false;
      this.onNoSpace?.();
    }
    return e;
  }

  /** A write or resize reached the backend. */
  private wrote(): void {
    this.noSpaceArmed = true;
    this.onWrite?.();
  }

  private makeNode(
    uid: number,
    type: 1 | 2 | 3,
    name: ByteString,
    parent: PNode | null,
    slot: Slot | null,
  ): PNode {
    return {
      uid,
      type,
      name,
      parent,
      children: new Map(),
      slot,
      size: 0,
      ctime: 0,
      mtime: 0,
      opaque: false,
      opens: 0,
      lock: null,
      gone: false,
      sql: false,
    };
  }

  // ---- start-up ----

  private async load(): Promise<void> {
    let last = clock();
    const mark = (step: string) => {
      const t = clock();
      this.onMark?.(step, Math.round((t - last) * 10) / 10);
      last = t;
    };
    const files = await this.backend.openAll();
    mark("backend");
    // Every header is read before anything is written: a store holding a
    // file of a newer version is not opened at all, and nothing is changed.
    const found: Array<{ slot: Slot; raw: Uint8Array; size: number }> = [];
    for (const [n, file] of files) {
      const size = file.size();
      const raw = new Uint8Array(HEADER);
      if (size > 0) file.read(raw.subarray(0, Math.min(size, HEADER)), 0);
      const v = newerVersion(raw);
      if (v !== null) throw new NewerStore(`backend file ${n}`, v);
      found.push({ slot: { n, file, seq: 0 }, raw, size });
    }
    mark("headers");
    await this.backend.started?.();
    mark("started");
    const live: Array<{ slot: Slot; node: PNode; parentUid: number }> = [];
    const pointers: Array<{ slot: Slot; named: Pointer | null }> = [];
    for (const { slot, raw, size } of found) {
      const n = slot.n;
      const file = slot.file;
      this.slots.set(n, slot);
      this.nextSlot = Math.max(this.nextSlot, n + 1);
      const h = size > 0 ? newestHeader(raw) : null;
      if (h === null || h.type === T_FREE) {
        if (h === null && size > 0) {
          file.truncate(0);
          this.repairs.push(`slot ${n}: its first header was never completed; discarded`);
        } else if (h !== null && size > HEADER) {
          file.truncate(HEADER);
          this.repairs.push(`slot ${n}: data left in a free slot; discarded`);
        }
        if (h !== null) slot.seq = h.seq;
        this.free.push(slot);
        continue;
      }
      slot.seq = h.seq;
      if (h.type === T_POINTER) {
        // It names the pack and is no entry of the tree.
        pointers.push({ slot, named: decodePointer(h.name) });
        continue;
      }
      const node = this.makeNode(h.uid, h.type, h.name, null, slot);
      node.ctime = h.ctime;
      node.mtime = h.mtime;
      node.opaque = h.opaque;
      node.size = h.type === T_FILE ? Math.max(0, size - HEADER) : 0;
      if (h.type !== T_FILE && size > HEADER) file.truncate(HEADER);
      live.push({ slot, node, parentUid: h.parent });
    }
    const byUid = new Map<number, { node: PNode; parentUid: number }>();
    const firstOf = new Map<number, { slot: Slot; node: PNode; parentUid: number }>();
    for (const e of [...live]) {
      const uid = e.node.uid;
      const prev = firstOf.get(uid);
      if (uid !== ROOT_UID && prev !== undefined && sameFile(prev, e)) {
        // A whole-file save writes the new bytes into a spare slot as the
        // same entry with a later modified time, then frees the old slot: a
        // kill between the two leaves both, and the later one is the new
        // file. Equal times (written by hand, not by a save) keep the lower
        // slot, as for any other duplicate.
        const keep = e.node.mtime > prev.node.mtime ? e : prev;
        const gone = keep === e ? prev : e;
        this.repairs.push(
          `slot ${gone.slot.n}: an older copy of ${JSON.stringify(
            gone.node.name,
          )} left by a save that was cut short; discarded`,
        );
        live.splice(live.indexOf(gone), 1);
        this.freeSlot(gone.slot);
        firstOf.set(uid, keep);
        byUid.set(uid, { node: keep.node, parentUid: keep.parentUid });
        continue;
      }
      if (byUid.has(uid) || uid === ROOT_UID) {
        this.repairs.push(`slot ${e.slot.n}: duplicate uid ${uid}; discarded`);
        live.splice(live.indexOf(e), 1);
        this.freeSlot(e.slot);
        continue;
      }
      firstOf.set(uid, e);
      byUid.set(uid, { node: e.node, parentUid: e.parentUid });
      this.uids.add(uid);
    }
    /** Moves an entry whose parent is missing to the root, under a name that says so. */
    /**
     * The names, folded, of every entry whose header puts it in the folder
     * `uid` now (placed in the tree yet or not), renamed entries under
     * their new names.
     */
    const namesIn = (uid: number): Set<ByteString> => {
      const out = new Set<ByteString>();
      for (const x of live) {
        if (x.parentUid === uid && byUid.has(x.node.uid)) out.add(fold(x.node.name));
      }
      return out;
    };
    /**
     * `first` cut to the longest name, or with `~2`, `~3` ... where another
     * entry of the folder holds it, placed or not: a rename never takes a
     * name an entry of a higher slot has. The choice depends only on the
     * headers in slot order, so a start cut short after the header write
     * chooses the same name again (the renamed entry then holds it).
     */
    const unique = (first: ByteString, taken: Set<ByteString>): ByteString => {
      let name = first.slice(0, NAME_MAX);
      for (let k = 2; taken.has(fold(name)); k++) {
        const tail = `~${k}`;
        name = first.slice(0, NAME_MAX - tail.length) + tail;
      }
      return name;
    };
    const toRoot = (e: { slot: Slot; node: PNode; parentUid: number }) => {
      const name = unique(`orphan-${e.node.uid}-${e.node.name}`, namesIn(ROOT_UID));
      this.repairs.push(
        `slot ${e.slot.n}: ${JSON.stringify(e.node.name)} has no parent; moved to C:\\${name}`,
      );
      e.node.name = name;
      e.parentUid = ROOT_UID;
      byUid.get(e.node.uid)!.parentUid = ROOT_UID;
      this.writeNodeHeader(e.node, ROOT_UID);
    };
    const leftovers: PNode[] = [];
    // Entries whose own parent is missing first, so that what is under them
    // stays under them.
    for (const e of live) {
      if (e.parentUid === ROOT_UID || byUid.has(e.parentUid)) continue;
      if (e.node.type === T_WHITEOUT) leftovers.push(e.node);
      else toRoot(e);
    }
    // Classify each entry by walking up to the root.
    const verdict = (start: { node: PNode; parentUid: number }): "ok" | "leftover" | "orphan" => {
      let cur = start;
      for (let steps = 0; steps <= byUid.size; steps++) {
        if (cur.parentUid === ROOT_UID) return "ok";
        const up = byUid.get(cur.parentUid);
        if (up === undefined) return "orphan";
        if (up.node.type === T_WHITEOUT) return "leftover";
        if (up.node.type === T_FILE) {
          // only a file directly under a file (a stream) is valid
          if (cur !== start || start.node.type !== T_FILE) return "orphan";
        }
        cur = up;
      }
      return "orphan"; // a cycle
    };
    for (const e of live) {
      if (leftovers.includes(e.node)) continue;
      const v = verdict(e);
      if (v === "leftover" || (v === "orphan" && e.node.type === T_WHITEOUT)) {
        leftovers.push(e.node);
      } else if (v === "orphan") {
        toRoot(e);
      }
    }
    for (const node of leftovers) {
      this.repairs.push(
        `slot ${node.slot!.n}: ${JSON.stringify(
          node.name,
        )} was left under a deleted entry; discarded`,
      );
      byUid.delete(node.uid);
      this.uids.delete(node.uid);
      this.freeSlot(node.slot!);
    }
    for (const e of live) {
      if (!byUid.has(e.node.uid)) continue;
      const parent = e.parentUid === ROOT_UID ? this.proot : byUid.get(e.parentUid)!.node;
      e.node.parent = parent;
      const key = fold(e.node.name);
      const other = parent.children.get(key);
      if (other === undefined) {
        parent.children.set(key, e.node);
        continue;
      }
      if (other.type === T_WHITEOUT || e.node.type === T_WHITEOUT) {
        const gone = other.type === T_WHITEOUT ? other : e.node;
        const keep = gone === other ? e.node : other;
        this.repairs.push(
          `slot ${gone.slot!.n}: whiteout beside ${JSON.stringify(keep.name)}; discarded`,
        );
        this.uids.delete(gone.uid);
        this.freeSlot(gone.slot!);
        parent.children.set(key, keep);
        continue;
      }
      // Two entries of one name: the one met second (the higher slot
      // number) is renamed beside the first, to a name no other entry of the
      // folder holds (an entry already named so would be hidden for the
      // session, or renamed in turn).
      const name = unique(`${e.node.name}~${e.node.uid}`, namesIn(e.parentUid));
      this.repairs.push(
        `slot ${e.slot.n}: a second ${JSON.stringify(e.node.name)} in one folder; renamed ${name}`,
      );
      e.node.name = name;
      this.writeNodeHeader(e.node, parent.uid);
      parent.children.set(fold(name), e.node);
    }
    // SQLite's own files beside their database take the places kept for them.
    for (const e of live) {
      const node = e.node;
      if (node.type !== T_FILE || node.parent === null || !isSqliteOwnName(node.name)) continue;
      const base = node.name.replace(/-(journal|wal|mj[0-9a-f]{8})$/i, "");
      if (node.parent.children.get(fold(base))?.type === T_FILE) {
        node.sql = true;
        this.sqlNodes.add(node);
      }
    }
    mark("tree");
    const conflicts = await this.loadPack(pointers);
    mark("pack");
    // Spare files above the pool go first; then the pool is filled.
    await this.trimSpares(Math.min(this.maxSpare, this.spareTarget()));
    mark("trim");
    try {
      await this.fill();
    } catch (err) {
      // No new spare file (a full quota, or a browser that will not make
      // one now) is no reason not to open: the player's files are all read.
      // The store opens with the spare files it has, and a new file past
      // them is refused then with this reason. What says the store must not
      // be used at all still ends the start.
      if (!topUpMayFail(err)) throw err;
      this.lastTopUpError = this.thrown(err, "preparing room for new files");
    }
    mark("fill");
    if (!this.readOnly) {
      this.loadRecord();
      await this.settleConflicts(conflicts);
      this.sweep();
      await this.repackAtStart(conflicts.length > 0);
      mark("repack");
      await this.seedKeeps();
      this.flushRecord();
      mark("defaults");
    }
  }

  // ---- the browser's limit on files open at once ----

  /** The budget below the backend's limit, or null when it knows none. */
  private limits(): Budget | null {
    const limit = this.backend.handleLimit?.() ?? null;
    return limit === null ? null : budgetFor(limit);
  }

  /** Entries of the player's layer: every slot held that is not spare (nor kept unused). */
  private entries(): number {
    return this.slots.size - this.free.length - this.untouched.size;
  }

  /**
   * Entries the budget counts: all but those of SQLite's own files that its
   * places hold; SQLite's files beyond its places count with the player's.
   */
  private ownEntries(): number {
    const b = this.limits();
    const inPlaces = b === null ? this.sqlNodes.size : Math.min(this.sqlNodes.size, b.sqlite);
    return this.entries() - inPlaces;
  }

  /** Backend files held open. */
  private held(): number {
    return this.slots.size;
  }

  /** SQLite's places not taken. */
  private sqliteFree(b: Budget): number {
    return Math.max(0, b.sqlite - this.sqlNodes.size);
  }

  /**
   * How many spare slots to keep: the pool, and beside it the places SQLite
   * has not taken yet, within what the limit's ceiling leaves.
   */
  private spareTarget(): number {
    const b = this.limits();
    if (b === null) return this.poolTarget;
    const sql = this.sqliteFree(b);
    return Math.max(
      0,
      Math.min(this.poolTarget + sql, Math.max(sql + b.marks, b.ceiling - this.entries())),
    );
  }

  private log(line: string): void {
    this.onLimit?.(line);
  }

  /** Whether a failed backend call taught the backend a limit (or another figure). */
  private limitChanged(before: number | null): boolean {
    const after = this.backend.handleLimit?.() ?? null;
    return after !== null && after !== before;
  }

  /**
   * Deletes spare slots, highest numbers first, down to `keep`, and further
   * while more backend files are held than the limit's ceiling. The
   * backend removes only a file it holds and reads as holding nothing. A
   * removal the browser refuses lets go of the file (it is no longer held,
   * and the next start reads it as a free one); any other failure leaves it
   * held, and it is kept unused.
   */
  private async trimSpares(keep: number): Promise<void> {
    const b = this.limits();
    const shed = b === null ? 0 : Math.max(0, this.held() - b.ceiling);
    const target = Math.max(0, Math.min(keep, this.free.length - shed));
    if (this.free.length <= target) return;
    this.free.sort((a, c) => a.n - c.n);
    while (this.free.length > target) {
      const s = this.free.pop()!;
      this.slots.delete(s.n);
      try {
        await this.backend.delete(s.n);
      } catch (err) {
        if (err instanceof RemovalRefused) continue;
        this.slots.set(s.n, s);
        this.untouched.add(s);
      }
    }
  }

  /** Fills the spare pool; meeting the browser's limit trims instead of failing. */
  private async fill(): Promise<void> {
    for (;;) {
      const b = this.limits();
      if (this.closed || this.free.length >= this.spareTarget()) return;
      if (b !== null && this.held() >= b.ceiling) return;
      const before = this.backend.handleLimit?.() ?? null;
      try {
        this.free.push(await this.newSlot());
        this.placesShort = false;
      } catch (err) {
        if (this.limitChanged(before)) {
          await this.limitMet();
          return;
        }
        // No place now, without a lesson (places held elsewhere, or freed
        // late): the pool is filled again at the next creation that finds
        // it short.
        if (!placesRefusal(err)) throw err;
        this.short(err);
        return;
      }
    }
  }

  /** The backend has just met the browser's limit: let spare files go and say so. */
  private async limitMet(): Promise<void> {
    const b = this.limits();
    if (b === null) return;
    await this.trimSpares(this.spareTarget());
    this.log(
      `the browser refused WebMUSH another file with ${b.limit} open: the store keeps at most ` +
        `${b.ceiling} of its files open and about ${b.files} files and folders of the ` +
        `player's own (there are ${this.ownEntries()})`,
    );
  }

  /** "Too many open files" for a new entry past the budget, logged once until an entry is made. */
  private budgetRefusal(b: Budget): StorageError {
    const own = this.ownEntries();
    if (this.limitArmed) {
      this.limitArmed = false;
      this.log(
        `a new file was refused: the player's layer holds ${own} files and folders and the ` +
          `budget is ${b.files}, below the ${b.limit} files the browser let WebMUSH open at once`,
      );
    }
    return refuse(EMFILE, budgetSentence(b, own));
  }

  /**
   * Whether `n` new entries of the current kind (`mode`) may be made now:
   * the budget first (the player's entries; deletion marks a little past
   * it; SQLite's own files in their own places, then in the player's
   * budget), then the spare pool, of which the player's entries never take
   * the spares SQLite's places still need.
   */
  private room(n: number): undefined | StorageError {
    const b = this.limits();
    let keep = 0;
    if (b !== null && n > 0 && this.exempt === 0) {
      if (this.mode === "sqlite") {
        const beyond =
          Math.max(0, this.sqlNodes.size + n - b.sqlite) -
          Math.max(0, this.sqlNodes.size - b.sqlite);
        if (beyond > 0 && this.ownEntries() + beyond > b.files) {
          this.scheduleRepack();
          this.log(
            `SQLite's file was refused: its ${b.sqlite} places are all taken and the player's ` +
              `layer fills its budget of ${b.files}`,
          );
          return refuse(EMFILE, sqliteSentence(b));
        }
      } else {
        const own = this.ownEntries();
        const over = this.mode === "mark" ? own + n > b.files + b.marks : own + n > b.files;
        if (over) {
          // A repack between runs may free the places. Until one has found
          // nothing to take in, room is short, as with the spare pool, and
          // not used up.
          if (this.packsUsable() && own !== this.futileAt) {
            this.scheduleRepack();
            return fail(
              ENOSPC,
              "no place for a new file until the store packs small files together",
            );
          }
          if (this.mode === "mark") return refuse(EMFILE, markSentence(b, own));
          return this.budgetRefusal(b);
        }
        keep = this.sqliteFree(b);
      }
    }
    if (n + keep > this.free.length) {
      this.scheduleTopUp();
      if (this.placesShort) return refuse(EMFILE, placesSentence());
      // the last attempt to make spare files failed: that is the reason
      if (this.lastTopUpError !== null) return this.lastTopUpError;
      return fail(ENOSPC, "no spare backend file until the store prepares more room");
    }
    return undefined;
  }

  /**
   * The browser gave no place for a new file, with no lesson in it: "Too
   * many open files" with a plain sentence, and the browser's own words in
   * the engine's log (once, until a new file is made again).
   */
  private short(err: unknown): StorageError {
    if (!this.placesShort) {
      this.log(`the browser gave no place for a new file: ${thrownDetail(err)}`);
    }
    this.placesShort = true;
    return refuse(EMFILE, placesSentence());
  }

  /** Runs `fn` making entries of one kind: the player's, deletion marks, or SQLite's own files. */
  private withMode<T>(mode: "entry" | "mark" | "sqlite", fn: () => T): T {
    const was = this.mode;
    this.mode = mode;
    try {
      return fn();
    } finally {
      this.mode = was;
    }
  }

  private freeSlot(slot: Slot): void {
    this.writeHeader(slot, T_FREE, false, 0, 0, 0, 0, "");
    slot.file.truncate(HEADER);
    this.free.push(slot);
  }

  /**
   * A new spare slot. A number the browser refused a place for is never
   * asked for again in this session (the browser made the file, empty, and
   * asking again would be refused too): it is skipped, and the backend
   * removes the empty file at a later start; so is a number the backend
   * says a recorded refusal left an empty file under. Any other failure leaves the number
   * to be asked for again. A file found not empty was not made by this
   * store: it is let go of unchanged and its number skipped.
   */
  private async newSlot(): Promise<Slot> {
    const make = async (n: number): Promise<BackendFile> => {
      for (let skipped = 0; ; skipped++) {
        try {
          const f = await this.backend.create(n);
          this.nextSlot = n + 1;
          return f;
        } catch (err) {
          if (refusedForPlaces(err) || err instanceof SlotTaken) this.nextSlot = n + 1;
          if (!(err instanceof SlotTaken) || skipped === 64) throw err;
          n = this.nextSlot;
        }
      }
    };
    let n = this.nextSlot;
    let file = await make(n);
    for (let skipped = 0; file.size() !== 0; skipped++) {
      this.backend.release?.(n);
      if (skipped === 8) throw new Error(`backend files up to ${n} were not empty when made`);
      n = this.nextSlot;
      file = await make(n);
    }
    const slot: Slot = { n, file, seq: 0 };
    // A spare slot holds a free header already, so that a file created in it
    // later is written within the slot and needs no more room from the
    // browser. When the quota is reached, a new empty file can still be made
    // and only data is refused, as on a full Windows disk; SQLite then
    // reports "database or disk is full" rather than failing to open its
    // journal.
    try {
      this.writeHeader(slot, T_FREE, false, 0, 0, 0, 0, "");
    } catch (err) {
      try {
        await this.backend.delete(n);
      } catch {
        // kept: a later start reads it
      }
      throw err;
    }
    this.slots.set(n, slot);
    this.lastTopUpError = null;
    return slot;
  }

  /** Between script runs: fills the spare pool. */
  private scheduleTopUp(): void {
    if (this.closed || this.topUp !== null) return;
    const b = this.limits();
    if (this.free.length >= this.spareTarget() || (b !== null && this.held() >= b.ceiling)) return;
    this.topUp = (async () => {
      try {
        await this.fill();
      } catch (err) {
        this.lastTopUpError = this.thrown(err, "preparing room for new files");
      } finally {
        this.topUp = null;
      }
    })();
  }

  roomForNewFiles(): number {
    const b = this.limits();
    if (b === null) return this.free.length;
    return Math.max(
      0,
      Math.min(this.free.length - this.sqliteFree(b), b.files - this.ownEntries()),
    );
  }

  refusalForNewFiles(count: number): StorageError | null {
    const b = this.limits();
    if (b === null || count <= 0) return null;
    const own = this.ownEntries();
    if (own + count <= b.files) return null;
    return refuse(EMFILE, importSentence(b, own, count));
  }

  refusalForImport(
    folder: ByteString,
    entries: readonly BundleEntry[],
    options: { readonly replace?: boolean } = {},
  ): StorageError | null {
    const b = this.limits();
    const base = this.parse(folder);
    if (b === null || isError(base) || base.device !== null || base.stream !== null) return null;
    const replace = options.replace === true;
    const need = this.entriesNeeded(
      base.segs,
      this.splitImport(base.segs, entries, replace).rest,
      replace,
    );
    if (need === 0) return null;
    // the places a repack would free before the import is written
    const freed = this.packsUsable()
      ? this.planPack((node, segs) => this.packable(node, segs)).retire.length
      : 0;
    const own = this.ownEntries() - freed;
    return own + need <= b.files ? null : refuse(EMFILE, importSentence(b, own, need));
  }

  async prepare(count: number): Promise<undefined | StorageError> {
    return await this.prepareRoom(count, true);
  }

  /** `prepare`. With `said` false, a refusal for the budget is not put in the engine's log. */
  private async prepareRoom(count: number, said: boolean): Promise<undefined | StorageError> {
    if (this.topUp !== null) await this.topUp;
    // a repack under way frees places
    await this.packQueue;
    let folded = false;
    for (let tries = 0; ; tries++) {
      const b = this.limits();
      if (b !== null && count > 0 && this.ownEntries() + count > b.files) {
        // a repack may free the places first
        if (!folded && this.packsUsable()) {
          folded = true;
          tries--;
          if ((await this.repack({ room: count })) === "done") continue;
        }
        if (!said) return refuse(EMFILE, budgetSentence(b, this.ownEntries()));
        return this.budgetRefusal(b);
      }
      const want = count + (b === null || count === 0 ? 0 : this.sqliteFree(b));
      const before = this.backend.handleLimit?.() ?? null;
      try {
        while (this.free.length < want) {
          this.free.push(await this.newSlot());
          this.placesShort = false;
        }
        return undefined;
      } catch (err) {
        // The first meeting with the browser's limit: what was just made
        // beyond the pool is let go, and the count is judged by the budget.
        if (tries === 0 && this.limitChanged(before)) {
          await this.limitMet();
          continue;
        }
        if (placesRefusal(err)) return this.short(err);
        return this.thrown(err, "preparing room for new files");
      }
    }
  }

  // ---- headers ----

  /** Throws on a backend failure (callers convert). */
  private writeHeader(
    slot: Slot,
    type: SlotType,
    opaque: boolean,
    uid: number,
    parent: number,
    ctime: number,
    mtime: number,
    name: ByteString,
  ): void {
    const seq = (slot.seq + 1) >>> 0;
    const buf = encodeHeader({ seq, type, opaque, uid, parent, ctime, mtime, name });
    slot.file.write(buf, (seq & 1) * COPY);
    slot.seq = seq;
    slot.file.flush();
  }

  /**
   * A slot whose new entry failed part-way: its header may be on disk (a
   * write that landed and a flush that failed), so it goes back to the
   * spare files only once it is clean (`wipe`). Where that fails too it is
   * kept held and unused, and its uid is not given again; a later start
   * reads whatever the slot holds. Returns `err`.
   */
  private giveBack(slot: Slot, uid: number, err: unknown): unknown {
    if (!this.wipe(slot)) {
      this.untouched.add(slot);
      return err;
    }
    this.uids.delete(uid);
    this.free.push(slot);
    return err;
  }

  /**
   * Makes a slot whose new header may have landed hold nothing: a free
   * header written over it and its data dropped; where that cannot be
   * written, the file cut to nothing, which drops both header copies (an
   * empty file is a spare at the next start). The slot holds only what the
   * caller is about to be told was not made, so nothing of the player's is
   * lost either way. False when neither could be done.
   */
  private wipe(slot: Slot): boolean {
    try {
      this.writeHeader(slot, T_FREE, false, 0, 0, 0, 0, "");
      slot.file.truncate(HEADER);
      return true;
    } catch {
      try {
        slot.file.truncate(0);
        return true;
      } catch {
        return false;
      }
    }
  }

  private writeNodeHeader(node: PNode, parentUid: number): void {
    this.writeHeader(
      node.slot!,
      node.type,
      node.opaque,
      node.uid,
      parentUid,
      node.ctime,
      node.mtime,
      node.name,
    );
  }

  private newUid(): number {
    for (;;) {
      const uid = Math.floor(Math.random() * 2 ** 52) + 1;
      if (!this.uids.has(uid)) {
        this.uids.add(uid);
        return uid;
      }
    }
  }

  private takeSlot(): Slot | StorageError {
    const r = this.room(1);
    if (r !== undefined) return r;
    const slot = this.free.pop()!;
    this.limitArmed = true;
    this.scheduleTopUp();
    this.scheduleRepack();
    return slot;
  }

  /**
   * Creates a player entry under `parent`: the data first, then the header.
   * With `reuse` (a whiteout at that name), that slot is turned into the entry.
   */
  private createNode(
    parent: PNode,
    name: ByteString,
    type: 1 | 2 | 3,
    opaque: boolean,
    data: Uint8Array | null,
    mtime: number | null,
    reuse: PNode | null,
    created: number | null = null,
  ): PNode | StorageError {
    const t = this.now();
    const sql = this.mode === "sqlite";
    if (reuse !== null) {
      const slot = reuse.slot!;
      if (reuse.children.size > 0) {
        // Entries left under a mark (a folder removed whose own marks could
        // not all be freed) are invisible and discarded at the next start;
        // they are freed before the mark becomes an entry again, or they
        // would be inside it, now and on disk.
        const r = this.freeChildren(reuse);
        if (r !== undefined) return r;
      }
      try {
        if (slot.file.size() !== HEADER) slot.file.truncate(HEADER);
        if (data !== null && data.length > 0) slot.file.write(data, HEADER);
        this.writeHeader(slot, type, opaque, reuse.uid, parent.uid, created ?? t, mtime ?? t, name);
      } catch (err) {
        // The new header may be on disk (a write that landed and a flush
        // that failed): the mark is written back over it, so that the disk
        // holds what the caller is told (nothing made).
        this.writeBack(reuse);
        return this.thrown(err, `creating ${name}`);
      }
      reuse.type = type;
      reuse.opaque = opaque;
      reuse.name = name;
      reuse.ctime = created ?? t;
      reuse.mtime = mtime ?? t;
      reuse.size = data?.length ?? 0;
      reuse.sql = sql;
      if (sql) this.sqlNodes.add(reuse);
      parent.children.set(fold(name), reuse);
      this.noteHidden(reuse);
      return reuse;
    }
    const slot = this.takeSlot();
    if (isError(slot)) return slot;
    const uid = this.newUid();
    try {
      if (slot.file.size() !== HEADER) slot.file.truncate(HEADER);
      if (data !== null && data.length > 0) slot.file.write(data, HEADER);
      this.writeHeader(slot, type, opaque, uid, parent.uid, created ?? t, mtime ?? t, name);
    } catch (err) {
      return this.thrown(this.giveBack(slot, uid, err), `creating ${name}`);
    }
    const node = this.makeNode(uid, type, name, parent, slot);
    node.ctime = created ?? t;
    node.mtime = mtime ?? t;
    node.opaque = opaque;
    node.size = data?.length ?? 0;
    node.sql = sql;
    if (sql) this.sqlNodes.add(node);
    parent.children.set(fold(name), node);
    parent.mtime = t;
    this.noteHidden(node);
    return node;
  }

  /**
   * Writes `node`'s own header back over a header that may have landed
   * with its flush failing, and drops data beyond the header where the node
   * holds none, so that the disk holds the node as the store still has it.
   * Where that fails too, the disk holds whichever header was written last;
   * the next start reads it.
   */
  private writeBack(node: PNode): void {
    try {
      this.writeNodeHeader(node, node.parent!.uid);
      if (node.type !== T_FILE) node.slot!.file.truncate(HEADER);
    } catch {
      // nothing more can be done in this session
    }
  }

  /**
   * Frees a player entry: header first, then the data. A header that could
   * not be written is written back (`writeBack`) before the error is
   * returned; once the free header is on disk the entry is gone, and data a
   * failed resize leaves in the slot is dropped when the slot is used again
   * or at the next start.
   */
  private freeNode(node: PNode): undefined | StorageError {
    try {
      this.writeHeader(node.slot!, T_FREE, false, 0, 0, 0, 0, "");
    } catch (err) {
      this.writeBack(node);
      return this.thrown(err, `removing ${node.name}`);
    }
    try {
      node.slot!.file.truncate(HEADER);
    } catch {
      // free on disk already: the data left is dropped later
    }
    if (node.parent !== null && node.parent.children.get(fold(node.name)) === node) {
      node.parent.children.delete(fold(node.name));
    }
    this.uids.delete(node.uid);
    this.sqlNodes.delete(node);
    this.free.push(node.slot!);
    node.slot = null;
    node.gone = true;
    return undefined;
  }

  /** Turns a player entry into a whiteout (it hides a bundle entry), then drops its data. */
  private toWhiteout(node: PNode): undefined | StorageError {
    try {
      this.writeHeader(
        node.slot!,
        T_WHITEOUT,
        false,
        node.uid,
        node.parent!.uid,
        node.ctime,
        this.now(),
        node.name,
      );
    } catch (err) {
      this.writeBack(node);
      return this.thrown(err, `removing ${node.name}`);
    }
    try {
      node.slot!.file.truncate(HEADER);
    } catch {
      // a mark on disk already: the data left is dropped at the next start
    }
    node.type = T_WHITEOUT;
    node.size = 0;
    node.opaque = false;
    node.sql = false;
    this.sqlNodes.delete(node);
    return undefined;
  }

  /** Frees every entry under `node` (streams, or a folder's leftovers), deepest first. */
  private freeChildren(node: PNode): undefined | StorageError {
    for (const c of [...node.children.values()]) {
      const r1 = this.freeChildren(c);
      if (r1 !== undefined) return r1;
      const r2 = this.freeNode(c);
      if (r2 !== undefined) return r2;
    }
    return undefined;
  }

  // ---- the merged view ----

  private rootLevel(): Level {
    return { p: this.proot, b: this.broot, name: "" };
  }

  private child(
    dir: Level,
    name: ByteString,
  ): { p: PNode | null; w: PNode | null; b: BNode | null } {
    const key = fold(name);
    const pc = dir.p?.children.get(key) ?? null;
    const bc =
      dir.b !== null && !(dir.p?.opaque ?? false) ? (dir.b.children!.get(key) ?? null) : null;
    if (pc !== null && pc.type === T_WHITEOUT) return { p: null, w: pc, b: bc };
    return { p: pc, w: null, b: bc };
  }

  /** The folder levels for `segs[0..upto)`, or ENOENT when one is missing or a file. */
  private walk(segs: readonly ByteString[], upto: number): Level[] | StorageError {
    const levels: Level[] = [this.rootLevel()];
    for (let i = 0; i < upto; i++) {
      const c = this.child(levels[levels.length - 1]!, segs[i]!);
      if (c.p !== null) {
        if (c.p.type !== T_DIR) return fail(ENOENT, `${segs[i]} is a file`);
        const b = c.b !== null && c.b.folder && !c.p.opaque ? c.b : null;
        levels.push({ p: c.p, b, name: c.p.name });
      } else if (c.w === null && c.b !== null && c.b.folder) {
        levels.push({ p: null, b: c.b, name: c.b.name });
      } else {
        return fail(ENOENT, `folder ${segs[i]} not found`);
      }
    }
    return levels;
  }

  private find(segs: readonly ByteString[]): Found | StorageError {
    if (segs.length === 0) {
      return {
        levels: [],
        name: "",
        p: this.proot,
        w: null,
        b: this.broot,
        kind: "folder",
        root: true,
      };
    }
    const levels = this.walk(segs, segs.length - 1);
    if (isError(levels)) return levels;
    const written = segs[segs.length - 1]!;
    const c = this.child(levels[levels.length - 1]!, written);
    let kind: "file" | "folder" | null = null;
    let name = written;
    if (c.p !== null) {
      kind = c.p.type === T_DIR ? "folder" : "file";
      name = c.p.name;
    } else if (c.w === null && c.b !== null) {
      kind = c.b.folder ? "folder" : "file";
      name = c.b.name;
    }
    return { levels, name, p: c.p, w: c.w, b: c.b, kind, root: false };
  }

  /** The level of a found folder. */
  private levelOf(f: Found): Level {
    if (f.root) return this.rootLevel();
    const b =
      f.b !== null && f.b.folder && (f.p === null || !f.p.opaque) && f.w === null ? f.b : null;
    return { p: f.p, b, name: f.name };
  }

  private canonical(f: Found): ByteString[] {
    return f.root ? [] : [...f.levels.slice(1).map((l) => l.name), f.name];
  }

  /** Player folders for every level (created where only the bundle has them). */
  private ensureDirs(levels: Level[]): PNode | StorageError {
    const missing = levels.filter((l) => l.p === null).length;
    const r = this.room(missing);
    if (r !== undefined) return r;
    let parent = this.proot;
    for (let i = 1; i < levels.length; i++) {
      const l = levels[i]!;
      if (l.p !== null) {
        parent = l.p;
        continue;
      }
      // made meanwhile through another path's levels (a move's source and target)
      const already = parent.children.get(fold(l.name));
      if (already !== undefined && already.type === T_DIR) {
        levels[i] = { p: already, b: l.b, name: l.name };
        parent = already;
        continue;
      }
      const made = this.createNode(parent, l.name, T_DIR, false, null, l.b?.mtime ?? null, null);
      if (isError(made)) return made;
      levels[i] = { p: made, b: l.b, name: l.name };
      parent = made;
    }
    return parent;
  }

  /** Visible entries of a folder level. */
  private list(dir: Level): Array<{ p: PNode | null; b: BNode | null }> {
    const out = new Map<ByteString, { p: PNode | null; b: BNode | null }>();
    if (dir.b !== null && !(dir.p?.opaque ?? false)) {
      for (const [k, b] of dir.b.children!) out.set(k, { p: null, b });
    }
    if (dir.p !== null) {
      for (const [k, p] of dir.p.children) {
        if (p.type === T_WHITEOUT) out.delete(k);
        else out.set(k, { p, b: out.get(k)?.b ?? null });
      }
    }
    return [...out.values()];
  }

  private parse(path: ByteString, wildcards = false): ParsedPath | StorageError {
    return parsePath(path, this.cwd, wildcards);
  }

  /**
   * `_chdir`: `path` (relative to the current folder) becomes the folder
   * relative paths start at, if it names an existing folder of either layer.
   * The folder is kept as written, with `.` and `..` resolved and trailing
   * dots and spaces dropped, as Windows keeps the current folder in the case
   * it was given. A missing folder or a file gives "No such file or
   * directory" and leaves the current folder alone.
   */
  changeDir(path: ByteString): undefined | StorageError {
    const parsed = this.parse(path);
    if (isError(parsed)) return parsed;
    if (parsed.device !== null || parsed.stream !== null) {
      return fail(ENOENT, `${path} is not a folder`);
    }
    if (parsed.segs.length > 0) {
      const f = this.find(parsed.segs);
      if (isError(f)) return f;
      if (f.kind !== "folder") return fail(ENOENT, `${path} is not a folder`);
    }
    this.cwd = parsed.segs;
    return undefined;
  }

  /** The current folder as `_getdcwd` gives it, always ending in `\`
   * (`C:\MUSHclient\` at start). */
  currentFolder(): ByteString {
    return joinPath(this.cwd, true);
  }

  /** True when `segs` names the current folder or one above it. */
  private isCwdOrAbove(segs: readonly ByteString[]): boolean {
    if (segs.length > this.cwd.length) return false;
    return segs.every((s, i) => fold(s) === fold(this.cwd[i]!));
  }

  // ---- opening ----

  private addOpen(target: Target, m: Mode): FileId {
    const o: Open = {
      id: this.nextFd++,
      target,
      canRead: m.read,
      canWrite: m.write,
      append: m.append,
      text: m.text,
      deleteOnClose: m.deleteOnClose,
      pos: 0,
      eof: false,
      readStart: 0,
      dirty: m.truncate,
      lock: 0,
    };
    if (target.kind === "player" || target.kind === "bundle") target.node.opens++;
    this.opens.set(o.id, o);
    return o.id;
  }

  /** Copies a bundle file into the player layer, moving its open handles over. */
  private copyUp(f: Found, data: boolean): PNode | StorageError {
    const b = f.b!;
    const parent = this.ensureDirs(f.levels);
    if (isError(parent)) return parent;
    const node = this.createNode(
      parent,
      f.name,
      T_FILE,
      false,
      data ? b.data : null,
      data ? b.mtime : null,
      null,
      b.own ? b.ctime : null,
    );
    if (isError(node)) return node;
    for (const o of this.opens.values()) {
      if (o.target.kind === "bundle" && o.target.node === b) {
        o.target = { kind: "player", node };
        node.opens++;
        b.opens--;
      }
    }
    node.lock = b.lock;
    b.lock = null;
    return node;
  }

  /**
   * The player file for writing at `f`: created (as one of SQLite's own
   * files with `sqlite`), or copied up from the bundle.
   */
  private fileForWriting(f: Found, keepData: boolean, sqlite = false): PNode | StorageError {
    if (f.p !== null) return f.p;
    if (f.kind === "file") return this.copyUp(f, keepData);
    const parent = this.ensureDirs(f.levels);
    if (isError(parent)) return parent;
    const make = () => this.createNode(parent, f.name, T_FILE, false, null, null, f.w);
    return sqlite ? this.withMode("sqlite", make) : make();
  }

  open(path: ByteString, mode: string): FileId | StorageError {
    const r = this.openPath(path, mode);
    this.flushRecord();
    return r;
  }

  private openPath(path: ByteString, mode: string): FileId | StorageError {
    const m = parseMode(mode);
    if (isError(m)) return m;
    const parsed = this.parse(path);
    if (isError(parsed)) return parsed;
    if (parsed.device !== null) return this.addOpen({ kind: "null" }, m);
    const f = this.find(parsed.segs);
    if (isError(f)) return f;
    if (parsed.stream !== null) return this.openStream(f, parsed.stream, m);
    if (f.kind === "folder") {
      return parsed.trailingSep
        ? fail(ENOENT, `${path} names a folder`)
        : fail(EACCES, `${path} is a folder`);
    }
    if (f.kind === null && !m.create) return fail(ENOENT, `${path} not found`);
    if (f.kind !== null && m.exclusive) return fail(EEXIST, `${path} exists`);
    let target: Target;
    if (!m.write && f.p === null && f.b !== null) {
      target = { kind: "bundle", node: f.b };
    } else {
      const node = m.write ? this.fileForWriting(f, !m.truncate) : f.p!;
      if (isError(node)) return node;
      if (m.write) this.touched(node);
      if (m.truncate && node.size > 0) {
        const r = this.setSize(node, 0);
        if (r !== undefined) return r;
      }
      if (m.append && m.read && m.text && node.size > 0) {
        // "a+" in text mode removes a Ctrl-Z ending the file (Microsoft's fopen documentation)
        const last = new Uint8Array(1);
        node.slot!.file.read(last, HEADER + node.size - 1);
        if (last[0] === 0x1a) {
          const r = this.setSize(node, node.size - 1);
          if (r !== undefined) return r;
        }
      }
      target = { kind: "player", node };
    }
    return this.addOpen(target, m);
  }

  private openStream(f: Found, stream: ByteString, m: Mode): FileId | StorageError {
    if (f.kind === "folder") return fail(EACCES, `streams of folders are not supported`);
    let base: PNode | null = f.p;
    if (f.kind === null) {
      if (!m.create) return fail(ENOENT, `${f.name} not found`);
      const made = this.fileForWriting(f, false);
      if (isError(made)) return made;
      base = made;
    }
    if (base !== null && m.write) this.touched(base);
    let node = base?.children.get(fold(stream)) ?? null;
    if (node === null) {
      if (!m.create) return fail(ENOENT, `stream ${stream} not found`);
      if (base === null) {
        const up = this.copyUp(f, true);
        if (isError(up)) return up;
        base = up;
      }
      const made = this.createNode(base, stream, T_FILE, false, null, null, null);
      if (isError(made)) return made;
      node = made;
    } else if (m.exclusive) {
      return fail(EEXIST, `stream ${stream} exists`);
    }
    if (m.truncate && node.size > 0) {
      const r = this.setSize(node, 0);
      if (r !== undefined) return r;
    }
    return this.addOpen({ kind: "player", node }, m);
  }

  // ---- reading and writing ----

  private get(file: FileId): Open | StorageError {
    return this.opens.get(file) ?? fail(EBADF, `file ${file} is not open`);
  }

  private sizeOf(t: Target): number {
    switch (t.kind) {
      case "player":
        return t.node.size;
      case "bundle":
        return t.node.data!.length;
      case "memory":
        return t.mem.len;
      case "null":
        return 0;
    }
  }

  private readAt(t: Target, into: Uint8Array, at: number): number | StorageError {
    const n = Math.max(0, Math.min(into.length, this.sizeOf(t) - at));
    if (n === 0) return 0;
    switch (t.kind) {
      case "player":
        try {
          return t.node.slot!.file.read(into.subarray(0, n), HEADER + at);
        } catch (err) {
          return this.thrown(err, `reading ${t.node.name}`);
        }
      case "bundle":
        into.set(t.node.data!.subarray(at, at + n));
        return n;
      case "memory":
        into.set(t.mem.buf.subarray(at, at + n));
        return n;
      case "null":
        return 0;
    }
  }

  private writeAt(o: Open, data: Uint8Array, at: number): undefined | StorageError {
    const t = o.target;
    if (t.kind === "player") {
      const node = t.node;
      try {
        node.slot!.file.write(data, HEADER + at);
      } catch (err) {
        try {
          node.size = Math.max(0, node.slot!.file.size() - HEADER);
        } catch {
          // the size stays as it was
        }
        return this.thrown(err, `writing ${node.name}`);
      }
      node.size = Math.max(node.size, at + data.length);
      this.wrote();
    } else if (t.kind === "memory") {
      t.mem.write(data, at);
    } else if (t.kind === "bundle") {
      return fail(EBADF, "bundle file open for reading");
    }
    o.dirty = true;
    return undefined;
  }

  private setSize(node: PNode, size: number): undefined | StorageError {
    try {
      node.slot!.file.truncate(HEADER + size);
    } catch (err) {
      return this.thrown(err, `resizing ${node.name}`);
    }
    node.size = size;
    this.wrote();
    return undefined;
  }

  read(file: FileId, into: Uint8Array): number | StorageError {
    const o = this.get(file);
    if (isError(o)) return o;
    if (!o.canRead) return fail(EBADF, "file not open for reading");
    if (into.length === 0 || o.target.kind === "null") return 0;
    if (!o.text) {
      const n = this.readAt(o.target, into, o.pos);
      if (isError(n)) return n;
      o.pos += n;
      return n;
    }
    if (o.eof) return 0;
    if (this.scratch.length < into.length + 1) this.scratch = new Uint8Array(into.length + 1);
    const raw = this.scratch.subarray(0, into.length + 1);
    const got = this.readAt(o.target, raw, o.pos);
    if (isError(got)) return got;
    const eof = o.pos + got >= this.sizeOf(o.target);
    const d = decodeText(raw, got, eof, into);
    o.pos += d.consumed;
    if (d.ctrlZ) o.eof = true;
    return d.written;
  }

  unread(file: FileId, count: number): number | StorageError {
    const o = this.get(file);
    if (isError(o)) return o;
    if (!Number.isInteger(count) || count < 0) return fail(EINVAL, "bad count");
    if (count === 0) return o.pos;
    let back: number | null = count;
    if (o.text) {
      const from = Math.max(o.readStart, o.pos - 2 * count - 1);
      const raw = new Uint8Array(o.pos - from);
      const got = this.readAt(o.target, raw, from);
      if (isError(got)) return got;
      back = rawLengthOfLast(raw.subarray(0, got), count);
    }
    if (back === null || o.pos - back < o.readStart) {
      return fail(EINVAL, "more bytes given back than were read");
    }
    o.pos -= back;
    o.eof = false;
    return o.pos;
  }

  write(file: FileId, data: Uint8Array): number | StorageError {
    const o = this.get(file);
    if (isError(o)) return o;
    if (!o.canWrite) return fail(EBADF, "file not open for writing");
    if (o.target.kind === "null") return data.length;
    if (o.append) o.pos = this.sizeOf(o.target);
    const bytes = o.text ? encodeText(data) : data;
    if (bytes.length > 0) {
      const r = this.writeAt(o, bytes, o.pos);
      if (r !== undefined) return r;
    }
    o.pos += bytes.length;
    o.readStart = o.pos;
    o.eof = false;
    return data.length;
  }

  seek(file: FileId, offset: number, whence: SeekWhence): number | StorageError {
    const o = this.get(file);
    if (isError(o)) return o;
    if (o.target.kind === "null") return 0;
    const base = whence === "set" ? 0 : whence === "cur" ? o.pos : this.sizeOf(o.target);
    const np = base + offset;
    if (!Number.isInteger(np) || np < 0) return fail(EINVAL, "seek before the start");
    o.pos = np;
    o.readStart = np;
    o.eof = false;
    return np;
  }

  tell(file: FileId): number | StorageError {
    const o = this.get(file);
    if (isError(o)) return o;
    return o.target.kind === "null" ? 0 : o.pos;
  }

  truncate(file: FileId, size: number): undefined | StorageError {
    const o = this.get(file);
    if (isError(o)) return o;
    if (!o.canWrite) return fail(EACCES, "file not open for writing");
    if (!Number.isInteger(size) || size < 0) return fail(EINVAL, "bad size");
    const t = o.target;
    if (t.kind === "player") {
      const r = this.setSize(t.node, size);
      if (r !== undefined) return r;
    } else if (t.kind === "memory") {
      t.mem.truncate(size);
    }
    o.dirty = true;
    return undefined;
  }

  flush(file: FileId): undefined | StorageError {
    const o = this.get(file);
    if (isError(o)) return o;
    if (o.target.kind === "player" && !o.target.node.gone) {
      try {
        o.target.node.slot!.file.flush();
      } catch (err) {
        return this.thrown(err, `flushing ${o.target.node.name}`);
      }
    }
    return undefined;
  }

  close(file: FileId): undefined | StorageError {
    const o = this.get(file);
    if (isError(o)) return o;
    this.unlockTo(o, 0);
    this.opens.delete(file);
    const t = o.target;
    if (t.kind === "bundle") t.node.opens--;
    if (t.kind !== "player") return undefined;
    const node = t.node;
    node.opens--;
    if (node.gone) return undefined;
    if (o.deleteOnClose && node.opens === 0) {
      const r = this.deleteNode(node);
      this.flushRecord();
      return r;
    }
    if (!o.dirty) return undefined;
    node.mtime = this.now();
    try {
      this.writeNodeHeader(node, node.parent!.uid);
    } catch (err) {
      return this.thrown(err, `closing ${node.name}`);
    }
    return undefined;
  }

  /** Removes a player file found by node (delete-on-close), leaving a whiteout if it hid a bundle file. */
  private deleteNode(node: PNode): undefined | StorageError {
    this.touched(node);
    const r = this.freeChildren(node);
    if (r !== undefined) return r;
    if (node.parent !== null && node.parent.type === T_FILE) return this.freeNode(node);
    const segs: ByteString[] = [];
    for (let q: PNode | null = node; q !== null && q !== this.proot; q = q.parent) {
      segs.unshift(q.name);
    }
    const f = this.find(segs);
    return !isError(f) && f.b !== null ? this.toWhiteout(node) : this.freeNode(node);
  }

  // ---- names ----

  stat(path: ByteString): FileStat | StorageError {
    const parsed = this.parse(path);
    if (isError(parsed)) return parsed;
    if (parsed.device !== null) return fail(ENOENT, `${path} is a device`);
    const f = this.find(parsed.segs);
    if (isError(f)) return f;
    if (f.kind === null) return fail(ENOENT, `${path} not found`);
    if (parsed.trailingSep && f.kind === "file") return fail(ENOENT, `${path} is a file`);
    const segs = this.canonical(f);
    if (parsed.stream !== null) {
      const s = f.p?.children.get(fold(parsed.stream));
      if (s === undefined) return fail(ENOENT, `stream ${parsed.stream} not found`);
      return {
        kind: "file",
        name: s.name,
        path: joinPath(segs, false) + ":" + s.name,
        size: s.size,
        createdMs: s.ctime,
        modifiedMs: s.mtime,
        layer: "player",
        origin: "own",
      };
    }
    const folder = f.kind === "folder";
    if (f.p !== null) {
      return {
        kind: f.kind,
        name: f.root ? "" : f.p.name,
        path: joinPath(segs, folder),
        size: f.p.size,
        createdMs: f.p.ctime,
        modifiedMs: f.p.mtime,
        layer: "player",
        origin: this.originOf(f, segs),
      };
    }
    const b = f.b!;
    return {
      kind: f.kind,
      name: b.name,
      path: joinPath(segs, folder),
      size: b.data?.length ?? 0,
      createdMs: b.ctime,
      modifiedMs: b.mtime,
      layer: b.own ? "player" : "bundle",
      origin: b.own ? "own" : "default",
    };
  }

  /**
   * How a player entry found at `segs` stands against the client's files: a
   * folder by whether the merged view keeps the bundle's folder there; a
   * file by whether the bundle has a file at that path (seen or hidden by a
   * folder above) and whether the record marks it as an untouched copy.
   */
  private originOf(f: Found, segs: readonly ByteString[]): FileOrigin {
    if (f.kind === "folder") {
      const b = f.root ? this.broot : this.levelOf(f).b;
      return b !== null && !b.own ? "default" : "own";
    }
    if (this.bundleFileAt(segs) === null) return "own";
    return this.defaults.get(this.keyOf(segs))?.pristine === true ? "default" : "modified";
  }

  private entry(name: ByteString, p: PNode | null, b: BNode | null): DirEntry {
    const folder = p !== null ? p.type === T_DIR : b!.folder;
    const size = p !== null ? p.size : (b!.data?.length ?? 0);
    const created = p !== null ? p.ctime : b!.ctime;
    const modified = p !== null ? p.mtime : b!.mtime;
    return {
      name,
      folder,
      size: folder ? 0 : size,
      createdMs: created,
      accessedMs: modified,
      modifiedMs: modified,
      archive: !folder,
      hidden: false,
      readOnly: false,
      system: false,
    };
  }

  readdir(pattern: ByteString): DirEntry[] | StorageError {
    const parsed = this.parse(pattern, true);
    if (isError(parsed)) return parsed;
    if (parsed.trailingSep || parsed.segs.length === 0) {
      return fail(ENOENT, `${pattern} matches nothing`);
    }
    const levels = this.walk(parsed.segs, parsed.segs.length - 1);
    if (isError(levels)) return levels;
    const dir = levels[levels.length - 1]!;
    const last = parsed.segs[parsed.segs.length - 1]!;
    if (!hasWildcards(last)) {
      const c = this.child(dir, last);
      if (c.p !== null) return [this.entry(c.p.name, c.p, null)];
      if (c.w === null && c.b !== null) return [this.entry(c.b.name, null, c.b)];
      return fail(ENOENT, `${pattern} matches nothing`);
    }
    const match = compileWildcard(last);
    const out: DirEntry[] = [];
    if (levels.length > 1) {
      if (match(".")) out.push(this.entry(".", dir.p, dir.b));
      const up = levels[levels.length - 2]!;
      if (match("..")) out.push(this.entry("..", up.p, up.b));
    }
    const kids = this.list(dir)
      .map((e) => ({ ...e, name: e.p !== null ? e.p.name : e.b!.name }))
      .sort((x, y) => (fold(x.name) < fold(y.name) ? -1 : fold(x.name) > fold(y.name) ? 1 : 0));
    for (const k of kids) if (match(k.name)) out.push(this.entry(k.name, k.p, k.b));
    if (out.length === 0) return fail(ENOENT, `${pattern} matches nothing`);
    return out;
  }

  /** Any open handle on a visible entry under (or at) this level. */
  private openUnder(p: PNode | null, b: BNode | null): boolean {
    if (p !== null) {
      if (p.opens > 0) return true;
      for (const c of p.children.values()) if (this.openUnder(c, null)) return true;
    }
    if (b !== null) {
      if (b.opens > 0) return true;
      if (b.children !== null) {
        for (const c of b.children.values()) if (this.openUnder(null, c)) return true;
      }
    }
    return false;
  }

  remove(path: ByteString): undefined | StorageError {
    // a deletion mark may take the places kept above the budget for marks
    const r = this.withMode("mark", () => this.removePath(path));
    this.flushRecord();
    return r;
  }

  private removePath(path: ByteString): undefined | StorageError {
    const parsed = this.parse(path);
    if (isError(parsed)) return parsed;
    if (parsed.device !== null) return fail(ENOENT, `${path} is a device`);
    const f = this.find(parsed.segs);
    if (isError(f)) return f;
    if (parsed.stream !== null) {
      const s = f.p?.children.get(fold(parsed.stream));
      if (s === undefined) return fail(ENOENT, `stream ${parsed.stream} not found`);
      if (s.opens > 0) return fail(EACCES, `${path} is open`);
      return this.freeNode(s);
    }
    if (f.kind === null) return fail(ENOENT, `${path} not found`);
    if (parsed.trailingSep && f.kind === "file") return fail(ENOENT, `${path} is a file`);
    if (f.kind === "folder") return fail(EACCES, `${path} is a folder`);
    if (this.openUnder(f.p, f.p === null ? f.b : null)) return fail(EACCES, `${path} is open`);
    return this.removeFile(f);
  }

  private removeFile(f: Found): undefined | StorageError {
    if (f.p !== null) {
      this.touched(f.p);
      const r = this.freeChildren(f.p);
      if (r !== undefined) return r;
      return f.b !== null ? this.toWhiteout(f.p) : this.freeNode(f.p);
    }
    const parent = this.ensureDirs(f.levels);
    if (isError(parent)) return parent;
    const w = this.createNode(parent, f.name, T_WHITEOUT, false, null, null, null);
    return isError(w) ? w : undefined;
  }

  mkdir(path: ByteString): undefined | StorageError {
    const r = this.mkdirPath(path);
    this.flushRecord();
    return r;
  }

  private mkdirPath(path: ByteString): undefined | StorageError {
    const parsed = this.parse(path);
    if (isError(parsed)) return parsed;
    if (parsed.device !== null) return fail(ENOENT, `${path} is a device`);
    if (parsed.stream !== null) return fail(EINVAL, `${path} names a stream`);
    const f = this.find(parsed.segs);
    if (isError(f)) return f;
    if (f.kind !== null) return fail(EEXIST, `${path} exists`);
    const parent = this.ensureDirs(f.levels);
    if (isError(parent)) return parent;
    const made = this.createNode(parent, f.name, T_DIR, f.w !== null, null, null, f.w);
    return isError(made) ? made : undefined;
  }

  rmdir(path: ByteString): undefined | StorageError {
    const r = this.withMode("mark", () => this.rmdirPath(path));
    this.flushRecord();
    return r;
  }

  private rmdirPath(path: ByteString): undefined | StorageError {
    const parsed = this.parse(path);
    if (isError(parsed)) return parsed;
    if (parsed.device !== null || parsed.stream !== null) {
      return fail(ENOENT, `${path} not a folder`);
    }
    const f = this.find(parsed.segs);
    if (isError(f)) return f;
    if (f.kind === null) return fail(ENOENT, `${path} not found`);
    // Microsoft's _rmdir documentation: ENOTEMPTY for a file, a folder in use as the current one, or the root
    if (f.kind === "file") return fail(ENOTEMPTY, `${path} is a file`);
    if (this.isCwdOrAbove(this.canonical(f))) return fail(ENOTEMPTY, `${path} is in use`);
    if (this.list(this.levelOf(f)).length > 0) return fail(ENOTEMPTY, `${path} is not empty`);
    if (f.p !== null) {
      if (f.b !== null) {
        const r = this.toWhiteout(f.p);
        if (r !== undefined) return r;
        return this.freeChildren(f.p);
      }
      const r = this.freeChildren(f.p);
      if (r !== undefined) return r;
      return this.freeNode(f.p);
    }
    const parent = this.ensureDirs(f.levels);
    if (isError(parent)) return parent;
    const w = this.createNode(parent, f.name, T_WHITEOUT, false, null, null, null);
    return isError(w) ? w : undefined;
  }

  /** Bundle entries under a player folder that the player layer lacks (for a move). */
  private countBundleOnly(dir: Level): number {
    let n = 0;
    for (const e of this.list(dir)) {
      if (e.p === null) {
        n += 1 + (e.b!.folder ? this.countBundleOnly({ p: null, b: e.b, name: "" }) : 0);
      } else if (e.p.type === T_DIR && e.b !== null && e.b.folder && !e.p.opaque) {
        n += this.countBundleOnly({ p: e.p, b: e.b, name: "" });
      }
    }
    return n;
  }

  /** Copies every visible bundle entry under `dir` (which has a player folder) into the player layer. */
  private materialize(dir: Level): undefined | StorageError {
    const p = dir.p!;
    for (const e of this.list(dir)) {
      if (e.p === null) {
        const b = e.b!;
        const made = this.createNode(
          p,
          b.name,
          b.folder ? T_DIR : T_FILE,
          false,
          b.folder ? null : b.data,
          b.mtime,
          null,
          b.own ? b.ctime : null,
        );
        if (isError(made)) return made;
        if (b.folder) {
          const r = this.materialize({ p: made, b, name: b.name });
          if (r !== undefined) return r;
        }
      } else if (e.p.type === T_DIR && e.b !== null && e.b.folder && !e.p.opaque) {
        const r = this.materialize({ p: e.p, b: e.b, name: e.p.name });
        if (r !== undefined) return r;
      }
    }
    return undefined;
  }

  rename(from: ByteString, to: ByteString): undefined | StorageError {
    const r = this.renamePath(from, to);
    this.flushRecord();
    return r;
  }

  private renamePath(from: ByteString, to: ByteString): undefined | StorageError {
    const pa = this.parse(from);
    if (isError(pa)) return pa;
    const pb = this.parse(to);
    if (isError(pb)) return pb;
    if (pa.device !== null) return fail(ENOENT, `${from} is a device`);
    if (pb.device !== null) return fail(ENOENT, `${to} is a device`);
    if (pa.stream !== null || pb.stream !== null) return fail(EINVAL, "streams cannot be renamed");
    const fa = this.find(pa.segs);
    if (isError(fa)) return fa;
    if (fa.kind === null) return fail(ENOENT, `${from} not found`);
    if (pa.trailingSep && fa.kind === "file") return fail(ENOENT, `${from} is a file`);
    const srcSegs = this.canonical(fa);
    if (fa.root || this.isCwdOrAbove(srcSegs)) return fail(EACCES, `${from} is in use`);
    const fb = this.find(pb.segs);
    if (isError(fb)) return fb;
    if (fb.root) return fail(EACCES, `${to} is the root`);
    const same =
      fb.kind !== null &&
      ((fa.p !== null && fa.p === fb.p) || (fa.p === null && fb.p === null && fa.b === fb.b));
    if (fb.kind !== null && !same) return fail(EEXIST, `${to} exists`);
    if (this.openUnder(fa.p, fa.b)) return fail(EACCES, `${from} is open`);
    if (fa.kind === "folder") {
      const dst = this.canonical(fb).map(fold);
      if (dst.length > srcSegs.length && srcSegs.every((s, i) => fold(s) === dst[i])) {
        return fail(EACCES, `cannot move ${from} into itself`);
      }
    }
    const newName = pb.segs[pb.segs.length - 1]!;
    if (fa.p !== null) this.touched(fa.p);
    if (same) return this.renameInPlace(fa, newName);

    // Room: target folders, a copy of every bundle entry under the source, a whiteout.
    let need = fb.levels.filter((l) => l.p === null).length;
    if (fa.b !== null) {
      need += 1 + fa.levels.filter((l) => l.p === null).length;
      if (fa.p === null) need += 1;
      if (fa.kind === "folder") need += this.countBundleOnly(this.levelOf(fa));
    }
    const r = this.room(need);
    if (r !== undefined) {
      // A folder whose files are in the pack is copied into slots to be
      // moved, and one call can take only the spare slots that are ready.
      const packed = fa.kind === "folder" ? this.ownUnder(this.levelOf(fa)) : 0;
      if (packed === 0) return r;
      // the folders and the mark the move makes take places too
      const movable = Math.max(0, this.roomForNewFiles() - (need - packed));
      return refuse(EMFILE, folderMoveSentence(packed, movable));
    }
    const target = this.ensureDirs(fb.levels);
    if (isError(target)) return target;

    if (fa.p === null && fa.kind === "file") {
      // a bundle file: a copy at the target, then a whiteout at the source
      const b = fa.b!;
      const made = this.createNode(
        target,
        newName,
        T_FILE,
        false,
        b.data,
        b.mtime,
        fb.w,
        b.own ? b.ctime : null,
      );
      if (isError(made)) return made;
      const parent = this.ensureDirs(fa.levels);
      if (isError(parent)) return parent;
      const w = this.createNode(parent, fa.name, T_WHITEOUT, false, null, null, null);
      return isError(w) ? w : undefined;
    }
    let node = fa.p;
    if (node === null) {
      const parent = this.ensureDirs(fa.levels);
      if (isError(parent)) return parent;
      const made = this.createNode(
        parent,
        fa.name,
        T_DIR,
        false,
        null,
        fa.b!.mtime,
        null,
        fa.b!.own ? fa.b!.ctime : null,
      );
      if (isError(made)) return made;
      node = made;
    }
    if (fa.b !== null && node.type === T_DIR) {
      const r = this.materialize({
        p: node,
        b: fa.b.folder && !node.opaque ? fa.b : null,
        name: node.name,
      });
      if (r !== undefined) return r;
    }
    return this.move(node, target, newName, fb.w, fa.b !== null);
  }

  /** Moves a player entry: a whiteout left behind first, then the header, then a replaced whiteout freed. */
  private move(
    node: PNode,
    target: PNode,
    name: ByteString,
    replaces: PNode | null,
    leaveWhiteout: boolean,
  ): undefined | StorageError {
    const oldParent = node.parent!;
    const oldName = node.name;
    let whiteout: { slot: Slot; uid: number } | null = null;
    if (leaveWhiteout) {
      const slot = this.takeSlot();
      if (isError(slot)) return slot;
      const uid = this.newUid();
      const t = this.now();
      try {
        if (slot.file.size() !== HEADER) slot.file.truncate(HEADER);
        this.writeHeader(slot, T_WHITEOUT, false, uid, oldParent.uid, t, t, oldName);
      } catch (err) {
        return this.thrown(this.giveBack(slot, uid, err), `moving ${oldName}`);
      }
      whiteout = { slot, uid };
    }
    const opaque = node.type === T_DIR && (node.opaque || replaces !== null || leaveWhiteout);
    try {
      this.writeHeader(
        node.slot!,
        node.type,
        opaque,
        node.uid,
        target.uid,
        node.ctime,
        node.mtime,
        name,
      );
    } catch (err) {
      return this.thrown(err, `moving ${oldName}`);
    }
    oldParent.children.delete(fold(oldName));
    if (replaces !== null) target.children.delete(fold(name));
    node.parent = target;
    node.name = name;
    node.opaque = opaque;
    target.children.set(fold(name), node);
    this.noteHidden(node);
    if (whiteout !== null) {
      const w = this.makeNode(whiteout.uid, T_WHITEOUT, oldName, oldParent, whiteout.slot);
      w.ctime = w.mtime = this.now();
      oldParent.children.set(fold(oldName), w);
      this.noteHidden(w);
    }
    if (replaces !== null) {
      replaces.parent = null;
      return this.freeNode(replaces);
    }
    return undefined;
  }

  /** A rename to the same entry (a change of case only). */
  private renameInPlace(f: Found, name: ByteString): undefined | StorageError {
    if (f.p !== null) {
      if (f.p.name === name) return undefined;
      try {
        this.writeHeader(
          f.p.slot!,
          f.p.type,
          f.p.opaque,
          f.p.uid,
          f.p.parent!.uid,
          f.p.ctime,
          f.p.mtime,
          name,
        );
      } catch (err) {
        return this.thrown(err, `renaming ${f.p.name}`);
      }
      f.p.name = name;
      return undefined;
    }
    const b = f.b!;
    if (b.name === name) return undefined;
    const parent = this.ensureDirs(f.levels);
    if (isError(parent)) return parent;
    const made = this.createNode(
      parent,
      name,
      b.folder ? T_DIR : T_FILE,
      false,
      b.folder ? null : b.data,
      b.mtime,
      null,
      b.own ? b.ctime : null,
    );
    return isError(made) ? made : undefined;
  }

  fullPath(path: ByteString): ByteString | StorageError {
    const parsed = this.parse(path);
    if (isError(parsed)) return parsed;
    const segs: ByteString[] = [];
    let level: Level | null = this.rootLevel();
    for (const s of parsed.segs) {
      if (level === null) {
        segs.push(s);
        continue;
      }
      const c = this.child(level, s);
      if (c.p !== null) {
        segs.push(c.p.name);
        level =
          c.p.type === T_DIR
            ? { p: c.p, b: c.b?.folder && !c.p.opaque ? c.b : null, name: c.p.name }
            : null;
      } else if (c.w === null && c.b !== null) {
        segs.push(c.b.name);
        level = c.b.folder ? { p: null, b: c.b, name: c.b.name } : null;
      } else {
        segs.push(s);
        level = null;
      }
    }
    let out = joinPath(segs, parsed.trailingSep);
    if (parsed.stream !== null) out += ":" + parsed.stream;
    return out;
  }

  // ---- whole files ----

  readFile(path: ByteString, options: WholeFileOptions = {}): Uint8Array | StorageError {
    const id = this.open(path, options.text ? "r" : "rb");
    if (isError(id)) return id;
    try {
      const o = this.opens.get(id)!;
      const size = this.sizeOf(o.target);
      const buf = new Uint8Array(size);
      let n = 0;
      for (;;) {
        const got = this.read(id, buf.subarray(n));
        if (isError(got)) return got;
        if (got === 0) break;
        n += got;
        if (n === buf.length) break;
      }
      return buf.subarray(0, n);
    } finally {
      this.close(id);
    }
  }

  writeFile(
    path: ByteString,
    data: Uint8Array,
    options: WholeFileOptions = {},
  ): undefined | StorageError {
    if (!options.append) {
      const r = this.save(path, options.text ? encodeText(data) : data);
      if (r !== IN_PLACE) {
        this.flushRecord();
        return r;
      }
    }
    const mode = (options.append ? "a" : "w") + (options.text ? "t" : "b");
    const id = this.open(path, mode);
    if (isError(id)) return id;
    const w = this.write(id, data);
    const c = this.close(id);
    if (isError(w)) return w;
    return c;
  }

  /**
   * A whole file replaced so that a kill leaves its old bytes or its new
   * ones, never an empty or partial file. `bytes` are what goes on disk
   * (text mode already encoded). IN_PLACE where the path is not a plain
   * file name (a stream, a device) or the file must be written in place
   * (`saveCopy`).
   *
   * A file not yet the player's (a new name, a deletion mark, or a file
   * that came with the client) is made in one creation: the bytes into the
   * slot first, its header last, so a kill leaves nothing (or the mark, or
   * the client's file) or the whole new file. A file the client shipped
   * that is open for reading moves its handles over only when copied up as
   * `open` does it, so that case is written in place.
   */
  private save(path: ByteString, bytes: Uint8Array): undefined | StorageError | typeof IN_PLACE {
    const parsed = this.parse(path);
    if (isError(parsed) || parsed.device !== null || parsed.stream !== null) return IN_PLACE;
    if (parsed.trailingSep) return IN_PLACE;
    const f = this.find(parsed.segs);
    if (isError(f) || f.root || f.kind === "folder") return IN_PLACE;
    if (f.p !== null) return this.saveCopy(f.p, bytes);
    const shipped = f.kind === "file" ? f.b : null;
    if (shipped !== null && (shipped.opens > 0 || lockHeld(shipped.lock))) return IN_PLACE;
    this.recordChange(this.canonical(f));
    const parent = this.ensureDirs(f.levels);
    if (isError(parent)) return parent;
    const mark = f.w;
    // Over a deletion mark the file is made in a spare slot of its own and
    // the mark freed after, so that a creation that fails leaves the mark
    // as it was; a kill between the two leaves a file beside a mark of one
    // name, and the start frees the mark. Only where no spare slot can be
    // taken is the mark's slot made into the file; there a creation whose
    // header landed while its flush failed, with nothing writable after it,
    // cannot be undone, and the file the caller is told was not made is
    // there, whole, at the next start.
    const reuse = mark !== null && !this.quietRoom(1) ? mark : null;
    const created = shipped !== null && shipped.own ? shipped.ctime : null;
    const made = this.createNode(parent, f.name, T_FILE, false, bytes, null, reuse, created);
    if (isError(made)) return made;
    if (mark !== null && reuse === null) {
      this.freeChildren(mark);
      if (this.freeNode(mark) !== undefined) {
        // still on disk beside the file: the next start frees it
        this.untouched.add(mark.slot!);
      }
    }
    if (shipped !== null) {
      made.lock = shipped.lock;
      shipped.lock = null;
    }
    this.touched(made);
    this.wrote();
    return undefined;
  }

  /**
   * Before a save's new bytes can show: where the record holds the file at
   * `segs` as a copy of the client's that nobody has written, it says
   * otherwise on disk first. A record that says changed while the bytes
   * are still the client's is the safe side; the other way round, a kill
   * would leave an edited file counted as the client's, with no restore
   * offered. During an import the record is written here only where its
   * file exists, rewritten in place, which takes no spare file and no place
   * the import counted on; making the file is left to the end of the
   * import. That is safe: with no record file on disk the next start knows
   * nothing of the copy, and its sweep notes every default the player's
   * layer hides as changed.
   */
  private recordChange(segs: readonly ByteString[]): void {
    if (this.readOnly) return;
    const key = this.keyOf(segs);
    const e = this.defaults.get(key);
    if (e === undefined || !e.pristine) return;
    this.defaults.set(key, { ...e, pristine: false });
    this.recordDirty = true;
    if (this.holdRecord > 0) {
      const f = this.find(RECORD_SEGS);
      if (isError(f) || f.p === null || f.p.type !== T_FILE) return;
    }
    this.flushRecord(true);
  }

  /**
   * Replaces one of the player's files with a copy: the bytes into a spare
   * slot, flushed; then that slot's header, the same entry (uid, folder,
   * name, created) with a modified time later than the old header's, even
   * where the clock went back; then the node points at the new slot and
   * the old slot is freed as a removed file's is (free header, then its
   * data dropped). Before the new header lands a kill leaves the old file
   * (the spare's data is dropped at start); after it, the start finds two
   * copies of one entry and keeps the later. Streams stay with the file,
   * whose uid is unchanged. Not counted against the budget: the file holds
   * one entry before and after, and the spare file was held already.
   *
   * Written in place instead (IN_PLACE), as `open` with "w" writes it,
   * where a handle is open on the file or SQLite holds a lock on it (the
   * handles read and write the slot they have), where no spare file is
   * ready beyond those SQLite's places keep (spares are made only between
   * runs), and where the quota has no room for the copy beside the old
   * bytes (the spare is given back clean first). The in-place write
   * empties the file and writes it again, so a kill in between loses it,
   * but a save refused there would lose the new bytes for certain, while
   * the in-place window is short and needs the old bytes' room only.
   */
  private saveCopy(node: PNode, bytes: Uint8Array): undefined | StorageError | typeof IN_PLACE {
    if (node.opens > 0 || lockHeld(node.lock)) return IN_PLACE;
    const b = this.limits();
    if (this.free.length <= (b === null ? 0 : this.sqliteFree(b))) {
      this.scheduleTopUp();
      return IN_PLACE;
    }
    const slot = this.free.pop()!;
    // the pool is topped up once the old slot is back in it, or a spare
    // file would be made for every save
    try {
      return this.copyInto(node, slot, bytes);
    } finally {
      this.scheduleTopUp();
    }
  }

  /** `saveCopy` with the spare slot taken. */
  private copyInto(
    node: PNode,
    slot: Slot,
    bytes: Uint8Array,
  ): undefined | StorageError | typeof IN_PLACE {
    this.recordChange(this.segsOf(node));
    this.touched(node);
    try {
      if (slot.file.size() !== HEADER) slot.file.truncate(HEADER);
      if (bytes.length > 0) slot.file.write(bytes, HEADER);
      slot.file.flush();
    } catch (err) {
      // the spare's header is still free: only its data is dropped
      let clean = true;
      try {
        if (slot.file.size() !== HEADER) slot.file.truncate(HEADER);
      } catch {
        clean = false;
      }
      if (clean) this.free.push(slot);
      else this.untouched.add(slot);
      if (isQuotaThrown(err)) return IN_PLACE;
      return this.thrown(err, `saving ${node.name}`);
    }
    const old = node.slot!;
    const mtime = Math.max(this.now(), node.mtime + 1);
    try {
      this.writeHeader(
        slot,
        T_FILE,
        false,
        node.uid,
        node.parent!.uid,
        node.ctime,
        mtime,
        node.name,
      );
    } catch (err) {
      // The new header may be on disk (a write that landed and a flush
      // that failed): the spare is wiped, so that the disk holds the old
      // file, as the caller is told. Where that fails too, a later start
      // finds both copies and keeps the new one.
      if (this.wipe(slot)) this.free.push(slot);
      else this.untouched.add(slot);
      return this.thrown(err, `saving ${node.name}`);
    }
    node.slot = slot;
    node.size = bytes.length;
    node.mtime = mtime;
    this.wrote();
    try {
      this.writeHeader(old, T_FREE, false, 0, 0, 0, 0, "");
    } catch {
      // The old copy must not stay on disk: a later delete, rename or older
      // modified time of the file would let it win at the next start. Cut
      // to nothing, the slot is a spare at the next start.
      try {
        old.file.truncate(0);
        this.free.push(old);
        return undefined;
      } catch {
        // Both copies stay on disk, and the old slot is not used again in
        // this session. The next start keeps the copy with the later
        // modified time while the file keeps its name and folder; if the
        // file is deleted, renamed or moved, or given an older modified time
        // by an import, the old copy comes back at the next start.
        this.untouched.add(old);
        return undefined;
      }
    }
    try {
      old.file.truncate(HEADER);
    } catch {
      // free on disk already: the data left is dropped later
    }
    this.free.push(old);
    return undefined;
  }

  // ---- SQLite ----

  private lockOf(t: Target): LockState | null {
    if (t.kind === "null") return null;
    const holder = t.kind === "memory" ? t : t.node;
    if (holder.lock === null) {
      holder.lock = { shared: new Set(), reserved: 0, pending: 0, exclusive: 0 };
    }
    return holder.lock;
  }

  private unlockTo(o: Open, level: SqliteLockLevel): void {
    const L = this.lockOf(o.target);
    if (L === null) return;
    const id = o.id;
    if (level < 4 && L.exclusive === id) L.exclusive = 0;
    if (level < 3 && L.pending === id) L.pending = 0;
    if (level < 2 && L.reserved === id) L.reserved = 0;
    if (level < 1) L.shared.delete(id);
    if (o.lock > level) o.lock = level;
  }

  private makeSqlite(): SqliteFiles {
    const withOpen = <T>(file: FileId, fn: (o: Open) => T | StorageError): T | StorageError => {
      const o = this.get(file);
      return isError(o) ? o : fn(o);
    };
    return {
      open: (path: ByteString | null, flags: SqliteOpenFlags) => {
        const r = this.sqliteOpen(path, flags);
        this.flushRecord();
        return r;
      },
      read: (file, into, offset) => withOpen(file, (o) => this.readAt(o.target, into, offset)),
      write: (file, data, offset) =>
        withOpen(file, (o) => {
          if (!o.canWrite) return fail(EBADF, "database opened read-only");
          return this.writeAt(o, data, offset);
        }),
      truncate: (file, size) => this.truncate(file, size),
      sync: (file) => this.flush(file),
      size: (file) => withOpen(file, (o) => this.sizeOf(o.target)),
      lock: (file, level) => withOpen(file, (o) => this.lockTo(o, level)),
      unlock: (file, level) =>
        withOpen(file, (o) => {
          this.unlockTo(o, level);
          return undefined;
        }),
      checkReservedLock: (file) =>
        withOpen(file, (o) => {
          const L = this.lockOf(o.target);
          return L !== null && (L.reserved !== 0 || L.pending !== 0 || L.exclusive !== 0);
        }),
      close: (file) => this.close(file),
      delete: (path) => this.remove(path),
      access: (path, check) => {
        const s = this.stat(path);
        if (isError(s) || s.kind !== "file") return false;
        return check === "exists" ? s.size > 0 : true;
      },
      fullPathname: (path) => this.fullPath(path),
      identity: (file) =>
        withOpen(file, (o) => {
          const t = o.target;
          if (t.kind === "player") return t.node.uid;
          if (t.kind === "bundle") return t.node.id;
          return t.kind === "memory" ? t.id : 0;
        }),
    };
  }

  private sqliteOpen(path: ByteString | null, flags: SqliteOpenFlags): FileId | StorageError {
    const m: Mode = {
      read: true,
      write: flags.readWrite,
      create: flags.create,
      truncate: false,
      append: false,
      text: false,
      exclusive: flags.exclusive,
      deleteOnClose: flags.deleteOnClose,
    };
    if (path === null) {
      const id = -1e15 - this.nextMemId++;
      return this.addOpen({ kind: "memory", mem: new MemFile(), lock: null, id }, m);
    }
    const parsed = this.parse(path);
    if (isError(parsed)) return parsed;
    if (parsed.device !== null) return fail(EACCES, `${path} is a device`);
    const f = this.find(parsed.segs);
    if (isError(f)) return f;
    if (parsed.stream !== null) return this.openStream(f, parsed.stream, m);
    if (f.kind === "folder") return fail(EACCES, `${path} is a folder`);
    if (f.kind === null && !m.create) return fail(ENOENT, `${path} not found`);
    if (f.kind !== null && m.create && m.exclusive) return fail(EEXIST, `${path} exists`);
    if (!m.write && f.p === null && f.b !== null) {
      return this.addOpen({ kind: "bundle", node: f.b }, m);
    }
    // SQLite's journal, write-ahead log and super-journal take places of
    // their own, so that a database still commits with the budget reached.
    const node = m.write ? this.fileForWriting(f, true, isSqliteOwnName(f.name)) : f.p!;
    if (isError(node)) return node;
    if (m.write) this.touched(node);
    return this.addOpen({ kind: "player", node }, m);
  }

  /** SQLite's lock rules, across every connection in the worker. */
  private lockTo(o: Open, level: SqliteLockLevel): boolean {
    const L = this.lockOf(o.target);
    if (L === null || o.lock >= level) return true;
    const id = o.id;
    const other = (h: number) => h !== 0 && h !== id;
    if (level === 1) {
      if (other(L.pending) || other(L.exclusive)) return false;
      L.shared.add(id);
      o.lock = 1;
      return true;
    }
    if (level === 2) {
      if (other(L.reserved) || other(L.pending) || other(L.exclusive)) return false;
      L.reserved = id;
      o.lock = 2;
      return true;
    }
    if (other(L.reserved) && o.lock < 2) return false;
    if (other(L.pending) || other(L.exclusive)) return false;
    L.pending = id;
    for (const s of L.shared) {
      if (s !== id) {
        o.lock = 3;
        return false;
      }
    }
    L.exclusive = id;
    o.lock = 4;
    return true;
  }

  // ---- the files that came with the client ----
  //
  // A default file is a file of the bundle. Where the player's layer hides
  // one (a copy, a deletion mark, or a folder above it removed or renamed),
  // the record (defaults.ts) keeps what the default was then. The store
  // notes an entry when a copy or a mark is made over a default file,
  // whoever makes it; a default hidden by a folder above is noted by the
  // next start's sweep. Writing the record never fails the change that
  // caused it: a record that cannot be written now is written at the next
  // change or the next start, and a record lost or damaged is rebuilt by
  // the sweep, which then has only the current bundle to go by.

  /** The bundle's folders from the root down `segs`; shorter where one is missing or a file. */
  private bundleChain(segs: readonly ByteString[]): BNode[] {
    const chain: BNode[] = [this.broot];
    for (const seg of segs) {
      const last = chain[chain.length - 1]!;
      const next = last.children?.get(fold(seg));
      if (next === undefined || next.own) break;
      chain.push(next);
      if (!next.folder) break;
    }
    return chain;
  }

  /** The bundle's file at `segs`, whatever the player's layer does there; null when none. */
  private bundleFileAt(segs: readonly ByteString[]): BNode | null {
    if (segs.length === 0) return null;
    const chain = this.bundleChain(segs);
    const b = chain[chain.length - 1]!;
    return chain.length === segs.length + 1 && !b.folder ? b : null;
  }

  /** The record's key for a path: its full path, folded. */
  private keyOf(segs: readonly ByteString[]): ByteString {
    return fold(joinPath(segs, false));
  }

  /** The names from the root to a player entry that is not a stream. */
  private segsOf(node: PNode): ByteString[] {
    const segs: ByteString[] = [];
    for (let q: PNode | null = node; q !== null && q !== this.proot; q = q.parent) {
      segs.unshift(q.name);
    }
    return segs;
  }

  /** What a default was: its size and hash, `pristine` as given. */
  private startOf(b: BNode, pristine: boolean): DefaultStart {
    const data = b.data ?? new Uint8Array(0);
    return { size: data.length, hash: hash64(data), pristine };
  }

  /**
   * A player entry was just made at `node`'s path (not a stream): where it
   * hides a default file that has no entry yet, the entry is noted with
   * what the default is now.
   */
  private noteHidden(node: PNode): void {
    if (this.readOnly || node.parent === null || node.parent.type !== T_DIR) return;
    const segs = this.segsOf(node);
    const b = this.bundleFileAt(segs);
    if (b === null) return;
    const key = this.keyOf(segs);
    if (this.defaults.has(key)) return;
    this.defaults.set(key, this.startOf(b, false));
    this.recordDirty = true;
  }

  /**
   * A player file is about to be written, truncated, removed or renamed:
   * a copy the store made of a default stops counting as the default.
   */
  private touched(node: PNode): void {
    if (this.readOnly || node.type !== T_FILE || node.parent?.type !== T_DIR) return;
    const key = this.keyOf(this.segsOf(node));
    const e = this.defaults.get(key);
    if (e === undefined || !e.pristine) return;
    this.defaults.set(key, { ...e, pristine: false });
    this.recordDirty = true;
  }

  /** The record as the store holds it now (folded full paths). */
  defaultsRecord(): ReadonlyMap<ByteString, DefaultStart> {
    return new Map(this.defaults);
  }

  /** Writes the record if it changed; never fails the caller. */
  private flushRecord(evenInImport = false): void {
    if (!this.recordDirty || this.savingRecord || this.readOnly || this.closed) return;
    if (this.holdRecord > 0 && !evenInImport) return;
    this.savingRecord = true;
    try {
      if (this.withMode("entry", () => this.writeRecord())) this.recordDirty = false;
    } catch {
      // kept dirty: tried again at the next change and the next start
    } finally {
      this.savingRecord = false;
    }
  }

  /**
   * Writes the record's file. An existing file is overwritten in place in
   * one write, padded with spaces to its old length, then cut to the new
   * length: a kill between the two leaves the new record followed by
   * spaces, which is still the same JSON. A new file is made with its data
   * before its header, as every new file is. Making it (and its folders)
   * is done only where the budget and the spare files allow without a
   * refusal: otherwise false, and nothing is logged.
   */
  private writeRecord(): boolean {
    const data = latin1(encodeRecord(this.defaults));
    const f = this.find(RECORD_SEGS);
    if (!isError(f) && f.p !== null) {
      const node = f.p;
      if (node.type !== T_FILE) return false;
      const old = node.size;
      let out = data;
      if (old > data.length) {
        out = new Uint8Array(old).fill(0x20);
        out.set(data);
      }
      node.slot!.file.write(out, HEADER);
      node.size = Math.max(old, out.length);
      if (out.length > data.length) {
        node.slot!.file.truncate(HEADER + data.length);
        node.size = data.length;
      }
      node.mtime = this.now();
      this.writeNodeHeader(node, node.parent!.uid);
      this.wrote();
      return true;
    }
    // what would be made: a player folder for each level without one, and the file
    let need = 0;
    for (let i = 1; i < RECORD_SEGS.length; i++) {
      const up = this.find(RECORD_SEGS.slice(0, i));
      if (isError(up)) {
        need += RECORD_SEGS.length - i;
        break;
      }
      if (up.kind === "file") return false;
      if (up.p === null) need++;
    }
    if (isError(f) || f.w === null) need++;
    const b = this.limits();
    if (b !== null && this.ownEntries() + need > b.files) return false;
    if (this.free.length < need + (b === null ? 0 : this.sqliteFree(b))) {
      this.scheduleTopUp();
      return false;
    }
    if (this.mkdirs(RECORD_SEGS.slice(0, -1)) !== undefined) return false;
    const at = this.find(RECORD_SEGS);
    if (isError(at) || at.kind !== null) return false;
    const parent = this.ensureDirs(at.levels);
    if (isError(parent)) return false;
    const made = this.createNode(parent, at.name, T_FILE, false, data, null, at.w);
    if (isError(made)) return false;
    this.wrote();
    return true;
  }

  /** Reads the record at start. A record missing, unreadable or not one this code wrote is rebuilt. */
  private loadRecord(): void {
    const f = this.find(RECORD_SEGS);
    if (isError(f) || f.p === null || f.p.type !== T_FILE) return;
    const data = this.readNode(f.p);
    const got = isError(data) ? null : decodeRecord(byteString(data));
    if (got === null) {
      this.recordDirty = true;
      return;
    }
    for (const [k, v] of got) this.defaults.set(k, v);
  }

  /**
   * Calls `visit` for every file of the bundle under `start` (the bundle's
   * names from the root), with how the merged view stands at its path.
   * Walks the bundle and the player's layer side by side; reads no bytes.
   */
  private eachDefault(
    start: readonly ByteString[],
    visit: (b: BNode, segs: ByteString[], state: DefaultState, p: PNode | null) => void,
  ): void {
    // b: the bundle's folder; p: the player's folder at the same path (merged
    // or not); served: the bundle's folder is part of the merged view;
    // blocked: a file of the player's stands where a folder above should be
    const walk = (
      b: BNode,
      p: PNode | null,
      served: boolean,
      blocked: boolean,
      segs: ByteString[],
    ) => {
      for (const bc of b.children!.values()) {
        // the player's own entries from the pack are no files of the bundle
        if (bc.own) continue;
        const pc = p?.children.get(fold(bc.name)) ?? null;
        const real = pc !== null && pc.type !== T_WHITEOUT ? pc : null;
        const here = [...segs, bc.name];
        if (!bc.folder) {
          const state: DefaultState = blocked
            ? "blocked"
            : real !== null
              ? "player"
              : served && pc === null
                ? "bundle"
                : "gone";
          visit(bc, here, state, real);
        } else if (real !== null) {
          if (real.type === T_DIR) walk(bc, real, served && !real.opaque, blocked, here);
          else walk(bc, null, false, true, here);
        } else {
          walk(bc, null, served && pc === null, blocked, here);
        }
      }
    };
    let b = this.broot;
    let p: PNode | null = this.proot;
    let served = true;
    let blocked = false;
    const segs: ByteString[] = [];
    for (const seg of start) {
      const bc = b.children?.get(fold(seg));
      if (bc === undefined || bc.own) return;
      if (!bc.folder) return;
      const pc: PNode | null = p?.children.get(fold(seg)) ?? null;
      const real: PNode | null = pc !== null && pc.type !== T_WHITEOUT ? pc : null;
      if (real !== null && real.type === T_DIR) {
        served = served && !real.opaque;
        p = real;
      } else {
        if (real !== null) blocked = true;
        served = served && pc === null;
        p = null;
      }
      b = bc;
      segs.push(bc.name);
    }
    walk(b, p, served, blocked, segs);
  }

  /**
   * At start: every default the merged view does not serve from the bundle
   * gets an entry where it has none. What it was when it was hidden is not
   * known any more, so the entry holds the current bundle's file: the best
   * guess, right whenever the bundle has not changed since. Entries whose
   * path no longer hides a default (restored, or the bundle no longer has
   * it) are dropped, and a pristine mark is dropped where no file of the
   * player's stands at its path. The file is written only when something
   * changed.
   */
  private sweep(): void {
    const hidden = new Set<ByteString>();
    this.eachDefault([], (b, segs, state, p) => {
      if (state === "bundle") return;
      const key = this.keyOf(segs);
      hidden.add(key);
      const e = this.defaults.get(key);
      if (e === undefined) {
        this.defaults.set(key, this.startOf(b, false));
        this.recordDirty = true;
      } else if (e.pristine && (p === null || p.type !== T_FILE)) {
        this.defaults.set(key, { ...e, pristine: false });
        this.recordDirty = true;
      }
    });
    for (const key of [...this.defaults.keys()]) {
      if (!hidden.has(key)) {
        this.defaults.delete(key);
        this.recordDirty = true;
      }
    }
  }

  /**
   * Whether `need` new entries may be made now without a refusal: the
   * budget of a browser that limits open files, then the spare files.
   */
  private quietRoom(need: number): boolean {
    const b = this.limits();
    if (b !== null && this.ownEntries() + need > b.files) return false;
    return this.free.length >= need + (b === null ? 0 : this.sqliteFree(b));
  }

  /**
   * At start, in a normal session: every default marked `keep` that the
   * merged view still serves from the bundle is copied into the player's
   * layer, with the default's modified time, marked pristine. The record
   * is written first, so that a kill after a copy never leaves it looking
   * changed; a kill before the copy leaves an entry the next sweep drops
   * (its path still shows the bundle's file), and that start copies again.
   * A copy the budget, the spare files or the quota refuse is skipped,
   * said once in the engine's log, and tried again at the next start.
   */
  private async seedKeeps(): Promise<void> {
    const wanted: Array<{ b: BNode; segs: ByteString[] }> = [];
    this.eachDefault([], (b, segs, state) => {
      if (b.keep && state === "bundle") wanted.push({ b, segs });
    });
    if (wanted.length === 0) return;
    for (const w of wanted) {
      this.defaults.set(this.keyOf(w.segs), this.startOf(w.b, true));
    }
    this.recordDirty = true;
    this.flushRecord();
    let skipped = 0;
    if (this.recordDirty) {
      // the record could not be written: no copy is made without it
      for (const w of wanted) this.defaults.delete(this.keyOf(w.segs));
      skipped = wanted.length;
    } else {
      for (const w of wanted) {
        if (!(await this.copyDefault(w.segs, w.b))) {
          this.defaults.delete(this.keyOf(w.segs));
          this.recordDirty = true;
          skipped++;
        }
      }
    }
    if (skipped > 0) {
      this.log(
        `${skipped} of the client's files that are kept as the player's own could not be ` +
          "copied into the player's files (no room for them now); WebMUSH tries again at the " +
          "next start",
      );
    }
  }

  /** Copies a default served from the bundle into the player's layer; false when refused. */
  private async copyDefault(segs: readonly ByteString[], b: BNode): Promise<boolean> {
    const f = this.find(segs);
    if (isError(f) || f.p !== null || f.w !== null || f.b !== b) return false;
    const need = f.levels.filter((l) => l.p === null).length + 1;
    if (!this.quietRoom(need)) {
      const lim = this.limits();
      if (lim !== null && this.ownEntries() + need > lim.files) return false;
      const r = await this.prepare(need);
      if (r !== undefined || !this.quietRoom(need)) return false;
    }
    const parent = this.ensureDirs(f.levels);
    if (isError(parent)) return false;
    const made = this.createNode(parent, b.name, T_FILE, false, b.data, b.mtime, null);
    return !isError(made);
  }

  deletedDefaults(folder: ByteString): DeletedDefault[] | StorageError {
    const parsed = this.parse(folder);
    if (isError(parsed)) return parsed;
    if (parsed.device !== null || parsed.stream !== null) {
      return fail(ENOENT, `${folder} is not a folder`);
    }
    const out: DeletedDefault[] = [];
    this.eachDefault(parsed.segs, (b, segs, state) => {
      if (state !== "gone") return;
      out.push({ path: joinPath(segs, false), size: b.data?.length ?? 0, modifiedMs: b.mtime });
    });
    return out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  }

  restoreDefault(path: ByteString): undefined | StorageError {
    const r = this.restorePath(path);
    this.flushRecord();
    return r;
  }

  // Crash safety of a restore, by case (a kill can stop it between any two
  // backend calls):
  //
  //   a mark over the default    one header write (the mark freed): before
  //                              it the file is deleted, after it the
  //                              default shows
  //   a copy over the default    its streams are freed first, then its
  //                              header: a kill leaves the copy (perhaps
  //                              without its streams) or the default
  //   hidden by a folder above   the record first (an entry marked
  //                              pristine), then each missing folder (one
  //                              header each), then a player file there
  //                              freed, then the copy made (data, then its
  //                              header): a kill leaves the file as it was,
  //                              or empty folders with the file deleted
  //                              (listed as deleted, to be restored again),
  //                              or the copy whole; the next sweep makes
  //                              the record right
  private restorePath(path: ByteString): undefined | StorageError {
    const parsed = this.parse(path);
    if (isError(parsed)) return parsed;
    if (parsed.device !== null || parsed.stream !== null) {
      return fail(ENOENT, `${path} names a device or a stream`);
    }
    const segs = parsed.segs;
    const b = this.bundleFileAt(segs);
    if (b === null) return fail(ENOENT, `${path} did not come with the client`);
    const chain = this.bundleChain(segs);
    const names = chain.slice(1).map((n) => n.name);
    const key = this.keyOf(names);
    const levels = this.walk(names, names.length - 1);
    const visible = !isError(levels) && levels.every((l, i) => l.b === chain[i]);
    if (visible) {
      const c = this.child(levels[levels.length - 1]!, b.name);
      if (c.p === null && c.w === null) {
        // already the default
        if (this.defaults.delete(key)) this.recordDirty = true;
        return undefined;
      }
      if (c.p !== null) {
        if (c.p.type !== T_FILE) return fail(EEXIST, `a folder stands at ${path}`);
        if (this.openUnder(c.p, null)) return fail(EACCES, `${path} is open`);
        const r = this.freeChildren(c.p);
        if (r !== undefined) return r;
        const freed = this.freeNode(c.p);
        if (freed !== undefined) return freed;
      } else {
        const freed = this.freeNode(c.w!);
        if (freed !== undefined) return freed;
      }
      if (this.defaults.delete(key)) this.recordDirty = true;
      return undefined;
    }
    // Hidden by a folder above: what stands along the path is checked
    // before anything is written.
    let level = this.rootLevel();
    let need = 0;
    for (let i = 0; i < names.length - 1; i++) {
      const c = this.child(level, names[i]!);
      if (c.p !== null) {
        if (c.p.type !== T_DIR) return fail(EEXIST, `a file stands at ${names[i]}`);
        const bf = c.b !== null && c.b.folder && !c.p.opaque ? c.b : null;
        level = { p: c.p, b: bf, name: c.p.name };
      } else {
        // a folder made over a mark takes the mark's place
        if (c.w === null) need++;
        level =
          c.w === null && c.b !== null && c.b.folder
            ? { p: null, b: c.b, name: c.b.name }
            : { p: null, b: null, name: names[i]! };
      }
    }
    const last = this.child(level, b.name);
    if (last.p !== null) {
      if (last.p.type !== T_FILE) return fail(EEXIST, `a folder stands at ${path}`);
      if (this.openUnder(last.p, null)) return fail(EACCES, `${path} is open`);
    } else if (last.w === null) {
      need++;
    }
    const room = this.room(need);
    if (room !== undefined) return room;
    const before = this.defaults.get(key);
    this.defaults.set(key, this.startOf(b, true));
    this.recordDirty = true;
    this.flushRecord();
    const undo = (e: StorageError): StorageError => {
      if (before === undefined) this.defaults.delete(key);
      else this.defaults.set(key, { ...before, pristine: false });
      this.recordDirty = true;
      return e;
    };
    const mk = this.mkdirs(names.slice(0, -1));
    if (mk !== undefined) return undo(mk);
    const f = this.find(names);
    if (isError(f)) return undo(f);
    if (f.p !== null) {
      const r = this.freeChildren(f.p);
      if (r !== undefined) return undo(r);
      const freed = this.freeNode(f.p);
      if (freed !== undefined) return undo(freed);
    }
    const parent = this.ensureDirs(f.levels);
    if (isError(parent)) return undo(parent);
    const made = this.createNode(parent, b.name, T_FILE, false, b.data, b.mtime, f.w);
    if (isError(made)) return undo(made);
    return undefined;
  }

  // ---- the pack ----

  /**
   * Whether the store keeps a pack. It does where the backend knows a limit
   * on files open at once and can hold a pack, and the platform can check
   * one.
   */
  private packsUsable(): boolean {
    return (
      this.packsWanted &&
      !this.readOnly &&
      !this.closed &&
      !this.packsOff &&
      this.backend.writePack !== undefined &&
      this.backend.readPack !== undefined &&
      this.limits() !== null &&
      (globalThis as { crypto?: { subtle?: unknown } }).crypto?.subtle !== undefined
    );
  }

  /** The lower layer's node at `segs`, whatever the player's layer does there, or null. */
  private lowerAt(segs: readonly ByteString[]): BNode | null {
    let b: BNode = this.broot;
    for (const seg of segs) {
      const next = b.children?.get(fold(seg));
      if (next === undefined) return null;
      b = next;
    }
    return b;
  }

  /** Whether a node of the lower layer is an entry of the pack or has one under it. */
  private hasOwn(b: BNode): boolean {
    if (b.own) return true;
    if (b.children === null) return false;
    for (const c of b.children.values()) if (this.hasOwn(c)) return true;
    return false;
  }

  /**
   * Whether a visible entry is the player's. It is when it is in a slot or
   * in the pack, or is a folder of the bundle's with entries of the pack
   * under it.
   */
  private players(e: { readonly p: PNode | null; readonly b: BNode | null }): boolean {
    return e.p !== null || (e.b !== null && this.hasOwn(e.b));
  }

  /** How many files of the pack are visible under a folder level. */
  private ownUnder(dir: Level): number {
    const count = (b: BNode): number => {
      if (!b.folder) return b.own ? 1 : 0;
      let n = 0;
      for (const c of b.children!.values()) n += count(c);
      return n;
    };
    let n = 0;
    for (const e of this.list(dir)) {
      if (e.p === null) n += count(e.b!);
      else if (e.p.type === T_DIR && e.b !== null && e.b.folder && !e.p.opaque) {
        n += this.ownUnder({ p: e.p, b: e.b, name: "" });
      }
    }
    return n;
  }

  /** Whether `segs` names the record of default files. */
  private isRecord(segs: readonly ByteString[]): boolean {
    return (
      segs.length === RECORD_SEGS.length && segs.every((x, i) => fold(x) === fold(RECORD_SEGS[i]!))
    );
  }

  /** Removes every pack file of `present` but `keep`. A removal that fails is left for a later start. */
  private async removePacks(present: readonly number[], keep: number | null): Promise<void> {
    if (this.readOnly) return;
    for (const g of present) {
      if (g === keep) continue;
      try {
        await this.backend.removePack?.(g);
      } catch {
        // tried again at the next start
      }
    }
  }

  /**
   * The pack `named` whole, with the length and SHA-256 the pointer holds,
   * or why not as a string. It is read without a handle first. Where that
   * does not give the pack as written, it is read once more through a
   * handle.
   */
  private async readPack(named: Pointer): Promise<Uint8Array | string> {
    const read = this.backend.readPack?.bind(this.backend);
    if (read === undefined) return "this session cannot read it";
    const attempt = async (throughHandle: boolean): Promise<Uint8Array | string> => {
      let bytes: Uint8Array | null;
      try {
        bytes = await read(named.generation, throughHandle);
      } catch (err) {
        return thrownDetail(err);
      }
      if (bytes === null) return "it is missing";
      if (bytes.length !== named.length) {
        return `it is ${bytes.length} bytes long and was written as ${named.length}`;
      }
      const hash = await sha256Hex(bytes);
      if (hash === null) return "this browser cannot check it";
      return hash === named.sha256 ? bytes : "its bytes are not the ones that were written";
    };
    const first = await attempt(false);
    if (typeof first !== "string" || this.readOnly) return first;
    return await attempt(true);
  }

  /**
   * Reads the pack the pointer names at start and puts its entries into
   * the lower layer, frees the slots its retire list names, and removes
   * pack files the pointer does not name. Returns the entries that could not
   * be placed because the bundle has something else at their path.
   *
   * A pack that cannot be read whole as it was written ends the start with
   * `PackUnreadable`. A store opened only to read its tree goes on without
   * the pack and keeps the reason (`packProblem`).
   */
  private async loadPack(
    pointers: Array<{ slot: Slot; named: Pointer | null }>,
  ): Promise<PackEntry[]> {
    let present: number[] = [];
    if (!this.readOnly) {
      try {
        present = (await this.backend.listPacks?.()) ?? [];
      } catch {
        present = [];
      }
    }
    for (const g of present) this.lastGeneration = Math.max(this.lastGeneration, g);
    // The store writes one pointer. Of several, the one that names the
    // highest generation is in use and the others are freed.
    pointers.sort((x, y) => (y.named?.generation ?? -1) - (x.named?.generation ?? -1));
    for (const other of pointers.slice(1)) {
      this.repairs.push(`slot ${other.slot.n}: a second pointer to a pack; discarded`);
      this.freePointer(other.slot);
    }
    const first = pointers[0];
    if (first === undefined) {
      await this.removePacks(present, null);
      return [];
    }
    this.pointer = first.slot;
    const unreadable = (what: string, why: string): PackEntry[] => {
      if (!this.readOnly) throw new PackUnreadable(what, why);
      this.packProblem = why;
      return [];
    };
    const named = first.named;
    if (named === null) return unreadable("the pack", "its pointer names no pack");
    this.lastGeneration = Math.max(this.lastGeneration, named.generation);
    const what = `pack ${named.generation}`;
    const bytes = await this.readPack(named);
    if (typeof bytes === "string") return unreadable(what, bytes);
    const pack = decodePack(bytes);
    if (isError(pack)) return unreadable(what, pack.detail);
    this.pack = named;
    const conflicts = this.setOwn(pack.entries);
    this.finishRetired(pack.retired);
    await this.removePacks(present, named.generation);
    return conflicts;
  }

  /**
   * Frees a slot that held a pointer. Both header copies are overwritten,
   * so that no copy of the pointer's header version stays in the slot.
   */
  private freePointer(slot: Slot): void {
    this.writeHeader(slot, T_FREE, false, 0, 0, 0, 0, "");
    this.writeHeader(slot, T_FREE, false, 0, 0, 0, 0, "");
    slot.file.truncate(HEADER);
    this.free.push(slot);
  }

  /**
   * Makes the pack's entries in the lower layer exactly `entries`. Nodes of
   * the pack that are not among them are dropped. The others are kept, so
   * that an open handle on one goes on reading it, with their bytes and
   * times as given. New ones are made, with the folders above them. Returns
   * the entries that cannot be placed, because the bundle has a file where
   * the entry needs a folder, or something of another kind at its path.
   */
  private setOwn(entries: readonly PackEntry[]): PackEntry[] {
    const want = new Map<ByteString, boolean>();
    for (const e of entries) {
      const segs = e.path.split("\\").map(fold);
      for (let i = 1; i < segs.length; i++) want.set(segs.slice(0, i).join("\\"), true);
    }
    for (const e of entries) want.set(fold(e.path), e.kind === "folder");
    const prune = (b: BNode, prefix: ByteString) => {
      for (const [key, c] of [...b.children!]) {
        const path = prefix + key;
        if (c.own && want.get(path) !== c.folder) b.children!.delete(key);
        else if (c.folder) prune(c, path + "\\");
      }
    };
    prune(this.broot, "");
    const conflicts: PackEntry[] = [];
    for (const e of entries) {
      const segs = e.path.split("\\");
      let dir: BNode | null = this.broot;
      for (let i = 0; i < segs.length - 1 && dir !== null; i++) {
        const key = fold(segs[i]!);
        let next: BNode | undefined = dir.children!.get(key);
        if (next === undefined) {
          next = ownNode(segs[i]!, null, e.modifiedMs, e.modifiedMs);
          dir.children!.set(key, next);
        }
        dir = next.folder ? next : null;
      }
      if (dir === null) {
        conflicts.push(e);
        continue;
      }
      const name = segs[segs.length - 1]!;
      const there = dir.children!.get(fold(name));
      const data = e.kind === "file" ? (e.data ?? NO_BYTES) : null;
      if (there === undefined) {
        dir.children!.set(fold(name), ownNode(name, data, e.createdMs, e.modifiedMs));
      } else if (there.own && there.folder === (data === null)) {
        there.data = data;
        there.ctime = e.createdMs;
        there.mtime = e.modifiedMs;
      } else if (there.own || !there.folder || data !== null) {
        conflicts.push(e);
      }
    }
    return conflicts;
  }

  /**
   * Frees, at start, each slot of the pack's retire list that is still
   * there as the list names it (the same uid, type and header sequence),
   * children before parents. A file's slot is freed only where the pack
   * holds the same bytes at its path, and a folder's only where it is empty
   * and the lower layer has the folder. A mark is freed as it is. The list
   * names only marks over entries of an earlier pack, and a mark left
   * behind would hide a file a newer client brings at that path.
   */
  private finishRetired(retired: readonly Retired[]): void {
    if (retired.length === 0) return;
    const bySlot = new Map<number, PNode>();
    const index = (n: PNode) => {
      for (const c of n.children.values()) {
        if (c.slot !== null) bySlot.set(c.slot.n, c);
        index(c);
      }
    };
    index(this.proot);
    for (const r of retired) {
      const node = bySlot.get(r.slot);
      if (node === undefined || node.uid !== r.uid || node.type !== r.type) continue;
      if (node.slot!.seq !== r.seq || node.children.size > 0) continue;
      if (node.type !== T_WHITEOUT) {
        const b = this.lowerAt(this.segsOf(node));
        if (b === null || b.folder !== (node.type === T_DIR)) continue;
        if (node.type === T_FILE) {
          if (!b.own || b.data!.length !== node.size) continue;
          if (!this.readOnly) {
            const held = this.readNode(node);
            if (isError(held) || !sameBytes(held, b.data!)) continue;
          }
        }
      }
      const n = node.slot!.n;
      const freed = this.freeNode(node);
      if (freed !== undefined) throw new Error(freed.detail);
      this.repairs.push(
        `slot ${n}: ${JSON.stringify(node.name)} is in the pack; its slot was freed`,
      );
    }
  }

  /** Makes spare slots until `n` are ready, whatever the budget. Throws where the backend makes none. */
  private async forceSpares(n: number): Promise<void> {
    if (this.topUp !== null) await this.topUp;
    while (this.free.length < n) this.free.push(await this.newSlot());
  }

  /** Whether the record of default files names `segs` or a file under it. */
  private recordNames(segs: readonly ByteString[]): boolean {
    const key = this.keyOf(segs);
    if (this.defaults.has(key)) return true;
    for (const k of this.defaults.keys()) if (k.startsWith(key + "\\")) return true;
    return false;
  }

  /**
   * Deals, at start, with each entry of the pack the bundle now stands in
   * the way of, because a newer client brought a file or folder to its
   * path. The entry is made in a slot, where it stands over the bundle's as
   * any file of the player's does. Nothing is made where something of the
   * player's stands at the path already or a folder above was deleted. A
   * deletion mark at the path was made over the pack's entry, not over the
   * bundle's, so it is freed and the bundle's entry shows. Where the record
   * of default files names the path, the mark was made over the bundle's
   * and stays.
   */
  private async settleConflicts(conflicts: readonly PackEntry[]): Promise<void> {
    for (const e of conflicts) {
      const segs = e.path.split("\\");
      await this.forceSpares(segs.length);
      this.exempt++;
      try {
        this.settle(e, segs);
      } finally {
        this.exempt--;
      }
    }
  }

  private settle(e: PackEntry, segs: readonly ByteString[]): void {
    const levels: Level[] = [this.rootLevel()];
    for (let i = 0; i < segs.length; i++) {
      const last = i === segs.length - 1;
      const c = this.child(levels[levels.length - 1]!, segs[i]!);
      if (c.w !== null) {
        if (last && c.b !== null && !c.b.own && !this.recordNames(segs)) {
          const n = c.w.slot!.n;
          const freed = this.freeNode(c.w);
          if (freed !== undefined) throw new Error(freed.detail);
          this.repairs.push(
            `slot ${n}: a deletion mark over ${JSON.stringify(e.path)} of the pack, where ` +
              "the client now has its own; discarded",
          );
        }
        return;
      }
      if (c.p !== null) {
        if (last || c.p.type !== T_DIR) return;
        const b = c.b !== null && c.b.folder && !c.p.opaque ? c.b : null;
        levels.push({ p: c.p, b, name: c.p.name });
        continue;
      }
      if (c.b !== null && c.b.own) return;
      if (!last && c.b !== null && c.b.folder) {
        levels.push({ p: null, b: c.b, name: c.b.name });
        continue;
      }
      const parent = this.ensureDirs(levels);
      if (isError(parent)) throw new Error(parent.detail);
      const file = last && e.kind === "file";
      const made = this.createNode(
        parent,
        segs[i]!,
        file ? T_FILE : T_DIR,
        false,
        file ? (e.data ?? null) : null,
        e.modifiedMs,
        null,
        e.createdMs,
      );
      if (isError(made)) throw new Error(made.detail);
      if (last) {
        this.repairs.push(
          `${JSON.stringify(e.path)} of the pack is where the client now has its own; ` +
            `kept as the player's in slot ${made.slot!.n}`,
        );
        return;
      }
      levels.push({ p: made, b: null, name: made.name });
    }
  }

  /** Whether a file in a slot may go into the pack, its place in the tree apart. */
  private packable(node: PNode, segs: readonly ByteString[]): boolean {
    if (node.children.size > 0 || node.opens > 0 || lockHeld(node.lock)) return false;
    if (node.sql || isSqliteOwnName(node.name) || node.size >= PACK_FILE_CEILING) return false;
    if (this.isRecord(segs)) return false;
    if (node.size < 16) return true;
    const head = new Uint8Array(16);
    try {
      node.slot!.file.read(head, HEADER);
    } catch {
      return false;
    }
    return !isSqliteDatabase(head);
  }

  /**
   * What a new pack would hold and which slots it would make unnecessary,
   * with the files `pick` chooses taken in. `pick` is asked only for a file
   * whose place allows it. That is a file with no entry of the bundle at
   * its path, and no opaque folder and no file of the lower layer above it.
   *
   * The pack's entries that the player's layer does not hide are carried
   * over, and the hidden ones left out. A deletion mark over nothing of the
   * bundle's is unnecessary once the pack leaves out what it hid. A plain
   * folder of the player's with nothing left in a slot under it goes too,
   * and the pack names it where the bundle does not have it.
   */
  private planPack(pick: (node: PNode, segs: readonly ByteString[]) => boolean): PackPlan {
    const entries: Array<PackEntry | PackSource> = [];
    const retire: Fold[] = [];
    const gone = new Set<PNode>();
    let bytes = 0;
    const take = (node: PNode) => {
      retire.push({ node, slot: node.slot!, seq: node.slot!.seq, type: node.type });
      gone.add(node);
    };
    const folder = (segs: readonly ByteString[], createdMs: number, modifiedMs: number) => {
      entries.push({ path: segs.join("\\"), kind: "folder", createdMs, modifiedMs });
    };
    const carry = (b: BNode, segs: readonly ByteString[]) => {
      if (b.folder) {
        folder(segs, b.ctime, b.mtime);
        for (const c of b.children!.values()) carry(c, [...segs, c.name]);
      } else {
        bytes += b.data!.length;
        entries.push({
          path: segs.join("\\"),
          kind: "file",
          createdMs: b.ctime,
          modifiedMs: b.mtime,
          data: b.data!,
        });
      }
    };
    const lowerOnly = (b: BNode, segs: readonly ByteString[]) => {
      if (b.own) carry(b, segs);
      else if (b.folder) for (const c of b.children!.values()) lowerOnly(c, [...segs, c.name]);
    };
    // `p` is a folder of the player's and `b` the lower layer's folder
    // merged with it, or null. `plain` says that no opaque folder and no
    // file of the lower layer stands at or above `p`.
    const walk = (p: PNode, b: BNode | null, segs: readonly ByteString[], plain: boolean) => {
      if (b !== null) {
        for (const [key, bc] of b.children!) {
          if (!p.children.has(key)) lowerOnly(bc, [...segs, bc.name]);
        }
      }
      for (const [key, pc] of p.children) {
        const bc = b?.children?.get(key) ?? null;
        const here = [...segs, pc.name];
        const bundles = bc !== null && !bc.own;
        if (pc.type === T_WHITEOUT) {
          if (plain && !bundles && pc.children.size === 0) take(pc);
          continue;
        }
        if (pc.type === T_FILE) {
          if (plain && !bundles && pick(pc, here)) {
            const node = pc;
            const size = node.size;
            const file = node.slot!.file;
            bytes += size;
            entries.push({
              path: here.join("\\"),
              kind: "file",
              createdMs: node.ctime,
              modifiedMs: node.mtime,
              size,
              fill: (into) => {
                if (file.read(into, HEADER) !== size) throw new Error(`${node.name} read short`);
              },
            });
            take(pc);
          }
          continue;
        }
        const lower = !pc.opaque && bc !== null && bc.folder ? bc : null;
        const fine = plain && !pc.opaque && (bc === null || bc.folder);
        walk(pc, lower, here, fine);
        let empty = true;
        for (const c of pc.children.values()) if (!gone.has(c)) empty = false;
        if (fine && empty) {
          if (!bundles) folder(here, pc.ctime, pc.mtime);
          take(pc);
        } else if (lower !== null && lower.own) {
          folder(here, lower.ctime, lower.mtime);
        }
      }
    };
    walk(this.proot, this.broot, [], true);
    return { entries, retire, bytes };
  }

  /**
   * The plan that brings the player's entries down to `target` by taking in
   * the files changed longest ago first, within the pack's cap beside
   * `extraBytes` an import adds. It takes as few of them as reach the
   * target, or all of them where that is not enough.
   */
  private planFor(target: number, extraBytes: number): PackPlan {
    const candidates: PNode[] = [];
    const base = this.planPack((node, segs) => {
      if (this.packable(node, segs)) candidates.push(node);
      return false;
    });
    const after = (plan: PackPlan) => this.ownEntries() - plan.retire.length;
    if (after(base) <= target) return base;
    candidates.sort((x, y) => x.mtime - y.mtime || x.uid - y.uid);
    const fit: PNode[] = [];
    let bytes = base.bytes + extraBytes;
    for (const c of candidates) {
      if (bytes + c.size > PACK_CAP) continue;
      bytes += c.size;
      fit.push(c);
    }
    if (fit.length === 0) return base;
    const planOf = (k: number) => {
      const chosen = new Set(fit.slice(0, k));
      return this.planPack((node) => chosen.has(node));
    };
    let hi = fit.length;
    let best = planOf(hi);
    if (after(best) > target) return best;
    let lo = 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const plan = planOf(mid);
      if (after(plan) <= target) {
        hi = mid;
        best = plan;
      } else {
        lo = mid + 1;
      }
    }
    return best;
  }

  /** Whether every slot a plan makes unnecessary is as it was when the plan was made. */
  private stillTrue(plan: PackPlan): boolean {
    const gone = new Set(plan.retire.map((f) => f.node));
    for (const f of plan.retire) {
      const n = f.node;
      if (n.gone || n.slot !== f.slot || f.slot.seq !== f.seq || n.type !== f.type) return false;
      if (n.opens > 0 || lockHeld(n.lock)) return false;
      for (const c of n.children.values()) if (!gone.has(c)) return false;
    }
    return true;
  }

  /**
   * Writes a folder as plain where it is marked opaque over nothing. The
   * lower layer has no folder at its path then, so the mark hides nothing
   * and only keeps what is under the folder out of the pack.
   */
  private plainFolders(): void {
    const walk = (p: PNode, b: BNode | null) => {
      for (const [key, c] of p.children) {
        if (c.type !== T_DIR) continue;
        const bc = b?.children?.get(key) ?? null;
        if (c.opaque && (bc === null || !bc.folder)) {
          try {
            this.writeHeader(c.slot!, T_DIR, false, c.uid, p.uid, c.ctime, c.mtime, c.name);
            c.opaque = false;
          } catch {
            this.writeBack(c);
          }
        }
        walk(c, bc !== null && bc.folder ? bc : null);
      }
    };
    walk(this.proot, this.broot);
  }

  /** Whether the player's entries are past half the budget and a repack may still free some. */
  private underPressure(): boolean {
    const b = this.limits();
    if (b === null || !this.packsUsable()) return false;
    const own = this.ownEntries();
    return own > Math.floor(b.files / 2) && own !== this.futileAt;
  }

  /** Has a repack run between script runs where the player's entries are past half the budget. */
  private scheduleRepack(): void {
    if (this.repackDue || !this.underPressure()) return;
    this.repackDue = true;
    void Promise.resolve().then(async () => {
      try {
        await this.relieve();
      } finally {
        this.repackDue = false;
      }
    });
  }

  /**
   * Repacks while the player's entries are past half the budget. A second
   * pass takes in what the first made plain (`plainFolders`), or tries
   * again where a script changed a file the first was taking in. A repack
   * that fails is said in the engine's log and tried again once the
   * player's entries have changed.
   */
  private async relieve(): Promise<void> {
    for (let pass = 0; pass < 2 && this.underPressure(); pass++) {
      const r = await this.repack();
      if (r === "done" || r === "retry") continue;
      if (isError(r)) {
        this.futileAt = this.ownEntries();
        this.log(`the player's small files could not be packed together now: ${r.detail}`);
      }
      return;
    }
  }

  /** Repacks at start where the pack holds entries the bundle stands in the way of, or half the budget is used. */
  private async repackAtStart(conflicts: boolean): Promise<void> {
    if (conflicts) {
      const r = await this.repack({ force: true });
      if (isError(r)) this.log(`the pack could not be written again at start: ${r.detail}`);
    }
    await this.relieve();
  }

  /**
   * Writes a new pack and puts it in use (see the file's head). With
   * `extras`, an import's entries go into it. With `room`, slots are taken
   * in until that many more entries fit the budget, not only down to a
   * quarter of it. Without either, nothing is done unless the player's
   * entries are past half the budget (or `force`).
   *
   * The result is "retry" where a slot the pack took in was written,
   * opened, renamed or removed while the pack was being written, or
   * `stillGood` said the import's entries no longer go where they were to
   * go. The new file is removed then and nothing has changed.
   */
  private repack(
    opts: {
      readonly extras?: readonly Extra[];
      readonly stillGood?: () => boolean;
      readonly room?: number;
      readonly force?: boolean;
    } = {},
  ): Promise<Repacked> {
    const run = async (): Promise<Repacked> => {
      try {
        return await this.repackNow(opts);
      } catch (err) {
        return fromThrown(err, "writing the pack");
      }
    };
    const done = this.packQueue.then(run, run);
    this.packQueue = done;
    return done;
  }

  private async repackNow(opts: {
    readonly extras?: readonly Extra[];
    readonly stillGood?: () => boolean;
    readonly room?: number;
    readonly force?: boolean;
  }): Promise<Repacked> {
    const extras = opts.extras ?? [];
    const forced = extras.length > 0 || opts.force === true;
    const b = this.limits();
    if (b === null || !this.packsUsable()) {
      return forced ? fail(EIO, "no pack is kept in this session") : "nothing";
    }
    if (!forced && opts.room === undefined && !this.underPressure()) return "nothing";
    const target = Math.max(0, Math.min(Math.floor(b.files / 4), b.files - (opts.room ?? 0)));
    // The pointer takes a spare slot the first time a pack is made.
    let pointer = this.pointer;
    if (pointer === null) {
      if (this.free.length === 0 && this.topUp !== null) await this.topUp;
      pointer = this.free.pop() ?? (await this.newSlot());
    }
    const fresh = this.pointer === null;
    const giveBack = () => {
      if (fresh) this.free.push(pointer);
    };
    const drop = async (generation: number) => {
      try {
        await this.backend.removePack!(generation);
      } catch {
        // a later start removes a pack the pointer does not name
      }
    };

    // The plan and the new pack's bytes are made in one go, so nothing changes in between.
    this.plainFolders();
    let extraBytes = 0;
    for (const x of extras) extraBytes += x.item.data?.length ?? 0;
    const plan = this.planFor(target, extraBytes);
    if (!forced && plan.retire.length === 0) {
      giveBack();
      this.futileAt = this.ownEntries();
      return "nothing";
    }
    const replaced = new Set(extras.map((x) => fold(x.item.path)));
    const entries = [
      ...plan.entries.filter((e) => !replaced.has(fold(e.path))),
      ...extras.map((x) => x.item),
    ];
    const generation = ++this.lastGeneration;
    const created = this.now();
    const retired: Retired[] = plan.retire.map((f) => ({
      slot: f.slot.n,
      uid: f.node.uid,
      seq: f.seq,
      type: f.type,
    }));
    let bytes: Uint8Array;
    try {
      bytes = encodePack(generation, created, entries, retired);
    } catch (err) {
      giveBack();
      return this.thrown(err, "reading files for the pack");
    }
    const decoded = decodePack(bytes);
    if (isError(decoded)) {
      giveBack();
      return decoded;
    }

    // Scripts can run from here until the check below.
    const sha256 = await sha256Hex(bytes);
    if (sha256 === null) {
      giveBack();
      return fail(EIO, "this browser cannot check a pack");
    }
    try {
      await this.backend.writePack!(generation, bytes);
    } catch (err) {
      giveBack();
      // no place for the handle the write needs is said as for any new file
      if (placesRefusal(err)) return forced ? this.short(err) : refuse(EMFILE, placesSentence());
      return forced ? this.thrown(err, "writing the pack") : fromThrown(err, "writing the pack");
    }
    let same = false;
    try {
      const back = await this.backend.readPack!(generation);
      same = back !== null && back.length === bytes.length && (await sha256Hex(back)) === sha256;
    } catch {
      same = false;
    }
    if (!same) {
      giveBack();
      await drop(generation);
      return fail(EIO, "the pack read back from the browser was not the one written");
    }

    // No pause from here until the last slot is freed.
    const stale = !this.stillTrue(plan) || (opts.stillGood !== undefined && !opts.stillGood());
    if (this.closed || stale) {
      giveBack();
      await drop(generation);
      return this.closed ? fail(EIO, "the store was closed") : "retry";
    }
    const before = this.pack;
    const next: Pointer = { generation, length: bytes.length, sha256 };
    try {
      this.writeHeader(pointer, T_POINTER, false, 0, 0, created, created, encodePointer(next));
    } catch (err) {
      // The new header may be on disk although its flush failed. The
      // pointer is written back as it was, so that the disk holds what the
      // store goes on with. Where that fails too, which pack the pointer
      // names is not known. Both pack files are kept, either is whole, and
      // no more packs are written in this session.
      let restored = true;
      try {
        if (before === null) {
          this.writeHeader(pointer, T_FREE, false, 0, 0, 0, 0, "");
          this.writeHeader(pointer, T_FREE, false, 0, 0, 0, 0, "");
        } else {
          this.writeHeader(
            pointer,
            T_POINTER,
            false,
            0,
            0,
            created,
            created,
            encodePointer(before),
          );
        }
      } catch {
        restored = false;
      }
      if (restored) {
        giveBack();
        await drop(generation);
      } else {
        this.packsOff = true;
        if (fresh) this.untouched.add(pointer);
      }
      return this.thrown(err, "putting the pack in use");
    }
    this.pointer = pointer;
    this.pack = next;
    const unplaced = this.setOwn(decoded.entries);
    if (unplaced.length > 0) {
      this.log(`${unplaced.length} entries of the new pack could not be placed in the tree`);
    }
    for (const f of plan.retire) {
      if (f.node.children.size > 0) continue;
      // A slot that cannot be freed hides the pack's entry of the same content. The next start frees it.
      if (this.freeNode(f.node) !== undefined) break;
    }
    this.plainFolders();
    this.futileAt = -1;
    this.wrote();
    if (before !== null) await drop(before.generation);
    return "done";
  }

  /** An import's entries by where they go (`route`). Everything goes to slots where no pack is kept. */
  private splitImport(
    baseSegs: readonly ByteString[],
    entries: readonly BundleEntry[],
    replace: boolean,
  ): Split {
    const rest: BundleEntry[] = [];
    const extras: Extra[] = [];
    const skipped: ByteString[] = [];
    let there = 0;
    if (!this.packsUsable()) return { rest: [...entries], extras, skipped, there };
    let left = PACK_CAP - this.planPack(() => false).bytes;
    const planned = new Map<ByteString, "file" | "folder">();
    const now = this.now();
    for (const e of entries) {
      const r = this.route(baseSegs, e, replace, planned, left, now);
      if (r.kind === "slot") rest.push(e);
      else if (r.kind === "skip") skipped.push(e.path);
      else if (r.kind === "there") there++;
      else {
        left -= r.item.data?.length ?? 0;
        extras.push({ entry: e, item: r.item });
      }
    }
    return { rest, extras, skipped, there };
  }

  /**
   * Where one entry of an import goes. A folder, or a file the pack may
   * hold (`PACK_FILE_CEILING`, `left` bytes of the cap, not a database),
   * goes into the pack where nothing of the player's is in a slot at its
   * path, nothing of the bundle's stands at it or in its way, and no opaque
   * folder is above it. A deletion mark over an entry of the pack does not
   * stand in the way, since the repack leaves both out. `planned` holds
   * what earlier entries of the same import put into the pack. Anything
   * else goes to a slot, where it is written or refused as it is without a
   * pack.
   */
  private route(
    baseSegs: readonly ByteString[],
    e: BundleEntry,
    replace: boolean,
    planned: Map<ByteString, "file" | "folder">,
    left: number,
    now: number,
  ): Route {
    const SLOT: Route = { kind: "slot" };
    if (/^([A-Za-z]:|[\\/])/.test(e.path)) return SLOT;
    const rel = parsePath(e.path, baseSegs);
    if (isError(rel) || rel.device !== null || rel.stream !== null) return SLOT;
    const segs = rel.segs;
    if (segs.length <= baseSegs.length) return SLOT;
    if (!baseSegs.every((s, i) => fold(s) === fold(segs[i]!))) return SLOT;
    const written = segs[segs.length - 1]!;
    const data = e.kind === "file" ? (e.data ?? NO_BYTES) : null;
    if (data !== null) {
      if (data.length >= PACK_FILE_CEILING || data.length > left) return SLOT;
      if (isSqliteDatabase(data) || isSqliteOwnName(written) || this.isRecord(segs)) return SLOT;
    }
    // A deletion mark the repack frees is over nothing of the bundle's and has nothing left under it.
    const passable = (w: PNode, b: BNode | null) => (b === null || b.own) && w.children.size === 0;
    const names: ByteString[] = [];
    let level: Level | null = this.rootLevel();
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i]!;
      if (
        planned.get(
          segs
            .slice(0, i + 1)
            .map(fold)
            .join("\\"),
        ) === "file"
      )
        return SLOT;
      if (level === null) {
        names.push(seg);
        continue;
      }
      const c = this.child(level, seg);
      if (c.p !== null) {
        if (c.p.type !== T_DIR || c.p.opaque) return SLOT;
        if (c.b !== null && !c.b.folder) return SLOT;
        names.push(c.p.name);
        level = { p: c.p, b: c.b, name: c.p.name };
      } else if (c.w !== null) {
        if (!passable(c.w, c.b)) return SLOT;
        names.push(seg);
        level = null;
      } else if (c.b !== null) {
        if (!c.b.folder) return SLOT;
        names.push(c.b.name);
        level = { p: null, b: c.b, name: c.b.name };
      } else {
        names.push(seg);
        level = null;
      }
    }
    let stored = written;
    let createdMs = now;
    if (level !== null) {
      const c = this.child(level, written);
      if (c.p !== null) return SLOT;
      if (c.w !== null) {
        if (!passable(c.w, c.b)) return SLOT;
      } else if (c.b !== null) {
        if (data === null) return c.b.folder ? { kind: "there" } : SLOT;
        if (!c.b.own || c.b.folder) return SLOT;
        if (!replace) return { kind: "skip" };
        stored = c.b.name;
        createdMs = c.b.ctime;
      }
    }
    const key = segs.map(fold).join("\\");
    const earlier = planned.get(key);
    if (earlier !== undefined) {
      if (earlier !== e.kind) return SLOT;
      if (data === null) return { kind: "there" };
      if (!replace) return { kind: "skip" };
    }
    for (let i = 1; i < segs.length; i++)
      planned.set(segs.slice(0, i).map(fold).join("\\"), "folder");
    planned.set(key, e.kind);
    const path = [...names, stored].join("\\");
    const modifiedMs = e.modifiedMs ?? now;
    return {
      kind: "pack",
      item:
        data === null
          ? { path, kind: "folder", createdMs, modifiedMs }
          : { path, kind: "file", createdMs, modifiedMs, data },
    };
  }

  // ---- usage, export, import, shut-down ----

  async usage(): Promise<StorageUsage> {
    let files = 0;
    let folders = 0;
    let dataBytes = 0;
    const walk = (n: PNode) => {
      for (const c of n.children.values()) {
        if (c.type === T_FILE) {
          files++;
          dataBytes += c.size;
        } else if (c.type === T_DIR) {
          folders++;
        }
        walk(c);
      }
    };
    walk(this.proot);
    // the pack's entries that the player's layer does not hide
    const packed = (b: BNode) => {
      if (b.folder) {
        folders++;
        for (const c of b.children!.values()) packed(c);
      } else {
        files++;
        dataBytes += b.data!.length;
      }
    };
    const lower = (p: PNode | null, b: BNode) => {
      for (const [key, bc] of b.children!) {
        const pc = p?.children.get(key) ?? null;
        if (pc === null) {
          if (bc.own) packed(bc);
          else if (bc.folder) lower(null, bc);
        } else if (pc.type === T_DIR && !pc.opaque && bc.folder) {
          lower(pc, bc);
        }
      }
    };
    lower(this.proot, this.broot);
    let storedBytes = this.pack?.length ?? 0;
    for (const s of this.slots.values()) {
      try {
        storedBytes += s.file.size();
      } catch {
        // a closed backend file counts nothing
      }
    }
    const est = await this.backend.estimate();
    return {
      backend: this.backend.name,
      persistent: this.backend.persistent,
      files,
      folders,
      dataBytes,
      storedBytes,
      slots: this.slots.size,
      spareSlots: this.free.length,
      bundleFiles: this.bundleFiles,
      bundleBytes: this.bundleBytes,
      browserUsage: est?.usage ?? null,
      browserQuota: est?.quota ?? null,
      ownFiles: this.ownEntries(),
      fileBudget: this.limits()?.files ?? null,
      handleLimit: this.limits()?.limit ?? null,
    };
  }

  async exportFolder(
    folder: ByteString,
    options: { readonly layers?: "player" | "merged" } = {},
  ): Promise<BundleEntry[] | StorageError> {
    await Promise.resolve();
    const parsed = this.parse(folder);
    if (isError(parsed)) return parsed;
    const f = this.find(parsed.segs);
    if (isError(f)) return f;
    if (f.kind !== "folder") {
      return fail(f.kind === null ? ENOENT : ENOTDIR, `${folder} is not a folder`);
    }
    const merged = options.layers === "merged";
    const out: BundleEntry[] = [];
    const walk = (dir: Level, prefix: string) => {
      const kids = merged ? this.list(dir) : this.list(dir).filter((e) => this.players(e));
      kids.sort((x, y) => {
        const a = fold(x.p?.name ?? x.b!.name);
        const b = fold(y.p?.name ?? y.b!.name);
        return a < b ? -1 : a > b ? 1 : 0;
      });
      for (const e of kids) {
        const name = e.p !== null ? e.p.name : e.b!.name;
        const path = prefix + name;
        const isFolder = e.p !== null ? e.p.type === T_DIR : e.b!.folder;
        const modifiedMs = e.p !== null ? e.p.mtime : e.b!.mtime;
        if (isFolder) {
          out.push({ path, kind: "folder", modifiedMs });
          const b = e.b !== null && e.b.folder && !(e.p?.opaque ?? false) ? e.b : null;
          walk({ p: e.p, b, name }, path + "\\");
        } else {
          const data = e.p !== null ? this.readNode(e.p) : e.b!.data!.slice();
          if (isError(data)) throw new Error(data.detail);
          out.push({ path, kind: "file", data, modifiedMs });
        }
      }
    };
    try {
      walk(this.levelOf(f), "");
    } catch (err) {
      return this.thrown(err, `exporting ${folder}`);
    }
    return out;
  }

  /**
   * Every folder and file of the player's, its streams included, with the
   * backend file that holds it (`slot`), or -1 and its bytes for a file of
   * the pack. It is for a store opened only for export, whose tree was
   * built from headers alone (export-only.ts). Paths are full (`C:\\...`),
   * and a folder's has no trailing `\\`.
   */
  layout(): Array<{
    readonly path: ByteString;
    readonly kind: "file" | "folder";
    readonly slot: number;
    readonly size: number;
    readonly modifiedMs: number;
    readonly stream: boolean;
    readonly data?: Uint8Array;
  }> {
    const out: ReturnType<Store["layout"]> = [];
    const byName = (x: ByteString, y: ByteString) =>
      fold(x) < fold(y) ? -1 : fold(x) > fold(y) ? 1 : 0;
    const walk = (dir: Level, prefix: ByteString) => {
      const kids = this.list(dir)
        .filter((e) => this.players(e))
        .map((e) => ({ ...e, name: e.p !== null ? e.p.name : e.b!.name }))
        .sort((x, y) => byName(x.name, y.name));
      for (const e of kids) {
        const path = prefix + e.name;
        const folder = e.p !== null ? e.p.type === T_DIR : e.b!.folder;
        if (e.p !== null) {
          out.push({
            path,
            kind: folder ? "folder" : "file",
            slot: e.p.slot!.n,
            size: folder ? 0 : e.p.size,
            modifiedMs: e.p.mtime,
            stream: false,
          });
          if (!folder) {
            const streams = [...e.p.children.values()].sort((x, y) => byName(x.name, y.name));
            for (const c of streams) {
              out.push({
                path: `${path}:${c.name}`,
                kind: "file",
                slot: c.slot!.n,
                size: c.size,
                modifiedMs: c.mtime,
                stream: true,
              });
            }
          }
        } else if (folder) {
          out.push({
            path,
            kind: "folder",
            slot: -1,
            size: 0,
            modifiedMs: e.b!.mtime,
            stream: false,
          });
        } else {
          const data = e.b!.data!;
          out.push({
            path,
            kind: "file",
            slot: -1,
            size: data.length,
            modifiedMs: e.b!.mtime,
            stream: false,
            data,
          });
        }
        if (folder) {
          const b = e.b !== null && e.b.folder && !(e.p?.opaque ?? false) ? e.b : null;
          walk({ p: e.p, b, name: e.name }, path + "\\");
        }
      }
    };
    walk(this.rootLevel(), "C:\\");
    return out;
  }

  /**
   * How many deletion marks the player's layer holds over the files that
   * came with the client. Each hides a preloaded file or folder, with what
   * was under it. A mark over an entry of the pack is not counted.
   */
  markCount(): number {
    let n = 0;
    const walk = (p: PNode, b: BNode | null) => {
      for (const [key, c] of p.children) {
        const bc = b?.children?.get(key) ?? null;
        if (c.type === T_WHITEOUT) {
          if (bc === null || !bc.own) n++;
        } else {
          walk(c, bc !== null && bc.folder && !c.opaque ? bc : null);
        }
      }
    };
    walk(this.proot, this.broot);
    return n;
  }

  private readNode(node: PNode): Uint8Array | StorageError {
    const buf = new Uint8Array(node.size);
    const got = this.readAt({ kind: "player", node }, buf, 0);
    return isError(got) ? got : buf;
  }

  async importEntries(
    folder: ByteString,
    entries: readonly BundleEntry[],
    options: { readonly replace?: boolean } = {},
  ): Promise<ImportReport | StorageError> {
    // The record is written once the import is done, so that it never takes
    // a place the import's count was made for.
    this.holdRecord++;
    try {
      return await this.importPaths(folder, entries, options);
    } finally {
      this.holdRecord--;
      this.flushRecord();
    }
  }

  private async importPaths(
    folder: ByteString,
    entries: readonly BundleEntry[],
    options: { readonly replace?: boolean },
  ): Promise<ImportReport | StorageError> {
    const base = this.parse(folder);
    if (isError(base)) return base;
    if (base.device !== null || base.stream !== null) {
      return fail(EINVAL, `${folder} is not a folder`);
    }
    const replace = options.replace === true;
    const report = {
      files: 0,
      folders: 0,
      skipped: [] as ByteString[],
      failed: [] as Array<{ path: ByteString; error: StorageError }>,
    };
    // Entries the pack can hold go into it in one repack, after the others
    // are written to slots. A round is run again where the files changed
    // while the pack was written, or where the first round met the
    // browser's limit and so learned that a pack is to be kept.
    let pending: readonly BundleEntry[] = entries;
    let nothingWritten = true;
    const said: { line: string | null } = { line: null };
    for (let round = 0; ; round++) {
      const usable = this.packsUsable();
      const split = this.splitImport(base.segs, pending, replace);
      if (split.rest.length > 0 || (nothingWritten && split.extras.length === 0)) {
        const refused = await this.importToSlots(base.segs, split.rest, replace, report, said);
        if (refused !== undefined) {
          // the limit just met: the round is run again with a pack
          if (nothingWritten && !usable && this.packsUsable() && round < 2) continue;
          if (said.line !== null) this.log(said.line);
          if (nothingWritten) return refused;
          for (const e of split.rest) report.failed.push({ path: e.path, error: refused });
        }
      }
      nothingWritten = false;
      report.folders += split.there;
      report.skipped.push(...split.skipped);
      if (split.extras.length === 0) break;
      // what was just written to slots may stand where a packed entry was to go
      const packed = split.extras.map((x) => x.entry);
      const now = this.splitImport(base.segs, packed, replace);
      let result: Repacked = "retry";
      if (now.extras.length === packed.length) {
        const paths = now.extras.map((x) => x.item.path).join("\n");
        result = await this.repack({
          extras: now.extras,
          stillGood: () => {
            const again = this.splitImport(base.segs, packed, replace);
            return (
              again.extras.length === packed.length &&
              again.extras.map((x) => x.item.path).join("\n") === paths
            );
          },
        });
      }
      if (result === "done") {
        for (const x of now.extras) {
          if (x.item.kind === "file") report.files++;
          else report.folders++;
        }
        break;
      }
      if (result === "retry" && round < 3) {
        pending = packed;
        continue;
      }
      const error =
        result === "retry" || result === "nothing"
          ? fail(EIO, "the files kept changing while the import was written")
          : result;
      for (const e of packed) report.failed.push({ path: e.path, error });
      break;
    }
    return report;
  }

  /**
   * Writes `entries` of an import into slots. Every new entry is counted
   * and its room prepared before anything is written. An import the budget
   * cannot take is refused whole, with nothing written, and `said` gets the
   * line for the engine's log, which the caller writes if it gives up.
   */
  private async importToSlots(
    baseSegs: readonly ByteString[],
    entries: readonly BundleEntry[],
    replace: boolean,
    report: {
      files: number;
      folders: number;
      skipped: ByteString[];
      failed: Array<{ path: ByteString; error: StorageError }>;
    },
    said: { line: string | null },
  ): Promise<undefined | StorageError> {
    const need = this.entriesNeeded(baseSegs, entries, replace);
    said.line = null;
    const overBudget = (): StorageError | null => {
      const refusal = this.refusalForNewFiles(need);
      const b = this.limits();
      if (refusal === null || b === null) return null;
      said.line =
        `an import of ${need} new files and folders was refused: the player's layer holds ` +
        `${this.ownEntries()} and the budget is ${b.files}, below the ${b.limit} files the ` +
        "browser let WebMUSH open at once";
      return refusal;
    };
    // a repack may free the places the import needs
    if (this.refusalForNewFiles(need) !== null && this.packsUsable()) {
      await this.repack({ room: need });
    }
    const early = overBudget();
    if (early !== null) return early;
    const room = await this.prepareRoom(need, false);
    if (room !== undefined) return overBudget() ?? room;
    const mk = this.mkdirs(baseSegs);
    if (mk !== undefined) return mk;
    const { skipped, failed } = report;
    for (const e of entries) {
      // the count above covers every entry; this only matters if it fell short
      const one = this.entriesNeeded(baseSegs, [e], replace);
      if (this.free.length < one) {
        const more = await this.prepare(one);
        if (more !== undefined) {
          failed.push({ path: e.path, error: more });
          continue;
        }
      }
      const rel = /^([A-Za-z]:|[\\/])/.test(e.path)
        ? fail(EINVAL, "an absolute path")
        : parsePath(e.path, baseSegs);
      if (isError(rel)) {
        failed.push({ path: e.path, error: rel });
        continue;
      }
      const inside =
        rel.segs.length > baseSegs.length &&
        baseSegs.every((s, i) => fold(s) === fold(rel.segs[i]!));
      if (!inside || rel.device !== null || rel.stream !== null) {
        failed.push({
          path: e.path,
          error: fail(EINVAL, "outside the folder, a device or a stream"),
        });
        continue;
      }
      if (e.kind === "folder") {
        const r = this.mkdirs(rel.segs);
        if (r !== undefined) failed.push({ path: e.path, error: r });
        else report.folders++;
        continue;
      }
      const parentDone = this.mkdirs(rel.segs.slice(0, -1));
      if (parentDone !== undefined) {
        failed.push({ path: e.path, error: parentDone });
        continue;
      }
      const f = this.find(rel.segs);
      if (isError(f)) {
        failed.push({ path: e.path, error: f });
        continue;
      }
      if (f.kind === "folder") {
        failed.push({ path: e.path, error: fail(EACCES, "a folder has that name") });
        continue;
      }
      if (f.kind !== null && !replace) {
        skipped.push(e.path);
        continue;
      }
      const data = e.data ?? new Uint8Array(0);
      let r: undefined | StorageError;
      if (f.p !== null) {
        r = this.writeFile(joinPath(this.canonical(f), false), data);
        if (r === undefined && e.modifiedMs !== undefined) {
          f.p.mtime = e.modifiedMs;
          try {
            this.writeNodeHeader(f.p, f.p.parent!.uid);
          } catch (err) {
            r = this.thrown(err, `importing ${e.path}`);
          }
        }
      } else {
        const parent = this.ensureDirs(f.levels);
        const made = isError(parent)
          ? parent
          : this.createNode(parent, f.name, T_FILE, false, data, e.modifiedMs ?? null, f.w);
        r = isError(made) ? made : undefined;
      }
      if (r !== undefined) failed.push({ path: e.path, error: r });
      else report.files++;
    }
    return undefined;
  }

  /**
   * How many new player entries writing `entries` (relative to `baseSegs`)
   * would make: each folder along the way that has no player folder yet,
   * and each file that has no player entry (a new file, or a bundle file
   * copied up when replaced). A whiteout at the name is reused, not counted.
   */
  private entriesNeeded(
    baseSegs: readonly ByteString[],
    entries: readonly BundleEntry[],
    replace: boolean,
  ): number {
    const seen = new Set<string>();
    let need = 0;
    const folders = (segs: readonly ByteString[]) => {
      for (let i = 1; i <= segs.length; i++) {
        const key = segs.slice(0, i).map(fold).join("\\");
        if (seen.has(key)) continue;
        seen.add(key);
        const f = this.find(segs.slice(0, i));
        // a folder above is missing: this one is new too
        if (isError(f) ? f.errno === ENOENT : f.p === null && f.w === null) need++;
      }
    };
    folders(baseSegs);
    for (const e of entries) {
      if (/^([A-Za-z]:|[\\/])/.test(e.path)) continue;
      const rel = parsePath(e.path, baseSegs);
      if (isError(rel) || rel.device !== null || rel.stream !== null) continue;
      if (e.kind === "folder") {
        folders(rel.segs);
        continue;
      }
      folders(rel.segs.slice(0, -1));
      const key = rel.segs.map(fold).join("\\");
      if (seen.has(key)) continue;
      seen.add(key);
      const f = this.find(rel.segs);
      if (isError(f)) {
        if (f.errno === ENOENT) need++;
        continue;
      }
      if (f.p !== null || f.w !== null) continue;
      if (f.kind === "file" && !replace) continue;
      need++;
    }
    return need;
  }

  /** Every folder along `segs`, made where missing. */
  private mkdirs(segs: readonly ByteString[]): undefined | StorageError {
    for (let i = 1; i <= segs.length; i++) {
      const f = this.find(segs.slice(0, i));
      if (isError(f)) return f;
      if (f.kind === "folder") continue;
      if (f.kind === "file") return fail(ENOTDIR, `${segs[i - 1]} is a file`);
      const parent = this.ensureDirs(f.levels);
      if (isError(parent)) return parent;
      const made = this.createNode(parent, f.name, T_DIR, f.w !== null, null, null, f.w);
      if (isError(made)) return made;
    }
    return undefined;
  }

  async shutdown(): Promise<void> {
    for (const id of [...this.opens.keys()]) this.close(id);
    this.closed = true;
    if (this.topUp !== null) await this.topUp;
    // a repack under way ends without putting its pack in use
    await this.packQueue;
    await this.backend.close();
  }
}
