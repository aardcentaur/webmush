// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The world functions the store implements, as registries
// (engine/api/world.ts):
//
// - `STORAGE_REGISTRY`, which needs nothing but its arguments: GetGlobalOption,
//   GetGlobalOptionList and utils.reload_global_prefs;
// - `createStorageRegistry`, made per session on that session's store:
//   ChangeDir;
// - `createDatabaseRegistry`, the Database* family on one table of databases
//   (database.ts); `createDatabaseFunctions`, the same family for a running
//   engine: one table per VM host, on that host's SQLite calls.

import type { ByteString, Storage } from "../api/storage.ts";
import type { LuaValue, VmHost } from "../api/vm.ts";
import type {
  WorldArg,
  WorldContext,
  WorldEntry,
  WorldQualifiedName,
  WorldRegistry,
  WorldReturn,
} from "../api/world.ts";
import {
  type DatabaseList,
  Databases,
  type DatabaseValue,
  DEFAULT_OPEN_FLAGS,
} from "./database.ts";
import { globalOption, globalOptionNames } from "./global-options.ts";
import { Store } from "./store.ts";

/** A string argument as a byte string (names arrive as one, other strings as bytes). */
function byteString(a: WorldArg): ByteString {
  if (typeof a === "string") return a;
  if (a instanceof Uint8Array) {
    let s = "";
    for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]!);
    return s;
  }
  return typeof a === "number" ? String(a) : "";
}

/** A string argument as bytes. */
function bytesOf(a: WorldArg): Uint8Array {
  if (a instanceof Uint8Array) return a.slice();
  const s = byteString(a);
  return Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
}

const num = (a: WorldArg): number => (typeof a === "number" ? a : 0);

function entries(
  impls: Record<string, (c: WorldContext, a: readonly WorldArg[]) => WorldReturn>,
): Partial<Record<WorldQualifiedName, WorldEntry>> {
  const out: Partial<Record<WorldQualifiedName, WorldEntry>> = {};
  for (const [name, implementation] of Object.entries(impls)) {
    out[`world.${name}`] = { status: "done", implementation };
  }
  return out;
}

// ------------------------------------------------------------ global options

/** The functions of `STORAGE_REGISTRY`, by the name a script sees. */
export const STORAGE_STATIC_FUNCTIONS: readonly string[] = [
  "GetGlobalOption",
  "GetGlobalOptionList",
  "utils.reload_global_prefs",
];

/** The store's functions that need no session. */
export const STORAGE_REGISTRY: WorldRegistry = {
  owner: "storage",
  functions: {
    ...entries({
      GetGlobalOption: (_c, a) => {
        const v = globalOption(byteString(a[0]));
        return v === undefined ? null : v;
      },
      GetGlobalOptionList: () => {
        const array: LuaValue[] = globalOptionNames().map((n) =>
          Uint8Array.from(n, (c) => c.charCodeAt(0)),
        );
        return { kind: "table", array, keyed: [] };
      },
    }),
    // MUSHclient reads its preferences database again; WebMUSH's answers are
    // fixed, so there is nothing to read and, as in MUSHclient, nothing is
    // returned.
    "utils.reload_global_prefs": { status: "done", implementation: () => undefined },
  },
};

// ------------------------------------------------------------ the working folder

/**
 * The current folder, as GetInfo(68) reports it: `C:\MUSHclient\` until a
 * script calls ChangeDir, always ending in `\`.
 */
export function workingFolder(storage: Storage): ByteString {
  if (storage instanceof Store) return storage.currentFolder();
  const p = storage.fullPath(".");
  if (typeof p !== "string") return storage.installFolder;
  return p.endsWith("\\") ? p : p + "\\";
}

/**
 * `_chdir` on the store, as ChangeDir calls it: true when `path` named an
 * existing folder, which relative paths now start at.
 */
export function changeDir(storage: Storage, path: ByteString): boolean {
  if (!(storage instanceof Store)) return false;
  return storage.changeDir(path) === undefined;
}

/** The functions of `createStorageRegistry`, by the name a script sees. */
export const STORAGE_SESSION_FUNCTIONS: readonly string[] = ["ChangeDir"];

/** What a session's storage registry works on. */
export interface StorageRegistrySetup {
  readonly storage: Storage;
}

/** The store's functions that act on one session's store. */
export function createStorageRegistry(setup: StorageRegistrySetup): WorldRegistry {
  return {
    owner: "storage",
    functions: entries({
      // MUSHclient returns its C++ `true` or `false` as a number
      ChangeDir: (_c, a) => (changeDir(setup.storage, byteString(a[0])) ? 1 : 0),
    }),
  };
}

// ------------------------------------------------------------ Database*

