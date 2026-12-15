// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * store.h -- the module's one import for files, shared by the C file layer
 * (store_io.c), SQLite's file layer (sqlite_vfs.c) and the directory scan
 * behind utils.readdir (compat/mswin_compat.c).
 *
 * When the host attaches a store (vm_storage_attach, before the first
 * state), every file Lua or SQLite touches goes through
 *
 *   Module.vmStore(op, a, b, c, d) -> number
 *
 * which the host implements on its Storage object. Arguments are numbers:
 * pointers and lengths into the module's memory, file handles, offsets
 * (doubles, exact to 2^53). The result is >= 0 on success and minus the
 * Windows C library's error number on failure (-2 "No such file or
 * directory", -13 "Permission denied", ...). File handles are small positive
 * numbers the host hands out; they are not the store's own numbers.
 *
 * Without a store the module keeps Emscripten's in-memory files and none of
 * these operations is called.
 */
#ifndef WEBMUSH_STORE_H
#define WEBMUSH_STORE_H

/* The C library's file calls (the store's Storage members) */
#define ST_OPEN 1       /* a path, b path length, c mode (NUL-terminated) -> handle */
#define ST_READ 2       /* a handle, b buffer, c length -> bytes read (0 at the end) */
#define ST_WRITE 3      /* a handle, b buffer, c length -> bytes written */
#define ST_SEEK 4       /* a handle, b offset, c whence (0 set, 1 cur, 2 end) -> position */
#define ST_TELL 5       /* a handle -> position */
#define ST_UNREAD 6     /* a handle, b count -> position (bytes read ahead, given back) */
#define ST_CLOSE 7      /* a handle -> 0 */
#define ST_FLUSH 8      /* a handle -> 0 (on the backend's disk) */
#define ST_REMOVE 9     /* a path, b length -> 0 */
#define ST_RENAME 10    /* a from, b length, c to, d length -> 0 */
#define ST_TMPFILE 11   /* -> handle of an anonymous file, binary, read and write */
#define ST_TMPNAME 12   /* a buffer, b capacity -> length of a fresh name (not created) */
#define ST_READDIR 13   /* a pattern, b length -> address of a listing (below), freed by C */
/* SQLite's file layer (the store's `sqlite` hooks); handles are shared with the above */
#define ST_SQL_OPEN 20      /* a path (0: anonymous), b length, c SQ_ flags -> handle */
#define ST_SQL_READ 21      /* a handle, b buffer, c length, d offset -> bytes read */
#define ST_SQL_WRITE 22     /* a handle, b buffer, c length, d offset -> 0 */
#define ST_SQL_TRUNCATE 23  /* a handle, b size -> 0 */
#define ST_SQL_SYNC 24      /* a handle -> 0 */
#define ST_SQL_SIZE 25      /* a handle -> size */
#define ST_SQL_LOCK 26      /* a handle, b level -> 1 granted, 0 busy */
#define ST_SQL_UNLOCK 27    /* a handle, b level -> 0 */
#define ST_SQL_RESERVED 28  /* a handle -> 1 or 0 */
#define ST_SQL_CLOSE 29     /* a handle -> 0 */
#define ST_SQL_DELETE 30    /* a path, b length -> 0 */
#define ST_SQL_ACCESS 31    /* a path, b length, c 0 exists / 1 read-write -> 1 or 0 */
#define ST_SQL_FULLPATH 32  /* a path, b length, c buffer, d capacity -> length */
#define ST_SQL_IDENTITY 33  /* a handle -> a number >= 1, the same for every open of one
                               file while any is open (keys the shared memory of
                               write-ahead logging, sqlite_vfs.c) */

/* ST_SQL_OPEN flags */
#define SQ_READWRITE 1
#define SQ_CREATE 2
#define SQ_EXCLUSIVE 4
#define SQ_DELETEONCLOSE 8

/* The listing ST_READDIR returns (little-endian), allocated with malloc:
 *   u32 count, then per entry
 *   u32 name length, the name's bytes, u32 attributes (_A_ bits of io.h),
 *   f64 size, f64 created, f64 accessed, f64 modified (seconds since 1970)
 */

/* Windows C library error numbers the store returns */
#define WIN_ENOENT 2
#define WIN_EIO 5
#define WIN_EBADF 9
#define WIN_EACCES 13
#define WIN_EINVAL 22
#define WIN_ENOSPC 28

/* 1 once the host attached a store (store_io.c) */
extern int webmush_store_on;

/* Module.vmStore (store_io.c) */
double webmush_store(int op, double a, double b, double c, double d);

#endif
