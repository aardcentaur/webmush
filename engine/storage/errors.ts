// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The Windows C library's error numbers and texts: every error
// the store reports uses them.
//
// Numbers and texts are those of the Microsoft C runtime (errno.h and
// strerror), which Lua returns on Windows: 2 "No such file or
// directory", 13 "Permission denied", 17 "File exists", 22 "Invalid
// argument", 9 "Bad file descriptor".

import type { BackendReader, Errno, StorageError } from "../api/storage.ts";

export const EPERM = 1;
export const ENOENT = 2;
export const EIO = 5;
export const EBADF = 9;
export const EACCES = 13;
export const EEXIST = 17;
export const ENOTDIR = 20;
export const EISDIR = 21;
export const EINVAL = 22;
export const EMFILE = 24;
export const ENOSPC = 28;
export const ENAMETOOLONG = 38;
export const ENOTEMPTY = 41;

const TEXT: Record<Errno, string> = {
  1: "Operation not permitted",
  2: "No such file or directory",
  5: "Input/output error",
  9: "Bad file descriptor",
  13: "Permission denied",
  17: "File exists",
  20: "Not a directory",
  21: "Is a directory",
  22: "Invalid argument",
  24: "Too many open files",
  28: "No space left on device",
  38: "Filename too long",
  41: "Directory not empty",
};

/** The C library's `strerror` text for `errno`. */
export function strerror(errno: Errno): string {
  return TEXT[errno];
}

/** A `StorageError` value. */
export function fail(errno: Errno, detail: string): StorageError {
  return { kind: "error", errno, message: TEXT[errno], detail };
}

/** True for a `StorageError` (any object result whose kind is "error"). */
export function isError(value: unknown): value is StorageError {
  return (
    typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "error"
  );
}

/** The `name` of a thrown value (an Error or a DOMException), or null. */
export function thrownName(err: unknown): string | null {
  const name = typeof err === "object" && err !== null ? (err as { name?: unknown }).name : null;
  return typeof name === "string" && name !== "" ? name : null;
}

/** The `message` of a thrown value, or the value as text. */
export function thrownMessage(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const m = (err as { message?: unknown }).message;
    if (typeof m === "string") return m;
  }
  return String(err);
}

/**
 * The names browsers give a refusal for want of room. Chromium, WebKit and
 * Gecko all throw a `QuotaExceededError` DOMException from the private file
 * system's `write`, `truncate` and `createSyncAccessHandle` at the quota;
 * Gecko's internal names for a full disk or a reached quota can surface
 * unmapped in some paths, so they count as well.
 */
const QUOTA_NAMES = new Set([
  "QuotaExceededError",
  "NS_ERROR_DOM_QUOTA_EXCEEDED_ERR",
  "NS_ERROR_DOM_QUOTA_REACHED",
  "NS_ERROR_FILE_NO_DEVICE_SPACE",
  "NS_ERROR_FILE_DISK_FULL",
]);

/**
 * Whether a thrown value is the browser refusing for want of room: one of
 * the names above, the legacy DOMException code 22 (QUOTA_EXCEEDED_ERR), or
 * an unnamed failure whose message says the quota or the disk is full (an
 * `UnknownError` or `InvalidStateError` that some engines throw when the
 * underlying file system reports no space).
 */
export function isQuotaThrown(err: unknown): boolean {
  const name = thrownName(err);
  if (name !== null && QUOTA_NAMES.has(name)) return true;
  // DOMException's code 22 is QUOTA_EXCEEDED_ERR; other exceptions' codes are their own
  if (typeof DOMException !== "undefined" && err instanceof DOMException && err.code === 22) {
    return true;
  }
  if (name === "UnknownError" || name === "InvalidStateError" || name === "OperationError") {
    return /\bquota\b|no space|disk (is )?full|not enough (disk )?space/i.test(thrownMessage(err));
  }
  return false;
}

