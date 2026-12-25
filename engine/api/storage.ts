// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// engine/api/storage.ts -- the store's interface. Types only.
//
// One store holds every file a script, SQLite or the engine sees. Only
// engine/storage implements these types; everything else programs against
// them and receives the implementation from the engine's start-up file.
//
// Conventions, the same in every member:
//
// - **Paths and names are byte strings** (`ByteString`): a JavaScript string
//   holding one byte per UTF-16 code unit, U+0000 to U+00FF, as Lua strings
//   are bytes. A path holding a code unit above U+00FF is refused with
//   "Invalid argument". Names returned by the store are byte strings too. To
//   turn C memory into a byte string, map each byte to
//   `String.fromCharCode(byte)`; never use `TextDecoder("latin1")`, which is
//   Windows-1252 and changes bytes 0x80 to 0x9F.
// - **File contents are bytes** (`Uint8Array`).
// - **Errors are values, not exceptions.** Every synchronous member returns
//   either its result or a `StorageError`. How to tell them apart is given per
//   result type: a number result is checked with `typeof r === "number"`, an
//   `undefined` result with `r === undefined`, an object result by its `kind`
//   field ("error" for an error), an array result with `Array.isArray`, bytes
//   with `instanceof Uint8Array`. The store throws only on a programming
//   error (an unknown file id is an error value, not a throw).
// - **Windows rules.** Paths follow Windows' rules, applied once inside the
//   store: `\` and `/` both separate, `.` and `..` resolve, a drive letter is
//   accepted, ASCII letters compare without regard to case, trailing dots and
//   spaces are dropped, and characters Windows forbids give "Invalid
//   argument". Relative paths start at `installFolder`. Error numbers and
//   messages are those of the Windows C library.
// - **Synchronous file operations.** Every file operation is synchronous, as
//   Lua's and SQLite's are. Only start, shut-down, preparing
//   room, usage, export and import are asynchronous.

/** A path or a name: one byte per UTF-16 code unit (U+0000..U+00FF). */
export type ByteString = string;

/**
 * Error numbers of the Windows C library that the store returns:
 * EPERM 1, ENOENT 2, EIO 5, EBADF 9, EACCES 13, EEXIST 17, ENOTDIR 20,
 * EISDIR 21, EINVAL 22, EMFILE 24, ENOSPC 28, ENAMETOOLONG 38, ENOTEMPTY 41.
 */
export type Errno = 1 | 2 | 5 | 9 | 13 | 17 | 20 | 21 | 22 | 24 | 28 | 38 | 41;

/** A failed operation. */
export interface StorageError {
  readonly kind: "error";
  /** The Windows C library's error number, as Lua's third result shows it. */
  readonly errno: Errno;
  /**
   * The Windows C library's text for `errno` (`strerror`), for example
   * "No such file or directory". Lua composes "path: message" itself.
   */
  readonly message: string;
  /** What failed, in English, for logs and tests. Never shown to scripts. */
  readonly detail: string;
}

/** An open file. Numbers are not reused while the store runs. */
export type FileId = number;

/** `fseek`'s origin. */
export type SeekWhence = "set" | "cur" | "end";

/**
 * How a file stands against the files that came with the client:
 * "default": one of them, unmodified; "modified": one of them that the
 * player or a script has written; "own": no file of the client's is behind it.
 */
export type FileOrigin = "default" | "modified" | "own";

/** A file that came with the client and is not there now (`Storage.deletedDefaults`). */
export interface DeletedDefault {
  /** The full path, `C:\...`, in the case the client's files give it. */
  readonly path: ByteString;
  /** The client's file's size in bytes. */
  readonly size: number;
  /** The client's file's modified time, milliseconds since 1970. */
  readonly modifiedMs: number;
}

