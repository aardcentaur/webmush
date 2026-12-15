// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * sqlite_service.c -- SQLite's C interface for the host, for MUSHclient's
 * own Database* world functions, which call SQLite directly rather than
 * through Lua's sqlite3 library. One export per SQLite function they use;
 * each takes and returns what the SQLite function does, with the results
 * that C returns through pointers written to memory the host gives.
 *
 * Every connection opened here is set up as Lua's sqlite3 library sets up
 * its own: the same file layer (the host's store once one is attached, as
 * the default file layer) and the same expression-depth limit
 * (webmush_get_sqlite_exprdepth, set per browser engine at start-up), because
 * a deep expression exhausts the same stack whoever compiles it.
 *
 * Every connection in the module, Lua's included, also gets a limit on the
 * length of a LIKE or GLOB pattern (webmush_sqlite_setup, registered as an
 * automatic extension, so no third-party source changes). SQLite matches a
 * pattern by recursion, one level per wildcard ("%a%a%a..."), up to its
 * stock limit of 50,000 bytes: about 4,700 levels exhaust Node's stack and
 * kill the module, from a one-line query. Each level needs at least two
 * bytes of pattern, so a pattern of at most twice the expression depth
 * nests at most as deep as an expression may; a level of the matcher takes
 * less stack than a level of an expression. Longer patterns get SQLite's own
 * error, "LIKE or GLOB pattern too complex".
 *
 * Two more of SQLite's nesting limits follow from the expression depth in
 * the same way, because each is a recursion of its own: the number of terms
 * in a compound SELECT (code is generated for a chain of UNIONs by one
 * level of recursion per term; stock 500) is held to the expression depth,
 * and the nesting of JSON text (parsed by recursion; stock 1,000) to twice
 * it. A term of a compound takes less stack than an expression level, a
 * level of JSON about a third; in Node with Chromium's stack (the kill
 * attempts) 500 terms survived from the deepest Lua nesting by less than
 * half, and with a stack like Safari's a chain of 270 terms and JSON 657
 * deep killed the module from Lua nested 30 deep.
 *
 * No Lua code can run on the host's connections: the host never hands
 * their pointers to Lua, and nothing here registers an SQL function, a
 * collation, an authoriser, a commit or update hook or a busy handler that
 * could call back. The callbacks installed are the progress handler below,
 * which reads the stop request and nothing else, and the automatic
 * extension, which sets a limit and that handler. So no Lua nesting is
 * charged for them.
 *
 * Stopping: every connection, Lua's included, runs with SQLite's progress
 * handler polling the page's stop request (the same request the Lua stop
 * check reads) every PROGRESS_OPS virtual-machine instructions. A stop seen
 * there ends the statement with SQLite's own SQLITE_INTERRUPT (9,
 * "interrupted") and marks the outermost run as stopped, so the Lua script
 * that ran the statement, or called the world function that did, is stopped
 * at its next check. Without it a long statement could not be stopped, and
 * a stop asked for during it was lost if the script ended soon after. A
 * script that sets its own progress handler on a connection (Lua's
 * db:progress_handler) replaces this one on that connection, as SQLite
 * allows one per connection; the Lua stop check still runs in its handler.
 * A step or exec through the host made while no Lua runs counts as a run of
 * its own, which the page can stop the same way.
 */
#include <stdint.h>
#include <string.h>
#include <emscripten.h>
#include "sqlite3.h"

/* patch 08 (lsqlite3.c): the expression depth set at start-up */
int webmush_get_sqlite_exprdepth(void);
/* vm.c: the stop check's run bracket and poll */
void webmush_service_enter(void);
void webmush_service_leave(void);
int webmush_service_poll_stop(void);

/* Instructions between two polls of the stop request. A poll reads one
   word of shared memory through JavaScript; at a few hundred nanoseconds
   per 1,000 instructions it costs little, and a stop is seen within a
   fraction of a millisecond of a statement's work. */
#define PROGRESS_OPS 1000

static int progress(void *unused) {
  (void)unused;
  return webmush_service_poll_stop();
}

/* SQLite calls this for every connection it opens, before the open
   returns (an automatic extension). */
/* SQLite's JSON nesting limit (the amalgamation is compiled with
   -DSQLITE_JSON_MAX_DEPTH=webmush_json_max_depth); set below from the
   expression depth, never above SQLite's own 1,000. */
int webmush_json_max_depth = 1000;

static int connection_setup(sqlite3 *db, char **message, const void *api) {
  int depth = webmush_get_sqlite_exprdepth();
  (void)message; (void)api;
  if (depth > 0) {
    sqlite3_limit(db, SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 2 * depth);
    sqlite3_limit(db, SQLITE_LIMIT_COMPOUND_SELECT, depth);
    webmush_json_max_depth = 2 * depth < 1000 ? 2 * depth : 1000;
  }
  sqlite3_progress_handler(db, PROGRESS_OPS, progress, NULL);
  return SQLITE_OK;
}

/* Registers connection_setup for every connection opened from now on.
   Called before the first connection of each kind (vm_new for Lua's,
   vm_sqlite_open for the host's); registering again changes nothing. */