/** The Database* functions, by the name a script sees. */
export const DATABASE_FUNCTIONS: readonly string[] = [
  "DatabaseChanges",
  "DatabaseClose",
  "DatabaseColumnName",
  "DatabaseColumnNames",
  "DatabaseColumnText",
  "DatabaseColumnType",
  "DatabaseColumnValue",
  "DatabaseColumnValues",
  "DatabaseColumns",
  "DatabaseError",
  "DatabaseExec",
  "DatabaseFinalize",
  "DatabaseGetField",
  "DatabaseInfo",
  "DatabaseLastInsertRowid",
  "DatabaseList",
  "DatabaseOpen",
  "DatabasePrepare",
  "DatabaseReset",
  "DatabaseStep",
  "DatabaseTotalChanges",
];

/** A Database* result in the binding's value forms. */
function value(v: DatabaseValue): WorldReturn {
  if (v === null || typeof v !== "object" || v instanceof Uint8Array) return v;
  return listToTable(v);
}

/** A list as a Lua table with keys 1..n; a nil value leaves a hole. */
function listToTable(list: DatabaseList): LuaValue {
  return { kind: "table", array: list.items, keyed: [] };
}

/** The Database* functions on one table of databases. */
export function createDatabaseRegistry(databases: Databases): WorldRegistry {
  return databaseRegistry(() => databases);
}

/** The Database* functions of a running engine. */
export interface DatabaseFunctions {
  readonly registry: WorldRegistry;
  /** The table of databases for calls made from `host`'s Lua (made on first use). */
  forHost(host: VmHost): Databases;
  /**
   * Closes every database of every host seen, as a world closing does, and
   * forgets the tables. A host that has died has nothing left to close: its
   * connections went with it.
   */
  closeAll(): void;
}

/**
 * The Database* functions for a world: one table of databases shared by the
 * world's script and its plugins, on the SQLite calls of the VM host they run
 * on. When the host is replaced (the module died), the new host starts with an
 * empty table: the old connections ended with the old module, and their handles
 * mean nothing to the new one.
 */
export function createDatabaseFunctions(): DatabaseFunctions {
  const tables = new Map<VmHost, Databases>();
  const forHost = (host: VmHost): Databases => {
    let t = tables.get(host);
    if (t === undefined) {
      t = new Databases(host.sqlite);
      tables.set(host, t);
    }
    return t;
  };
  return {
    registry: databaseRegistry((c) => forHost(c.host)),
    forHost,
    closeAll() {
      for (const t of tables.values()) {
        try {
          t.closeAll();
        } catch {
          // a dead host: nothing to close
        }
      }
      tables.clear();
    },
  };
}

function databaseRegistry(tableOf: (c: WorldContext) => Databases): WorldRegistry {
  const n = byteString;
  return {
    owner: "storage",
    functions: entries({
      DatabaseOpen: (c, a) =>
        tableOf(c).open(n(a[0]), n(a[1]), a[2] === undefined ? DEFAULT_OPEN_FLAGS : num(a[2])),
      DatabaseClose: (c, a) => tableOf(c).close(n(a[0])),
      DatabasePrepare: (c, a) => tableOf(c).prepare(n(a[0]), bytesOf(a[1])),
      DatabaseFinalize: (c, a) => tableOf(c).finalize(n(a[0])),
      DatabaseReset: (c, a) => tableOf(c).reset(n(a[0])),
      DatabaseColumns: (c, a) => tableOf(c).columns(n(a[0])),
      DatabaseStep: (c, a) => tableOf(c).step(n(a[0])),
      DatabaseError: (c, a) => tableOf(c).error(n(a[0])),
      DatabaseColumnName: (c, a) => tableOf(c).columnName(n(a[0]), num(a[1])),
      DatabaseColumnText: (c, a) => tableOf(c).columnText(n(a[0]), num(a[1])),
      DatabaseColumnValue: (c, a) => tableOf(c).columnValue(n(a[0]), num(a[1])),
      DatabaseColumnValues: (c, a) => value(tableOf(c).columnValues(n(a[0]))),
      DatabaseColumnNames: (c, a) => value(tableOf(c).columnNames(n(a[0]))),
      DatabaseColumnType: (c, a) => tableOf(c).columnType(n(a[0]), num(a[1])),
      DatabaseTotalChanges: (c, a) => tableOf(c).totalChanges(n(a[0])),
      DatabaseChanges: (c, a) => tableOf(c).changes(n(a[0])),
      DatabaseGetField: (c, a) => tableOf(c).getField(n(a[0]), bytesOf(a[1])),
      DatabaseLastInsertRowid: (c, a) => tableOf(c).lastInsertRowid(n(a[0])),
      DatabaseList: (c) => value(tableOf(c).list()),
      DatabaseInfo: (c, a) => value(tableOf(c).info(n(a[0]), num(a[1]))),
      DatabaseExec: (c, a) => tableOf(c).exec(n(a[0]), bytesOf(a[1])),
    }),
  };
}