/** What `stat` returns. */
export interface FileStat {
  readonly kind: "file" | "folder";
  /** The name as stored (the case it was created with). */
  readonly name: ByteString;
  /** The full path, `C:\...`, in stored case; a folder's ends in `\`. */
  readonly path: ByteString;
  /** Bytes; 0 for a folder. */
  readonly size: number;
  /** Milliseconds since 1970. */
  readonly createdMs: number;
  readonly modifiedMs: number;
  /** "bundle" while the file is the read-only bundle's; "player" once written, and for a file of the player's own. */
  readonly layer: "bundle" | "player";
  /**
   * How it stands against the client's files. A file served from the
   * bundle is "default"; a file of the player's over a file of the
   * client's (directly, or under a folder the player removed and made
   * again) is "modified", or "default" while it is a copy the store made
   * of the client's file that nobody has written since; any other file,
   * and a file's second stream, is "own". A folder is "default" where the
   * bundle has that folder and the player's view merges with it (the
   * player has not removed it and made it again), else "own". Decided from
   * the layers and the store's record alone, never from the bytes.
   */
  readonly origin: FileOrigin;
}

/** One entry of a folder listing, with what `utils.readdir` reports. */
export interface DirEntry {
  /** The name as stored; "." and ".." for the folder and its parent. */
  readonly name: ByteString;
  readonly folder: boolean;
  /** Bytes; 0 for a folder. */
  readonly size: number;
  /** Milliseconds since 1970 (`_finddata` has seconds: divide by 1000). */
  readonly createdMs: number;
  readonly accessedMs: number;
  readonly modifiedMs: number;
  readonly archive: boolean;
  readonly hidden: boolean;
  readonly readOnly: boolean;
  readonly system: boolean;
}

/** Options of the whole-file helpers. */
export interface WholeFileOptions {
  /** Text mode (CRLF and Ctrl-Z as the C library); default binary. */
  readonly text?: boolean;
  /** `writeFile` only: append instead of replacing. */
  readonly append?: boolean;
}

/** A file or folder of the read-only bundle, or of an export or import. */
export interface BundleEntry {
  /**
   * The path. A bundle's is relative to the install folder or is a full
   * path. An export's or import's is relative to the chosen folder. The
   * separators are `\` or `/`.
   */
  readonly path: ByteString;
  readonly kind: "file" | "folder";
  /** A file's bytes; absent for a folder. */
  readonly data?: Uint8Array;
  /** Milliseconds since 1970; the store's start time when absent. */
  readonly modifiedMs?: number;
  /**
   * A bundle's file only: a file that is never replaced by a newer
   * client's: the store copies it into the player's files at start.
   */
  readonly keep?: boolean;
}

/** What the page can show about the store: how much is stored and how much
 * room is left. */
export interface StorageUsage {
  /** "opfs" (the browser's private file system) or "memory". */
  readonly backend: string;
  /** False on the memory backend: nothing survives the tab. */
  readonly persistent: boolean;
  /**
   * Files and folders of the player's, those kept together in the pack
   * included (bundle files not counted).
   */
  readonly files: number;
  readonly folders: number;
  /** Bytes of file data of the player's. */
  readonly dataBytes: number;
  /** Bytes the backend holds: headers, spare files and the pack included. */
  readonly storedBytes: number;
  /** Backend files in use and spare. */
  readonly slots: number;
  readonly spareSlots: number;
  /** The bundle, held in memory. */
  readonly bundleFiles: number;
  readonly bundleBytes: number;
  /** The browser's estimate for the whole site, when it gives one. */
  readonly browserUsage: number | null;
  readonly browserQuota: number | null;
  /**
   * Entries of the player's layer that take one of the browser's files
   * each: files, folders, the marks that hide a deleted file, and the
   * pointer to the pack. What `fileBudget` counts. Files and folders kept
   * together in the pack are not among them.
   */
  readonly ownFiles: number;
  /**
   * How many of `ownFiles` this browser lets the store keep, below the
   * browser's limit on files open at once; null when no limit is known
   * (the memory backend, or a browser that has not refused a handle).
   */
  readonly fileBudget: number | null;
  /** The browser's limit on files open at once, as learned; null when none is known. */
  readonly handleLimit: number | null;
}

