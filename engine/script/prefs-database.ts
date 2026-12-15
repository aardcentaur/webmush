// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's global preferences database (`mushclient_prefs.sqlite`,
// `GetInfo (82)`), which plugins may open and query. MUSHclient makes it
// when it first starts (CMUSHclientApp::InitInstance): a table `control`
// holding `database_version` 1, a table `prefs` of every global preference
// by name, and an empty table `worlds` (where it later keeps window
// positions). WebMUSH makes the same file in the store, once, with the
// values `GetGlobalOption` answers, which are fixed; a file already there is
// left as it is (MUSHclient would read its preferences from it, WebMUSH does
// not).

import type { Storage } from "../api/storage.ts";
import type { SqliteCalls } from "../api/vm.ts";
import { isError } from "../storage/errors.ts";
import { GLOBAL_OPTIONS } from "../storage/global-options.ts";
import { bytes } from "./bytes.ts";

/** `PREFERENCES_DATABASE_FILE`. */
export const PREFERENCES_DATABASE_FILE = "mushclient_prefs.sqlite";

const SQLITE_OK = 0;
/** `SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE`, as `sqlite3_open` opens. */
const OPEN_CREATE = 0x2 | 0x4;

/** A text value in SQL, its quotes doubled (`db_write_string`). */
function quoted(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * The SQL that makes the database as a first start of MUSHclient does: the
 * tables, the version, and every preference (`PopulateDatabase`: numbers
 * unquoted, text quoted).
 */
export function preferencesSql(): string {
  const rows = GLOBAL_OPTIONS.map(
    (o) =>
      `INSERT INTO prefs (name, value) VALUES (${quoted(o.name)}, ${
        typeof o.value === "number" ? String(o.value) : quoted(o.value)
      });`,
  );
  return [
    "BEGIN TRANSACTION;",
    "DROP TABLE IF EXISTS control;",
    "CREATE TABLE control (name VARCHAR(10) NOT NULL PRIMARY KEY, value INT NOT NULL );",
    "INSERT INTO control (name, value) VALUES ('database_version', 1);",
    "DROP TABLE IF EXISTS prefs;",
    "CREATE TABLE prefs (name VARCHAR(50) NOT NULL PRIMARY KEY, value TEXT NOT NULL ); ",
    "DROP TABLE IF EXISTS worlds;",
    "CREATE TABLE worlds (name VARCHAR(50) NOT NULL PRIMARY KEY, value TEXT NOT NULL ); ",
    ...rows,
    "COMMIT;",
  ].join("\n");
}

/**
 * Makes the preferences database at `path` (a full path) unless a file is
 * there already. Returns false when it could not be made (the store is
 * full or refused it); scripts then find no such file, as they would find
 * an unreadable one.
 */
export function ensurePreferencesDatabase(
  storage: Storage,
  sqlite: SqliteCalls,
  path: string,
): boolean {
  if (!isError(storage.stat(path))) return true;
  const { rc, db } = sqlite.open(bytes(path), OPEN_CREATE);
  if (rc !== SQLITE_OK) {
    if (db !== 0) sqlite.close(db);
    return false;
  }
  const done = sqlite.exec(db, bytes(preferencesSql())) === SQLITE_OK;
  if (!done) sqlite.exec(db, bytes("ROLLBACK;"));
  sqlite.close(db);
  return done;
}