/** What the store was doing at the browser when the browser threw. */
export interface BackendContext {
  /** The browser call: `write`, `createSyncAccessHandle`, `getFileHandle`, ... */
  readonly op: string;
  /** The backend's own file name (`s000412`). */
  readonly file?: string;
  /** Synchronous handles the backend held open at the time. */
  readonly openHandles?: number;
  /** Offset and length of a read or write; the size asked for by a truncate. */
  readonly at?: number;
  readonly bytes?: number;
  /** The file's size before the call, when known. */
  readonly size?: number;
  /** How long the call took before it threw, in milliseconds. */
  readonly ms?: number;
}

/**
 * A browser call failed. Keeps the browser's own exception (its `name` is
 * this error's name, so callers that look at names see the browser's) and
 * what the backend was doing.
 */
export class BackendFailure extends Error {
  readonly thrown: unknown;
  readonly context: BackendContext;
  constructor(thrown: unknown, context: BackendContext) {
    super(thrownMessage(thrown));
    this.name = thrownName(thrown) ?? "Error";
    this.thrown = thrown;
    this.context = context;
  }
}

/**
 * The store could not get a handle on every one of its files at start, in
 * this session: another tab, window or worker of the site holds places, a
 * page only just reloaded has not let go of them, a refusal lingers on a
 * file, (rarely) the store holds more files than the browser lets a site
 * hold open, or a file failed to open for another reason. Nothing is held;
 * `reader` can read the files a batch at a time and write nothing.
 * `opened`: how many handles the start held when the browser refused (or
 * when a file failed another way).
 */
export class HandleShortage extends Error {
  readonly opened: number;
  readonly files: number;
  readonly reader: BackendReader;
  constructor(opened: number, files: number, reader: BackendReader) {
    super(`the browser refused a handle with ${opened} held, of the store's ${files} files`);
    this.name = "HandleShortage";
    this.opened = opened;
    this.files = files;
    this.reader = reader;
  }
}

/**
 * A new file the backend did not ask the browser for: the browser refused
 * one for want of places in this session and nothing of the store's has
 * been let go of since (asking again would only spoil another file).
 */
export class PlacesWithheld extends Error {
  constructor(file: string) {
    super(`${file} was not asked for: the browser refused a place earlier and none was let go of`);
    this.name = "PlacesWithheld";
  }
}

/**
 * A number the backend will not make a new file under in this session: an
 * empty file a refused creation left is there, and asking for it may be
 * refused again. The store takes the next number.
 */
export class SlotTaken extends Error {
  constructor(file: string) {
    super(`${file} is an empty file left by a refused creation: not asked for`);
    this.name = "SlotTaken";
  }
}

/** The browser refused to remove a file; the backend let go of it and the file is kept. */
export class RemovalRefused extends Error {
  readonly thrown: unknown;
  constructor(file: string, thrown: unknown) {
    super(`removing ${file} was refused (${thrownDetail(thrown)}): let go of, kept`);
    this.name = "RemovalRefused";
    this.thrown = thrown;
  }
}

/** A write was asked for in a session that may only read: a fault of the code, never shown as a store error. */
export class ReadOnlySession extends Error {
  constructor(op: string, file: string) {
    super(`${op} of ${file} in a session that only reads`);
    this.name = "ReadOnlySession";
  }
}

/** The store holds a file written by a newer version of WebMUSH: it is not opened at all. */
export class NewerStore extends Error {
  constructor(file: string, version: number) {
    super(`${file} holds a header of version ${version}, newer than this WebMUSH reads`);
    this.name = "NewerStore";
  }
}

/**
 * The pack the store's pointer names (pack.ts) could not be read whole as it
 * was written. The store is not opened for use, because files would be
 * missing from it and a later pack would leave them out for good.
 */
export class PackUnreadable extends Error {
  constructor(file: string, why: string) {
    super(`${file}, which holds the player's small files, could not be read whole: ${why}`);
    this.name = "PackUnreadable";
  }
}