/** What `importEntries` did. */
export interface ImportReport {
  readonly files: number;
  readonly folders: number;
  /** Paths (as given) left alone because they existed and `replace` was false. */
  readonly skipped: readonly ByteString[];
  /** Paths (as given) that failed, with why. */
  readonly failed: ReadonlyArray<{ readonly path: ByteString; readonly error: StorageError }>;
}

/** SQLite's lock levels: none, shared, reserved, pending, exclusive. */
export type SqliteLockLevel = 0 | 1 | 2 | 3 | 4;

/** How SQLite's `xOpen` asks for a file. */
export interface SqliteOpenFlags {
  readonly readWrite: boolean;
  readonly create: boolean;
  /** With `create`: fail with "File exists" if it exists. */
  readonly exclusive: boolean;
  /** Remove the file when its last handle closes. */
  readonly deleteOnClose: boolean;
}

/**
 * The hooks SQLite's file layer (its VFS, written in C in the module) calls.
 * They work on the same files and the same open-file table as the rest of
 * the store, so a script can copy a database with `io.open` while SQLite has
 * it open. Positions are explicit; there is no text mode.
 */
export interface SqliteFiles {
  /**
   * `xOpen`. `path` null gives an anonymous temporary file held in memory.
   * A missing folder gives "No such file or directory"; a folder gives
   * "Permission denied" (SQLite reports both as "unable to open database
   * file").
   */
  open(path: ByteString | null, flags: SqliteOpenFlags): FileId | StorageError;
  /** `xRead`: bytes read, fewer than asked at the end of the file (the caller zero-fills). */
  read(file: FileId, into: Uint8Array, offset: number): number | StorageError;
  /** `xWrite`: all of `data` at `offset`, extending the file as needed. */
  write(file: FileId, data: Uint8Array, offset: number): undefined | StorageError;
  /** `xTruncate`. */
  truncate(file: FileId, size: number): undefined | StorageError;
  /** `xSync`: on the backend's disk when it returns, so a SQLite commit is
   * safe once the commit returns. */
  sync(file: FileId): undefined | StorageError;
  /** `xFileSize`. */
  size(file: FileId): number | StorageError;
  /** `xLock`: true when granted, false when busy. Shared by every connection in the worker. */
  lock(file: FileId, level: SqliteLockLevel): boolean | StorageError;
  /** `xUnlock`: down to `level`. */
  unlock(file: FileId, level: SqliteLockLevel): undefined | StorageError;
  /** `xCheckReservedLock`. */
  checkReservedLock(file: FileId): boolean | StorageError;
  /** `xClose`. */
  close(file: FileId): undefined | StorageError;
  /** `xDelete`. */
  delete(path: ByteString): undefined | StorageError;
  /**
   * `xAccess`. "exists" is false for an empty file, as SQLite's Windows file
   * layer answers; "readwrite" is true for any existing file.
   */
  access(path: ByteString, check: "exists" | "readwrite"): boolean;
  /** `xFullPathname`: `C:\...` with existing names in stored case. */
  fullPathname(path: ByteString): ByteString | StorageError;
  /** A number the same for every open of one file (for WAL shared memory). */
  identity(file: FileId): number | StorageError;
}

/** The store. */
export interface Storage {
  /** `C:\MUSHclient\`: where relative paths start. */
  readonly installFolder: ByteString;

  // ---- the C library's file calls (Lua's io library goes through these) ----