void webmush_sqlite_setup(void) {
  sqlite3_auto_extension((void (*)(void))connection_setup);
}

/* sqlite3_open_v2(filename, &db, flags, NULL). Writes the connection to
   *out (it may be non-NULL when the result is not SQLITE_OK: the caller
   closes it). */
EMSCRIPTEN_KEEPALIVE
int vm_sqlite_open(const char *filename, int flags, sqlite3 **out) {
  sqlite3 *db = NULL;
  int rc;
  webmush_sqlite_setup();
  rc = sqlite3_open_v2(filename, &db, flags, NULL);
  if (db != NULL) {
    int depth = webmush_get_sqlite_exprdepth();
    if (depth > 0) sqlite3_limit(db, SQLITE_LIMIT_EXPR_DEPTH, depth);
  }
  *out = db;
  return rc;
}

EMSCRIPTEN_KEEPALIVE
int vm_sqlite_close(sqlite3 *db) {
  return sqlite3_close(db);
}

/* sqlite3_prepare_v2(db, sql, -1, &stmt, &tail): the first statement of
   the NUL-terminated `sql`. Writes the statement to *out (NULL when the SQL
   held none or did not compile). */
EMSCRIPTEN_KEEPALIVE
int vm_sqlite_prepare(sqlite3 *db, const char *sql, sqlite3_stmt **out) {
  sqlite3_stmt *stmt = NULL;
  const char *tail = NULL;
  int rc = sqlite3_prepare_v2(db, sql, -1, &stmt, &tail);
  *out = stmt;
  return rc;
}

EMSCRIPTEN_KEEPALIVE
int vm_sqlite_finalize(sqlite3_stmt *stmt) {
  return sqlite3_finalize(stmt);
}

EMSCRIPTEN_KEEPALIVE
int vm_sqlite_reset(sqlite3_stmt *stmt) {
  return sqlite3_reset(stmt);
}

EMSCRIPTEN_KEEPALIVE
int vm_sqlite_step(sqlite3_stmt *stmt) {
  int rc;
  webmush_service_enter();
  rc = sqlite3_step(stmt);
  webmush_service_leave();
  return rc;
}

/* sqlite3_exec(db, sql, NULL, NULL, NULL): every statement of the
   NUL-terminated `sql`, no row callback, no message returned. */
EMSCRIPTEN_KEEPALIVE
int vm_sqlite_exec(sqlite3 *db, const char *sql) {
  int rc;
  webmush_service_enter();
  rc = sqlite3_exec(db, sql, NULL, NULL, NULL);
  webmush_service_leave();
  return rc;
}

EMSCRIPTEN_KEEPALIVE
int vm_sqlite_column_count(sqlite3_stmt *stmt) {
  return sqlite3_column_count(stmt);
}

EMSCRIPTEN_KEEPALIVE
int vm_sqlite_column_type(sqlite3_stmt *stmt, int i) {
  return sqlite3_column_type(stmt, i);
}

EMSCRIPTEN_KEEPALIVE
int vm_sqlite_column_int(sqlite3_stmt *stmt, int i) {
  return sqlite3_column_int(stmt, i);
}

EMSCRIPTEN_KEEPALIVE
double vm_sqlite_column_double(sqlite3_stmt *stmt, int i) {
  return sqlite3_column_double(stmt, i);
}

/* sqlite3_column_text, then sqlite3_column_bytes (in that order, as
   SQLite asks): the text's address, or NULL, and its length in bytes
   written to *len, every byte included (zero bytes, and bytes that are not
   valid UTF-8, exactly as stored). */
EMSCRIPTEN_KEEPALIVE
const unsigned char *vm_sqlite_column_text(sqlite3_stmt *stmt, int i, int *len) {
  const unsigned char *s = sqlite3_column_text(stmt, i);
  *len = s == NULL ? 0 : sqlite3_column_bytes(stmt, i);
  return s;
}

/* A C string, or NULL. */
EMSCRIPTEN_KEEPALIVE
const char *vm_sqlite_column_name(sqlite3_stmt *stmt, int i) {
  return sqlite3_column_name(stmt, i);
}

EMSCRIPTEN_KEEPALIVE
int vm_sqlite_errcode(sqlite3 *db) {
  return sqlite3_errcode(db);
}

/* A C string. */
EMSCRIPTEN_KEEPALIVE
const char *vm_sqlite_errmsg(sqlite3 *db) {
  return sqlite3_errmsg(db);
}

EMSCRIPTEN_KEEPALIVE
int vm_sqlite_changes(sqlite3 *db) {
  return sqlite3_changes(db);
}

EMSCRIPTEN_KEEPALIVE
int vm_sqlite_total_changes(sqlite3 *db) {
  return sqlite3_total_changes(db);
}

/* sqlite3_last_insert_rowid, all 64 bits, written little-endian to *out. */
EMSCRIPTEN_KEEPALIVE
void vm_sqlite_last_insert_rowid(sqlite3 *db, int64_t *out) {
  *out = (int64_t)sqlite3_last_insert_rowid(db);
}
