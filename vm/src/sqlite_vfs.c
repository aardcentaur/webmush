// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * sqlite_vfs.c -- SQLite's file layer on the host's store (store.h, the
 * ST_SQL_ operations, which the host implements with the store's `sqlite`
 * hooks). Registered as SQLite's default file layer, named "webmush", when the
 * host attaches a store; without one SQLite keeps Emscripten's.
 *
 * The store holds one copy of every file: a database SQLite has open is the
 * same file a script reads with io.open, so a script can copy it while it is
 * open.
 *
 * SQLite's own defaults are kept: a rollback journal ("-journal" beside the
 * database, deleted at commit) and a full sync of the database and the
 * journal at each commit; the store's sync puts a file on the backend's disk
 * before it returns. Locks are the store's: shared by every connection in
 * the worker, with SQLite's rules. A temporary file (no name) is an
 * anonymous file in the store's memory.
 *
 * Write-ahead logging works as on Windows, in normal and in exclusive
 * locking mode. The log ("-wal" beside the database) is an ordinary file in
 * the store. Its index, which SQLite keeps in shared memory ("-shm" on
 * other systems), lives here in the module's memory and never reaches the
 * store: one store belongs to one worker, and every connection to a file is
 * in this one module (Lua's sqlite3 connections and the host's alike), so
 * memory the module holds is shared by all of them. The index is one set of
 * regions per database file, found by the store's identity of the file,
 * which is the same for every open of it whatever the spelling of its path;
 * it is freed when the last connection unmaps it. SQLite rebuilds the index
 * from the log whenever it finds it empty or invalid, so a database that
 * arrives with a log beside it, or one left by a module that died, is
 * recovered from the log by the first connection to open it. The eight
 * locks SQLite takes on the index are kept here per file, shared or
 * exclusive, with the rules of SQLite's own Unix file layer between
 * connections of one process: a shared lock is refused while another
 * connection holds the slot exclusively, an exclusive lock while another
 * holds it in any way; nothing waits, SQLite retries or reports
 * SQLITE_BUSY.
 *
 * Randomness, sleeping, the time and extension loading are left to Emscripten's own file layer.
 */
#include <string.h>
#include "sqlite3.h"
#include "store.h"

/* The write-ahead log's index for one database file, shared by every
   connection that has mapped it. */
typedef struct Shm Shm;
struct Shm {
  double key;                 /* ST_SQL_IDENTITY of the database file */
  int refs;                   /* connections that have mapped it */
  int size;                   /* bytes in a region (SQLite asks 32 KiB) */
  int count;                  /* regions allocated */
  char **regions;             /* each allocated once, never moved */
  int locks[SQLITE_SHM_NLOCK];/* per slot: -1 exclusive, n > 0 shared by n, 0 free */
  Shm *next;
};
static Shm *shm_files = NULL;

typedef struct {
  sqlite3_file base;
  int h;
  Shm *shm;                   /* the index this connection has mapped, or NULL */
  unsigned shared;            /* slots this connection holds shared (bit per slot) */
  unsigned excl;              /* slots it holds exclusively */
} MFile;

/* the store's error number to SQLite's I/O error code */
static int io_error(double r, int code) {
  return (int)-r == WIN_ENOSPC ? SQLITE_FULL : code;
}

static int xShmUnmap(sqlite3_file *f, int deleteFlag);

static int xClose(sqlite3_file *f) {
  MFile *p = (MFile *)f;
  double r;
  xShmUnmap(f, 0);  /* SQLite unmaps before it closes; this is only a guard */
  r = webmush_store(ST_SQL_CLOSE, p->h, 0, 0, 0);
  return r < 0 ? SQLITE_IOERR_CLOSE : SQLITE_OK;
}

static int xRead(sqlite3_file *f, void *buf, int amt, sqlite3_int64 off) {
  MFile *p = (MFile *)f;
  double r = webmush_store(ST_SQL_READ, p->h, (double)(size_t)buf, amt, (double)off);
  if (r < 0) return SQLITE_IOERR_READ;
  if ((int)r < amt) {
    memset((char *)buf + (int)r, 0, (size_t)(amt - (int)r));
    return SQLITE_IOERR_SHORT_READ;
  }
  return SQLITE_OK;
}

static int xWrite(sqlite3_file *f, const void *buf, int amt, sqlite3_int64 off) {
  MFile *p = (MFile *)f;
  double r = webmush_store(ST_SQL_WRITE, p->h, (double)(size_t)buf, amt, (double)off);
  return r < 0 ? io_error(r, SQLITE_IOERR_WRITE) : SQLITE_OK;
}