  /**
   * `fopen`. `mode` is the C library's: "r", "w" or "a", optionally "+",
   * then "b" (binary) or "t" (text, the default), and the Microsoft letters
   * c, n, N, S, R, T, D, which are accepted (D removes the file when it is
   * closed). Anything else gives "Invalid argument".
   */
  open(path: ByteString, mode: string): FileId | StorageError;
  /**
   * `read` at the file's position: bytes placed in `into`, 0 at the end of
   * the file. Text mode turns CR LF into LF and stops at Ctrl-Z.
   */
  read(file: FileId, into: Uint8Array): number | StorageError;
  /**
   * `write` at the file's position (at the end in append mode): the number of
   * bytes of `data` written. Text mode turns LF into CR LF.
   */
  write(file: FileId, data: Uint8Array): number | StorageError;
  /** `lseek`: the new position, a byte offset in the file (also in text mode). */
  seek(file: FileId, offset: number, whence: SeekWhence): number | StorageError;
  /** The position: a byte offset in the file (also in text mode), as Windows' `ftell` gives for CR LF text. */
  tell(file: FileId): number | StorageError;
  /**
   * Gives back the last `count` bytes that `read` returned and the caller did
   * not use, so that the position is just after the last byte used; in text
   * mode a returned LF that came from CR LF gives back two bytes. For a C
   * library that buffers ahead: call it with the buffer's unread count
   * before reporting or moving the position. Only bytes read since the last
   * seek or write can be given back ("Invalid argument" otherwise). Returns
   * the new position.
   */
  unread(file: FileId, count: number): number | StorageError;
  /** `_chsize`: set the file's length. */
  truncate(file: FileId, size: number): undefined | StorageError;
  /** `_commit`: on the backend's disk when it returns. */
  flush(file: FileId): undefined | StorageError;
  /** `fclose`. A written file is on the backend's disk when it returns. */
  close(file: FileId): undefined | StorageError;

  // ---- names ----

  /** `stat`. */
  stat(path: ByteString): FileStat | StorageError;
  /**
   * `_findfirst`/`_findnext` as `utils.readdir` uses them: `pattern` is a
   * path whose last name may hold `*` and `?`, matched as Windows does
   * (`*.` lists names without a dot, and "." and ".."). Nothing matched
   * gives "No such file or directory".
   */
  readdir(pattern: ByteString): DirEntry[] | StorageError;
  /** `remove`: files only; an open file gives "Permission denied". */
  remove(path: ByteString): undefined | StorageError;
  /** `rename` (Windows `MoveFile`): files and folders; never replaces. */
  rename(from: ByteString, to: ByteString): undefined | StorageError;
  /** `_mkdir`. */
  mkdir(path: ByteString): undefined | StorageError;
  /** `_rmdir`: an empty folder. */
  rmdir(path: ByteString): undefined | StorageError;
  /** `_fullpath`: `C:\...` with existing names in stored case. */
  fullPath(path: ByteString): ByteString | StorageError;

  // ---- the files that came with the client ----

  /**
   * The default files under `folder` (a full path) that are not there now:
   * deleted, or gone with a folder that was removed or renamed. Each with
   * its full path in the bundle's case and the default's size and modified
   * time. A path where something else of the player's now stands (a folder,
   * say, or a file where one of the folders above was) is not listed.
   * Sorted by path. No file's bytes are read.
   */
  deletedDefaults(folder: ByteString): DeletedDefault[] | StorageError;
  /**
   * Puts the client's own file back at `path`: the player's copy or the
   * deletion mark is dropped and the default shows again, as the bundle's
   * (a newer client's file then replaces it). Where a folder above was
   * removed, or removed and made again, the missing folders are made as
   * the player's and a copy of the default (its bytes and modified time)
   * is written there; only that file comes back, not its neighbours, and
   * the copy counts as the default until it is written. No file of the
   * client's at `path`: "No such file or directory". Already the default:
   * nothing is done. A folder of the player's at `path`, or a file of the
   * player's where a folder above must be: "File exists", nothing changed.
   * The file open: "Permission denied". Past the budget of a browser that
   * limits open files: "Too many open files", nothing written.
   */
  restoreDefault(path: ByteString): undefined | StorageError;

  // ---- whole-file helpers for TypeScript callers ----

  readFile(path: ByteString, options?: WholeFileOptions): Uint8Array | StorageError;
  writeFile(
    path: ByteString,
    data: Uint8Array,
    options?: WholeFileOptions,
  ): undefined | StorageError;

  // ---- SQLite ----

  readonly sqlite: SqliteFiles;

  // ---- room for new files ----
  //
  // The browser backend can create files only between script runs, so a pool
  // of spare files is kept ready; a script can create at least 32 new files
  // in one uninterrupted run.

