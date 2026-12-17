// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The store of a thread's VM: one that refuses every operation with
// "Input/output error". A thread has no file access, but its VM must still
// have a store attached: without one the module keeps private in-memory
// files, which nothing else would see. With this one `io.open`, `loadfile`,
// `dofile`, `os.remove` and `os.tmpname` fail, SQLite cannot open a
// database, and `require` of a Lua file fails as a module that was not found.

import type { SqliteFiles, Storage, StorageError } from "../api/storage.ts";
import { EIO as EIO_ERRNO, fail } from "../storage/errors.ts";

/** The error every call gives. */
export const EIO: StorageError = fail(EIO_ERRNO, "a thread has no file access");

const refuse = (): StorageError => EIO;
const failed = (): Promise<StorageError> => Promise.resolve(EIO);

const SQLITE: SqliteFiles = {
  open: refuse,
  read: refuse,
  write: refuse,
  truncate: refuse,
  sync: refuse,
  size: refuse,
  lock: refuse,
  unlock: refuse,
  checkReservedLock: refuse,
  close: refuse,
  delete: refuse,
  access: () => false,
  fullPathname: refuse,
  identity: refuse,
};

export function refusingStorage(installFolder = "C:\\MUSHclient\\"): Storage {
  return {
    installFolder,
    open: refuse,
    read: refuse,
    write: refuse,
    seek: refuse,
    tell: refuse,
    unread: refuse,
    truncate: refuse,
    flush: refuse,
    close: refuse,
    stat: refuse,
    readdir: refuse,
    remove: refuse,
    rename: refuse,
    mkdir: refuse,
    rmdir: refuse,
    fullPath: refuse,
    deletedDefaults: refuse,
    restoreDefault: refuse,
    readFile: refuse,
    writeFile: refuse,
    sqlite: SQLITE,
    roomForNewFiles: () => 0,
    prepare: failed,
    refusalForNewFiles: refuse,
    usage: () => Promise.reject(new Error("a thread's store holds nothing")),
    exportFolder: failed,
    importEntries: failed,
    shutdown: () => Promise.resolve(),
  };
}