static int xTruncate(sqlite3_file *f, sqlite3_int64 size) {
  MFile *p = (MFile *)f;
  double r = webmush_store(ST_SQL_TRUNCATE, p->h, (double)size, 0, 0);
  return r < 0 ? io_error(r, SQLITE_IOERR_TRUNCATE) : SQLITE_OK;
}

static int xSync(sqlite3_file *f, int flags) {
  MFile *p = (MFile *)f;
  (void)flags;
  return webmush_store(ST_SQL_SYNC, p->h, 0, 0, 0) < 0 ? SQLITE_IOERR_FSYNC : SQLITE_OK;
}

static int xFileSize(sqlite3_file *f, sqlite3_int64 *size) {
  MFile *p = (MFile *)f;
  double r = webmush_store(ST_SQL_SIZE, p->h, 0, 0, 0);
  if (r < 0) return SQLITE_IOERR_FSTAT;
  *size = (sqlite3_int64)r;
  return SQLITE_OK;
}

static int xLock(sqlite3_file *f, int level) {
  MFile *p = (MFile *)f;
  double r = webmush_store(ST_SQL_LOCK, p->h, level, 0, 0);
  if (r < 0) return SQLITE_IOERR_LOCK;
  return r > 0 ? SQLITE_OK : SQLITE_BUSY;
}

static int xUnlock(sqlite3_file *f, int level) {
  MFile *p = (MFile *)f;
  return webmush_store(ST_SQL_UNLOCK, p->h, level, 0, 0) < 0 ? SQLITE_IOERR_UNLOCK : SQLITE_OK;
}

static int xCheckReservedLock(sqlite3_file *f, int *out) {
  MFile *p = (MFile *)f;
  double r = webmush_store(ST_SQL_RESERVED, p->h, 0, 0, 0);
  if (r < 0) return SQLITE_IOERR_CHECKRESERVEDLOCK;
  *out = r > 0;
  return SQLITE_OK;
}

static int xFileControl(sqlite3_file *f, int op, void *arg) {
  (void)f; (void)op; (void)arg;
  return SQLITE_NOTFOUND;
}

/* As SQLite's Windows file layer: 4096-byte sectors; a file cannot be
   deleted while it is open (the store refuses with "Permission denied");
   writing a range never changes bytes outside it ("powersafe overwrite",
   which Windows' layer reports by default), true of the store, whose
   writes land whole or not at all when a page or the module dies. With it
   SQLite neither pads a log commit to a sector boundary nor journals the
   neighbours of a page smaller than a sector. */
static int xSectorSize(sqlite3_file *f) { (void)f; return 4096; }
static int xDeviceCharacteristics(sqlite3_file *f) {
  (void)f;
  return SQLITE_IOCAP_UNDELETABLE_WHEN_OPEN | SQLITE_IOCAP_POWERSAFE_OVERWRITE;
}

/* ---- the write-ahead log's index (shared memory) ---- */

/* xShmMap: region `n` of `size` bytes of this file's index, allocated
   (zeroed) when `extend` is set and it does not exist yet; *pp = NULL when
   it does not exist and `extend` is not set, as SQLite expects. */
static int xShmMap(sqlite3_file *f, int n, int size, int extend, void volatile **pp) {
  MFile *p = (MFile *)f;
  Shm *s = p->shm;
  *pp = NULL;
  if (s == NULL) {
    double key = webmush_store(ST_SQL_IDENTITY, p->h, 0, 0, 0);
    if (key < 1) return SQLITE_IOERR_SHMOPEN;
    for (s = shm_files; s != NULL && s->key != key; s = s->next) {}
    if (s == NULL) {
      s = (Shm *)sqlite3_malloc(sizeof(Shm));
      if (s == NULL) return SQLITE_IOERR_NOMEM;
      memset(s, 0, sizeof(Shm));
      s->key = key;
      s->next = shm_files;
      shm_files = s;
    }
    s->refs++;
    p->shm = s;
    p->shared = p->excl = 0;
  }
  if (s->size == 0) s->size = size;
  if (s->size != size) return SQLITE_IOERR_SHMSIZE;
  if (n >= s->count) {
    char **grown;
    int i;
    if (!extend) return SQLITE_OK;
    grown = (char **)sqlite3_realloc(s->regions, (int)sizeof(char *) * (n + 1));
    if (grown == NULL) return SQLITE_IOERR_NOMEM;
    s->regions = grown;
    for (i = s->count; i <= n; i++) {
      char *r = (char *)sqlite3_malloc(size);
      if (r == NULL) return SQLITE_IOERR_NOMEM;
      memset(r, 0, (size_t)size);
      s->regions[i] = r;
      s->count = i + 1;
    }
  }
  *pp = s->regions[n];
  return SQLITE_OK;
}