  /**
   * How many files or folders can be created now without waiting. Creating
   * more gives "No space left on device" until room is prepared, or "Too
   * many open files" past the budget of a browser that limits how many
   * files can be open at once (`StorageUsage.fileBudget`).
   */
  roomForNewFiles(): number;
  /**
   * Prepares room for `count` new files or folders. The store also prepares
   * room by itself whenever the worker's event loop runs; awaiting this
   * between script runs guarantees the next run its room. More than the
   * budget allows is refused ("Too many open files", with a plain sentence)
   * and nothing is prepared.
   */
  prepare(count: number): Promise<undefined | StorageError>;
  /**
   * Whether making `count` new files or folders now would be refused for
   * the budget of a browser that limits how many files can be open at once:
   * the refusal an import of that many would get ("Too many open files",
   * with a plain sentence), or null. Says nothing of the spare pool.
   */
  refusalForNewFiles(count: number): StorageError | null;
  /**
   * The refusal `importEntries` would give an import of `entries` into
   * `folder` for that budget, or null. Nothing is written. Entries the
   * store keeps together in its pack take no place of the budget, and
   * places a repack would free count as free.
   */
  refusalForImport(
    folder: ByteString,
    entries: readonly BundleEntry[],
    options?: { readonly replace?: boolean },
  ): StorageError | null;

  // ---- asynchronous operations for the page: usage, export and import ----

  usage(): Promise<StorageUsage>;
  /**
   * Every file and folder under `folder`, paths relative to it, for an
   * export. `layers` "player" (the default) gives only what the player or a
   * script wrote; "merged" adds the bundle's files that the player has not
   * changed.
   */
  exportFolder(
    folder: ByteString,
    options?: { readonly layers?: "player" | "merged" },
  ): Promise<BundleEntry[] | StorageError>;
  /**
   * Writes `entries` (paths relative to `folder`) into the player layer,
   * creating folders as needed, after preparing room for all of them. An
   * existing file is replaced only when `replace` is true.
   */
  importEntries(
    folder: ByteString,
    entries: readonly BundleEntry[],
    options?: { readonly replace?: boolean },
  ): Promise<ImportReport | StorageError>;
  /** Closes every open file and releases the backend (and the one-tab lock). */
  shutdown(): Promise<void>;
}

/** How the engine's start-up file asks for a store. */
export interface StorageStartOptions {
  /**
   * "browser": the browser's private file system, or memory when the browser
   * does not offer it (the result says so). "memory": memory only.
   */
  readonly backend: "browser" | "memory";
  /** The read-only bundle, already unpacked (engine/storage's `unpackBundle`). */
  readonly bundle: readonly BundleEntry[];
  /**
   * Called when a write fails because the browser's quota is reached: on the
   * first such failure, and again after a later write has succeeded.
   */
  readonly onNoSpace?: () => void;
  /** Called after each write that reached the backend; must be cheap. */
  readonly onWrite?: () => void;
  /**
   * Called with a line for the engine's log when the store meets the
   * browser's limit on files open at once, and when it refuses a new file
   * for the budget below that limit (once, and again after a later file
   * was made).
   */
  readonly onLimit?: (line: string) => void;
}

/** A file of a store opened only for export (`ExportOnlyStorage.list`). */
export interface ExportOnlyFile {
  /** The full path, `C:\...`, as a script would have seen it. */
  readonly path: ByteString;
  readonly size: number;
  readonly modifiedMs: number;
}

/** What an export of a store opened only for export gave. */
export interface ExportOnlyResult {
  /**
   * Every folder and file that could be read, paths relative to the drive's
   * root (`MUSHclient\worlds\x.mcl`).
   */
  readonly entries: readonly BundleEntry[];
  /**
   * Files that could not be read and so are not in `entries`, each with why,
   * as a plain sentence. Empty: every file is there (a complete export).
   */
  readonly notExported: ReadonlyArray<{ readonly path: ByteString; readonly reason: string }>;
  /**
   * Files a zip does not carry, each with why: the second streams of files
   * (Windows' `name:stream`). They do not make an export incomplete; the
   * player is told they would be lost.
   */
  readonly notCarried: ReadonlyArray<{ readonly path: ByteString; readonly reason: string }>;
  /**
   * Files in `entries` that the browser would not give a handle for in this
   * session, read without one (`getFile()`): they may not hold the latest
   * changes. Empty, with `notExported` empty: every file was read through a
   * handle.
   */
  readonly notLatest: ReadonlyArray<{ readonly path: ByteString; readonly reason: string }>;
  /**
   * Deletion marks over preloaded files and folders: a zip cannot carry a
   * deletion, so where the zip is imported into another store, those
   * preloaded files would be back.
   */
  readonly marks: number;
}