/** The player's sentence for a store a newer WebMUSH wrote. */
export const NEWER_STORE_SENTENCE =
  "Your files here were saved by a newer version of WebMUSH, " +
  "which this version cannot read, so it has not opened them; nothing has been changed. Reload " +
  "the page to get the newer version (close every other tab of this site first).";

/** A backend failure's context in words, for logs. */
export function contextText(c: BackendContext): string {
  const parts = [`${c.op}${c.file === undefined ? "" : ` of ${c.file}`}`];
  if (c.at !== undefined) parts.push(`at ${c.at}`);
  if (c.bytes !== undefined) parts.push(`${c.bytes} bytes`);
  if (c.size !== undefined) parts.push(`file size ${c.size}`);
  if (c.openHandles !== undefined) parts.push(`${c.openHandles} handles open`);
  if (c.ms !== undefined) parts.push(`after ${c.ms} ms`);
  return parts.join(", ");
}

/** A thrown value for logs: the browser's exception name and message, and a backend failure's context. */
export function thrownDetail(err: unknown): string {
  if (err instanceof BackendFailure) {
    const name = thrownName(err.thrown) ?? "(no name)";
    return `${name}: ${err.message}; during ${contextText(err.context)}`;
  }
  return `${thrownName(err) ?? "(no name)"}: ${thrownMessage(err)}`;
}

/**
 * A backend method threw: a refusal for want of room gives "No space left
 * on device", anything else "Input/output error". The detail keeps the
 * browser's exception name and message, what the backend was doing (a
 * `BackendFailure`'s context) and `where` (the store's own state), for the
 * engine's log; the player sees only `plainReason`.
 */
export function fromThrown(err: unknown, what: string, where?: string): StorageError {
  const store = where === undefined || where === "" ? "" : `; ${where}`;
  const said = `${thrownDetail(err)}${store}`;
  if (isQuotaThrown(err)) {
    return fail(ENOSPC, `${what}: the browser's quota is reached (${said})`);
  }
  return fail(EIO, `${what}: ${said}`);
}

/** Errors whose detail is already a plain sentence for the player (see `refuse`). */
const PLAIN = new WeakSet<StorageError>();

/**
 * An error whose detail is a plain sentence the page may show as it is (an
 * import that cannot place a file, a damaged zip). Scripts still see the C
 * library's text in `message`, as for any other error.
 */
export function refuse(errno: Errno, sentence: string): StorageError {
  const e = fail(errno, sentence);
  PLAIN.add(e);
  return e;
}

/**
 * An error as a plain sentence for the player: a refusal's own sentence, or
 * one made from the error number, naming `name` (what the player named)
 * when given. Never the C library's text or the detail written for logs,
 * which name the store's internals.
 */
export function plainReason(e: StorageError, name?: string): string {
  if (PLAIN.has(e)) return e.detail;
  const it = name === undefined || name === "" ? null : name;
  switch (e.errno) {
    case ENOENT:
      return it === null ? "There is no such file or folder." : `There is no file or folder ${it}.`;
    case EACCES:
      return it === null
        ? "The file is in use or is a folder, so it cannot be changed."
        : `${it} is in use or is a folder, so it cannot be changed.`;
    case EEXIST:
      return it === null
        ? "A file or folder of that name is there already."
        : `${it} is there already.`;
    case EINVAL:
      return it === null
        ? "That name cannot be used: Windows does not allow it."
        : `${it} cannot be used as a name: Windows does not allow it.`;
    case ENOSPC:
      return "The browser's storage for this site is full.";
    case EIO:
      return it === null
        ? "The browser's storage could not read or write the file."
        : `The browser's storage could not read or write ${it}.`;
    case ENAMETOOLONG:
      return "The name is too long.";
    case ENOTEMPTY:
      return "The folder is not empty.";
    case ENOTDIR:
      return "A file is where a folder was expected.";
    case EISDIR:
      return it === null ? "That is a folder, not a file." : `${it} is a folder, not a file.`;
    case EMFILE:
      return "Too many files are open.";
    case EBADF:
    case EPERM:
      return "The store does not allow that.";
  }
}