/* xShmLock: slots ofst .. ofst+n-1, as SQLite's Unix layer keeps them
   between connections of one process. Never waits. */
static int xShmLock(sqlite3_file *f, int ofst, int n, int flags) {
  MFile *p = (MFile *)f;
  Shm *s = p->shm;
  unsigned mask;
  int i;
  if (s == NULL || ofst < 0 || n < 1 || ofst + n > SQLITE_SHM_NLOCK) return SQLITE_IOERR_SHMLOCK;
  mask = ((1u << (ofst + n)) - 1u) & ~((1u << ofst) - 1u);
  if (flags & SQLITE_SHM_UNLOCK) {
    for (i = ofst; i < ofst + n; i++) {
      unsigned bit = 1u << i;
      if (p->excl & bit) s->locks[i] = 0;
      else if ((p->shared & bit) && s->locks[i] > 0) s->locks[i]--;
    }
    p->excl &= ~mask;
    p->shared &= ~mask;
    return SQLITE_OK;
  }
  if (flags & SQLITE_SHM_SHARED) {
    if (n != 1 || (p->excl & mask)) return SQLITE_IOERR_SHMLOCK;
    if (p->shared & mask) return SQLITE_OK;
    if (s->locks[ofst] < 0) return SQLITE_BUSY;
    s->locks[ofst]++;
    p->shared |= mask;
    return SQLITE_OK;
  }
  if (p->shared & mask) return SQLITE_IOERR_SHMLOCK;
  for (i = ofst; i < ofst + n; i++) {
    if (!(p->excl & (1u << i)) && s->locks[i] != 0) return SQLITE_BUSY;
  }
  for (i = ofst; i < ofst + n; i++) s->locks[i] = -1;
  p->excl |= mask;
  return SQLITE_OK;
}

/* xShmBarrier: one thread, so every write to the index is already seen by
   every connection. */
static void xShmBarrier(sqlite3_file *f) { (void)f; }

/* xShmUnmap: this connection lets go of the index (and of any slot it
   still holds); the last one to go frees it. There is no "-shm" file to
   delete, so `deleteFlag` changes nothing. */
static int xShmUnmap(sqlite3_file *f, int deleteFlag) {
  MFile *p = (MFile *)f;
  Shm *s = p->shm, **link;
  int i;
  (void)deleteFlag;
  if (s == NULL) return SQLITE_OK;
  for (i = 0; i < SQLITE_SHM_NLOCK; i++) {
    unsigned bit = 1u << i;
    if (p->excl & bit) s->locks[i] = 0;
    else if ((p->shared & bit) && s->locks[i] > 0) s->locks[i]--;
  }
  p->shm = NULL;
  p->shared = p->excl = 0;
  if (--s->refs > 0) return SQLITE_OK;
  for (link = &shm_files; *link != s; link = &(*link)->next) {}
  *link = s->next;
  for (i = 0; i < s->count; i++) sqlite3_free(s->regions[i]);
  sqlite3_free(s->regions);
  sqlite3_free(s);
  return SQLITE_OK;
}

static const sqlite3_io_methods METHODS = {
  2, xClose, xRead, xWrite, xTruncate, xSync, xFileSize, xLock, xUnlock,
  xCheckReservedLock, xFileControl, xSectorSize, xDeviceCharacteristics,
  xShmMap, xShmLock, xShmBarrier, xShmUnmap, 0, 0,
};

static sqlite3_vfs *base_vfs(void) { return sqlite3_vfs_find("unix"); }