/** An export of a store opened only for export, as one zip. */
export interface ExportOnlyZip {
  readonly zip: Uint8Array;
  /** Files in the zip. */
  readonly files: number;
  readonly notExported: ExportOnlyResult["notExported"];
  readonly notCarried: ExportOnlyResult["notCarried"];
  readonly notLatest: ExportOnlyResult["notLatest"];
  readonly marks: number;
}

/**
 * A store that could not get a handle on every one of its files at start:
 * it is opened only to be copied out, and nothing in the store's folder is
 * written while it is open. No world, plugin or script ever sees it.
 */
export interface ExportOnlyStorage {
  /** How many handles the start held when the browser refused one (0 when none). */
  readonly opened: number;
  /** How many backend files the store has (files, folders, marks and spares). */
  readonly backendFiles: number;
  /**
   * Why the file that keeps the player's small files together could not be
   * read as it was written, where that is so. Those files are then not
   * listed and not exported. Null or absent otherwise.
   */
  readonly packProblem?: string | null;
  /** The player's files, sorted by path (streams included, as `file:stream`). */
  list(): Promise<readonly ExportOnlyFile[]>;
  /** How many folders of the player's own the store holds. */
  folders(): number;
  /**
   * Every file and folder of the player's layer; a file that cannot be read
   * is named in `notExported`, one read without a handle in `notLatest`,
   * never left out or included silently. Never refused whole for one file.
   */
  exportAll(): Promise<ExportOnlyResult | StorageError>;
  /** `exportAll` as one zip. A zip too large to build in one piece is a plain error. */
  exportZip(): Promise<ExportOnlyZip | StorageError>;
  /** Releases the one-tab lock. Writes nothing. */
  shutdown(): Promise<void>;
}

/** The outcome of starting the store. */
export type StorageStartResult =
  | {
      readonly kind: "started";
      readonly storage: Storage;
      /** False when nothing will survive the tab: the page must say so for the whole session. */
      readonly persistent: boolean;
      /** Why the store is not persistent when "browser" was asked for; null otherwise. */
      readonly notPersistentReason: string | null;
      /** Whether the browser agreed to keep the site's data; null when not asked or not known. */
      readonly evictionProtected: boolean | null;
      /** What start-up repaired, in English. It repairs only what it can prove
       * (a half-created file is discarded) and never guesses. */
      readonly repairs: readonly string[];
    }
  | {
      /**
       * The store could not get a handle on every one of its files now: it is
       * opened for export only, and no world opens in this session.
       */
      readonly kind: "exportOnly";
      readonly storage: ExportOnlyStorage;
    }
  | {
      /** The store is open in another tab of this site: no session starts. */
      readonly kind: "refused";
      readonly message: string;
    }
  | {
      /** The store could not be opened and memory was not a permitted fallback. */
      readonly kind: "failed";
      readonly message: string;
    };

/** The start function engine/storage exports. */
export type StartStorage = (options: StorageStartOptions) => Promise<StorageStartResult>;

// ---- the backend: numbered files read, written, resized and flushed
// synchronously, created and deleted, and listed at start ----

/**
 * One numbered backend file, already open for synchronous use. Methods throw
 * on failure: an error whose `name` is "QuotaExceededError" means the browser's
 * quota is reached (the store reports "No space left on device"); anything
 * else is reported as "Input/output error".
 */
