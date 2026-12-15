// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * Force-included into SQLite's amalgamation with
 * -DSQLITE_JSON_MAX_DEPTH=webmush_json_max_depth, so that SQLite's JSON
 * nesting limit is a variable the module sets (src/sqlite_service.c)
 * instead of the constant 1,000. SQLite compares nesting with it at run
 * time only; its source is not edited.
 */
extern int webmush_json_max_depth;