static int xOpen(sqlite3_vfs *vfs, const char *name, sqlite3_file *f, int flags, int *outFlags) {
  MFile *p = (MFile *)f;
  int sq = 0;
  double r;
  (void)vfs;
  p->base.pMethods = NULL;
  p->shm = NULL;
  p->shared = p->excl = 0;
  if (flags & SQLITE_OPEN_READWRITE) sq |= SQ_READWRITE;
  if (flags & SQLITE_OPEN_CREATE) sq |= SQ_CREATE;
  if (flags & SQLITE_OPEN_EXCLUSIVE) sq |= SQ_EXCLUSIVE;
  if (flags & SQLITE_OPEN_DELETEONCLOSE) sq |= SQ_DELETEONCLOSE;
  r = webmush_store(ST_SQL_OPEN, (double)(size_t)name, name ? (double)strlen(name) : 0, sq, 0);
  if (r < 0) return SQLITE_CANTOPEN;
  p->h = (int)r;
  p->base.pMethods = &METHODS;
  if (outFlags) *outFlags = flags;
  return SQLITE_OK;
}

static int xDelete(sqlite3_vfs *vfs, const char *name, int syncDir) {
  double r;
  (void)vfs; (void)syncDir;
  r = webmush_store(ST_SQL_DELETE, (double)(size_t)name, (double)strlen(name), 0, 0);
  if (r < 0) return (int)-r == WIN_ENOENT ? SQLITE_IOERR_DELETE_NOENT : SQLITE_IOERR_DELETE;
  return SQLITE_OK;
}

static int xAccess(sqlite3_vfs *vfs, const char *name, int flags, int *out) {
  (void)vfs;
  *out = webmush_store(ST_SQL_ACCESS, (double)(size_t)name, (double)strlen(name),
                      flags == SQLITE_ACCESS_EXISTS ? 0 : 1, 0) > 0;
  return SQLITE_OK;
}

static int xFullPathname(sqlite3_vfs *vfs, const char *name, int n, char *out) {
  double r;
  (void)vfs;
  r = webmush_store(ST_SQL_FULLPATH, (double)(size_t)name, (double)strlen(name),
                   (double)(size_t)out, n - 1);
  if (r < 0) {
    /* a name the store cannot resolve is kept as given; opening it then
       fails as it does on Windows */
    size_t len = strlen(name);
    if ((int)len >= n) return SQLITE_CANTOPEN;
    memcpy(out, name, len + 1);
    return SQLITE_OK;
  }
  out[(size_t)r] = 0;
  return SQLITE_OK;
}

static int xRandomness(sqlite3_vfs *vfs, int n, char *out) {
  sqlite3_vfs *b = base_vfs();
  (void)vfs;
  return b->xRandomness(b, n, out);
}
static int xSleep(sqlite3_vfs *vfs, int us) {
  sqlite3_vfs *b = base_vfs();
  (void)vfs;
  return b->xSleep(b, us);
}
static int xCurrentTime(sqlite3_vfs *vfs, double *t) {
  sqlite3_vfs *b = base_vfs();
  (void)vfs;
  return b->xCurrentTime(b, t);
}
static void *xDlOpen(sqlite3_vfs *vfs, const char *name) {
  sqlite3_vfs *b = base_vfs();
  (void)vfs;
  return b->xDlOpen(b, name);
}
static void xDlError(sqlite3_vfs *vfs, int n, char *out) {
  sqlite3_vfs *b = base_vfs();
  (void)vfs;
  b->xDlError(b, n, out);
}
static void (*xDlSym(sqlite3_vfs *vfs, void *h, const char *sym))(void) {
  sqlite3_vfs *b = base_vfs();
  (void)vfs;
  return b->xDlSym(b, h, sym);
}
static void xDlClose(sqlite3_vfs *vfs, void *h) {
  sqlite3_vfs *b = base_vfs();
  (void)vfs;
  b->xDlClose(b, h);
}
static int xGetLastError(sqlite3_vfs *vfs, int n, char *out) {
  (void)vfs; (void)n; (void)out;
  return 0;
}
static int xCurrentTimeInt64(sqlite3_vfs *vfs, sqlite3_int64 *t) {
  sqlite3_vfs *b = base_vfs();
  (void)vfs;
  return b->xCurrentTimeInt64(b, t);
}

static sqlite3_vfs VFS = {
  2, sizeof(MFile), 512, 0, "webmush", 0,
  xOpen, xDelete, xAccess, xFullPathname,
  xDlOpen, xDlError, xDlSym, xDlClose,
  xRandomness, xSleep, xCurrentTime, xGetLastError, xCurrentTimeInt64,
  0, 0, 0,
};

/* store_io.c's vm_storage_attach: SQLite's default file layer from now on */
int webmush_sqlite_vfs_register(void) {
  return sqlite3_vfs_register(&VFS, 1) == SQLITE_OK ? 0 : -1;
}