export interface BackendFile {
  /** Bytes read into `into` from offset `at`; fewer at the end of the file. */
  read(into: Uint8Array, at: number): number;
  /** Writes all of `data` at `at`, extending the file (with zeros) as needed. */
  write(data: Uint8Array, at: number): number;
  truncate(size: number): void;
  size(): number;
  /** On the backend's disk when it returns. */
  flush(): void;
}

/**
 * Where the bytes live: a set of numbered files that can be read, written,
 * resized and flushed synchronously, created and deleted, and listed at
 * start. Everything else is built on top, once, by engine/storage.
 */
export interface Backend {
  readonly name: string;
  readonly persistent: boolean;
  /**
   * Lists and opens every numbered file (once, at start). Where the browser
   * will not let every one be held open at once, nothing is held and the
   * call throws a `HandleShortage` (engine/storage/errors.ts), whose reader
   * can only read.
   */
  openAll(): Promise<Map<number, BackendFile>>;
  /**
   * The browser's limit on files open at once, as learned or remembered;
   * null when none is known. Absent: no limit.
   */
  handleLimit?(): number | null;
  /**
   * Called once the store has read every header and found nothing of a
   * newer version, before it writes anything: the backend may tidy up and
   * write what it learned from here on.
   */
  started?(): Promise<void>;
  /** Creates (or opens, if it exists) file `n`, empty if new. */
  create(n: number): Promise<BackendFile>;
  /**
   * Deletes file `n`, which must be held and hold nothing. A
   * `RemovalRefused` (engine/storage/errors.ts) means the file was let go
   * of and kept; any other failure leaves it held.
   */
  delete(n: number): Promise<void>;
  /** Lets go of held file `n` without changing it (a file found in use where a new one was asked for). */
  release?(n: number): void;
  /**
   * The pack files present (engine/storage/pack.ts), by generation. A
   * backend without this and the three below keeps no packs.
   */
  listPacks?(): Promise<number[]>;
  /**
   * Pack file `generation` whole, or null when there is none. It is read
   * without holding a file open where the backend can, and with
   * `throughHandle` through a handle opened for the read alone.
   */
  readPack?(generation: number, throughHandle?: boolean): Promise<Uint8Array | null>;
  /** Writes pack file `generation` whole, as a new file, on the backend's disk when it returns. */
  writePack?(generation: number, data: Uint8Array): Promise<void>;
  /** Removes pack file `generation`. No error when there is none. */
  removePack?(generation: number): Promise<void>;
  /** Closes every file and releases what the backend holds (the one-tab lock). */
  close(): Promise<void>;
  /** The browser's usage and quota for the site, when it gives them. */
  estimate(): Promise<{ readonly usage: number; readonly quota: number } | null>;
}

/** What `BackendReader.read` gave for one file. */
export type BackendRead =
  | {
      /** The file's first bytes (`header`) or all of it (`whole`). */
      readonly data: Uint8Array;
      /** The file's size in bytes. */
      readonly size: number;
      /**
       * Read without a synchronous handle (`getFile()`), because the browser
       * refused one for it in this session: the caller checks the bytes before
       * it trusts them.
       */
      readonly unsure?: true;
    }
  | {
      /** Why it could not be read, as a plain sentence. */
      readonly refused: string;
      /** The browser's words, for the engine's log. */
      readonly detail: string;
    };

/**
 * A backend whose files could not all be held open at start: it can only
 * read, each file through a handle opened for the read and closed straight
 * after, a batch at a time, never more at once than the start held; a file
 * the browser refused a handle in this session is never asked for again and
 * is read last through `getFile()`. Everything it reaches of the store's
 * folder is wrapped so that a write throws.
 */
export interface BackendReader {
  /** The numbered files, listed at start. */
  readonly files: readonly number[];
  /** How many handles the start held when the browser refused one. */
  readonly opened: number;
  /** Reads files `ns`; a file that could not be read at all is `refused`. */
  read(ns: readonly number[], part: "header" | "whole"): Promise<Map<number, BackendRead>>;
  /** Pack file `generation` whole, read without a handle, or null when it cannot be read. */
  readPack?(generation: number): Promise<Uint8Array | null>;
  /** Releases the one-tab lock. Writes nothing. */
  close(): Promise<void>;
}
