// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * probe.c -- TEST BUILD ONLY (vm/build/probe/webmush-vm.*, never vm/dist/).
 *
 * The hooks of the stack-depth probes, which measure how deep each library
 * can nest before the module dies. In three groups: the basic hooks (marks, a
 * line trace, PCRE and pattern-depth readouts), the nesting hooks (parser
 * levels, call marks, the limit setters, the hybrid matcher's statistics),
 * and the PCRE nested-group hooks. The exported names vm_r2_* and vm_r3_* are
 * the names the probe code calls. Notes:
 *   - vm_set_limits()'s maxccalls goes to the real run-time limit, and
 *     vm_r2_set_limits() sets it again right after, to the same value.
 *   - The _webmush table is created by vm/src/vm.c (compiled with
 *     -DWEBMUSH_PROBE), which calls webmush_probe_register() to fill it.
 *
 * The test build also differs from the production module in three
 * compile-time definitions, so the probes can search past the production
 * limits (vm/build.sh, "probe" objects):
 *   - SQLite: -DSQLITE_MAX_EXPR_DEPTH=100000 (production: SQLite's stock 1000
 *     as the ceiling; the run-time value is set by patch 08 in both);
 *   - PCRE: PARENS_NEST_LIMIT is the variable webmush_pcre_parens_limit
 *     (default 50, below) instead of the constant 50 (parens_limit.h);
 *   - lparser.c: -include vm/test/c/parse_probe.h (records the syntax level).
 */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <emscripten.h>
#include <emscripten/stack.h>

#include "lua.h"
#include "lauxlib.h"
#include "lstate.h"   /* Lua core internal: L->nCcalls */
#include "pcre.h"
#include "sqlite3.h"

/* patch 07 (lstrlib.c) */
extern int webmush_patdepth_limit, webmush_patdepth_max;
/* vm/src/pcre_glue.c, -DWEBMUSH_PROBE */
extern int webmush_pcre_norec, webmush_pcre_last_rc;
extern unsigned long webmush_pcre_reclimit, webmush_pcre_matchlimit;
int webmush_pcre_exec(const pcre *, const pcre_extra *, PCRE_SPTR, int, int, int, int *, int);
/* patch 09 (ldo.c, lparser.c) and patch 08 (lsqlite3.c) */
extern int webmush_maxccalls, webmush_cbweight, webmush_parselimit;
extern unsigned short webmush_parsebase;
extern int webmush_parsesep, webmush_parselevels;
void webmush_set_maxccalls(int); int webmush_get_maxccalls(void);
void webmush_set_cbweight(int); int webmush_get_cbweight(void);
void webmush_set_parselimit(int); int webmush_get_parselimit(void);
void webmush_set_sqlite_exprdepth(int); int webmush_get_sqlite_exprdepth(void);
/* patch 13 (lpcap.c) */
void webmush_set_lpeg_maxreclevel(int); int webmush_get_lpeg_maxreclevel(void);
/* vm/src/pcre_match_heap.c */
extern unsigned int webmush_hybrid_depth, webmush_heap_entries;
int webmush_heap_held(void);

/* ======================================================================
 * basic probe hooks
 * ====================================================================== */

/* Written by the probes as they recurse, read by JavaScript from linear
   memory -- also after the instance has died. Layout is mirrored in
   probe/attempt.mjs (int32 slots). */
static struct {
  int32_t last_nc;      /* 0: L->nCcalls at the latest _webmush.mark() */
  int32_t max_nc;       /* 1: highest nCcalls seen by mark() */
  int32_t steps;        /* 2: argument of the latest mark(n) */
  int32_t marks;        /* 3: number of mark() calls */
  int32_t line;         /* 4: current line at the latest line-hook event */
  int32_t line_nc;      /* 5: nCcalls at that event */
  int32_t line_max_nc;  /* 6: highest nCcalls seen by the line hook */
  int32_t line_events;  /* 7: number of line-hook events */
  int32_t ci_depth;     /* 8: Lua call depth (ci - base_ci) at latest mark() */
  int32_t pat_max;      /* 9: copy of webmush_patdepth_max at latest mark() */
  int32_t sp_min;       /* 10: lowest Emscripten data-stack pointer seen by mark() */
  int32_t nc_data_overflow; /* 11: nCcalls at the first mark() that found the data
                               stack pointer below the stack's end (0 = never) */
  int32_t reserved[4];
  char src[64];         /* 16..31: chunk name at the latest line event */
} probe;

EMSCRIPTEN_KEEPALIVE
void *vm_probe_area(void) { return &probe; }

EMSCRIPTEN_KEEPALIVE
uintptr_t vm_stack_base(void) { return emscripten_stack_get_base(); }
EMSCRIPTEN_KEEPALIVE
uintptr_t vm_stack_end(void) { return emscripten_stack_get_end(); }

EMSCRIPTEN_KEEPALIVE
void *vm_patdepth_max_ptr(void) { return &webmush_patdepth_max; }

EMSCRIPTEN_KEEPALIVE
void vm_probe_reset(void) { memset(&probe, 0, sizeof probe); webmush_patdepth_max = 0; }

/* maxccalls: run-time nesting limit
   patdepth:  lstrlib match() depth limit (0 = none)
   pcre_norec: 1 = NO_RECURSE build of pcre_exec
   pcre_reclimit / pcre_matchlimit: 0 = PCRE's compiled-in defaults */
EMSCRIPTEN_KEEPALIVE
void vm_set_limits(int maxccalls, int patdepth, int pcre_norec,
                   int pcre_reclimit, int pcre_matchlimit) {
  webmush_set_maxccalls(maxccalls);
  webmush_patdepth_limit = patdepth;
  webmush_pcre_norec = pcre_norec;
  webmush_pcre_reclimit = (unsigned long)pcre_reclimit;
  webmush_pcre_matchlimit = (unsigned long)pcre_matchlimit;
}

EMSCRIPTEN_KEEPALIVE
int vm_get_maxccalls(void) { return webmush_get_maxccalls(); }

/* PCRE called straight from JavaScript (no Lua frames under it). Returns
   pcre_exec's return code, or -1000 if the pattern does not compile. */
EMSCRIPTEN_KEEPALIVE
int vm_pcre_direct(const char *pattern, const char *subject, int len, int options) {
  const char *err; int erroff, rc; int ov[30];
  pcre *re = pcre_compile(pattern, options, &err, &erroff, NULL);
  pcre_extra *ex;
  if (!re) return -1000;
  ex = pcre_study(re, 0, &err);
  rc = webmush_pcre_exec(re, ex, subject, len, 0, 0, ov, 30);
  if (ex) pcre_free(ex);
  pcre_free(re);
  return rc;
}

/* _webmush.mark([n]): record nCcalls (and n) where JavaScript can read it. */
static int probe_mark(lua_State *L) {
  int nc = L->nCcalls;
  probe.last_nc = nc;
  if (nc > probe.max_nc) probe.max_nc = nc;
  probe.steps = (int32_t)luaL_optinteger(L, 1, 0);
  probe.marks++;
  probe.ci_depth = (int32_t)(L->ci - L->base_ci);
  probe.pat_max = webmush_patdepth_max;
  {
    int32_t sp = (int32_t)emscripten_stack_get_current();
    if (probe.sp_min == 0 || sp < probe.sp_min) probe.sp_min = sp;
    if (!probe.nc_data_overflow && (uintptr_t)sp < emscripten_stack_get_end())
      probe.nc_data_overflow = nc;
  }
  return 0;
}

static void probe_linehook(lua_State *L, lua_Debug *ar) {
  int nc = L->nCcalls;
  probe.line = ar->currentline;
  probe.line_nc = nc;
  if (nc > probe.line_max_nc) probe.line_max_nc = nc;
  probe.line_events++;
  if (lua_getinfo(L, "S", ar)) {
    strncpy(probe.src, ar->short_src, sizeof probe.src - 1);
    probe.src[sizeof probe.src - 1] = 0;
  }
}

/* _webmush.trace(on): line hook on this thread that records the line. */
static int probe_trace(lua_State *L) {
  if (lua_toboolean(L, 1)) lua_sethook(L, probe_linehook, LUA_MASKLINE, 0);
  else lua_sethook(L, NULL, 0, 0);
  return 0;
}

static int probe_pcre_rc(lua_State *L) {
  lua_pushinteger(L, webmush_pcre_last_rc);
  return 1;
}

static int probe_patdepth_max(lua_State *L) {
  lua_pushinteger(L, webmush_patdepth_max);
  if (lua_toboolean(L, 1)) webmush_patdepth_max = 0;  /* reset */
  return 1;
}

/* _webmush.lpeg_limit([n]) -> the lpeg capture nesting limit before the
   call; with n, sets it to n (clamped as patch 13 clamps) while scripts
   run. The module sets this limit only before its first state; a test that
   lets nested captures run until the stack runs out raises it here. */
static int probe_lpeg_limit(lua_State *L) {
  lua_pushinteger(L, webmush_get_lpeg_maxreclevel());
  if (!lua_isnoneornil(L, 1)) webmush_set_lpeg_maxreclevel((int)luaL_checkinteger(L, 1));
  return 1;
}

/* _webmush.parse_limit([n]) -> the parser's nesting limit before the call;
   with n, sets it while scripts run (the module sets it only before its
   first state). The browser measurement page raises it to find how many
   nested function definitions the browser's stack holds. */
static int probe_parse_limit(lua_State *L) {
  lua_pushinteger(L, webmush_get_parselimit());
  if (!lua_isnoneornil(L, 1)) webmush_set_parselimit((int)luaL_checkinteger(L, 1));
  return 1;
}

/* _webmush.sqlite_exprdepth([n]) -> the expression depth new SQLite
   connections get; with n, changes it for connections opened from then on
   (Lua's sqlite3 and the host's), and with it their LIKE and GLOB pattern
   limit, which follows from it. */
static int probe_sqlite_exprdepth(lua_State *L) {
  lua_pushinteger(L, webmush_get_sqlite_exprdepth());
  if (!lua_isnoneornil(L, 1)) webmush_set_sqlite_exprdepth((int)luaL_checkinteger(L, 1));
  return 1;
}

/* The start of lsqlite3's database userdata (lsqlite3.c, struct sdb): the
   state's main thread (patch 14), then the connection. */
struct probe_sdb { lua_State *L; sqlite3 *db; };

/* _webmush.sqlite_limit(db, "expr" | "like", [n]) -> that limit of one of
   Lua's sqlite3 connections before the call; with n, sets it on that
   connection only (sqlite3_limit), so that one limit can be lifted out of
   the way while every other stays as the engine set it. SQLite clamps n to
   its compile-time ceiling (expression depth 100,000 in this build; LIKE
   and GLOB pattern length 50,000 bytes). */
static int probe_sqlite_limit(lua_State *L) {
  struct probe_sdb *d = (struct probe_sdb *)luaL_checkudata(L, 1, ":sqlite3");
  const char *which = luaL_checkstring(L, 2);
  int id;
  if (strcmp(which, "expr") == 0) id = SQLITE_LIMIT_EXPR_DEPTH;
  else if (strcmp(which, "like") == 0) id = SQLITE_LIMIT_LIKE_PATTERN_LENGTH;
  else return luaL_argerror(L, 2, "expected \"expr\" or \"like\"");
  if (d->db == NULL) return luaL_error(L, "the database is closed");
  lua_pushinteger(L, sqlite3_limit(d->db, id, lua_isnoneornil(L, 3)
                                    ? -1 : (int)luaL_checkinteger(L, 3)));
  return 1;
}

static int probe_limits(lua_State *L) {
  lua_pushinteger(L, webmush_get_maxccalls());
  lua_pushinteger(L, webmush_patdepth_limit);
  lua_pushinteger(L, webmush_pcre_norec);
  lua_pushinteger(L, (lua_Integer)webmush_pcre_reclimit);
  return 4;
}

/* ======================================================================
 * nesting hooks
 * ====================================================================== */

/* probe.reserved[] slots (see probe/attempt.mjs AREA, indices 12..15) */
#define R_PARSE_LAST 0   /* syntax levels at the latest enterlevel */
#define R_PARSE_MAX  1   /* highest of those */
#define R_CALLMARKS  2   /* call-hook events recorded */

/* called by enterlevel() in patched lparser.c through webmush_parse_probe
   (parse_probe.h is force-included into lparser.c in the test build) */
void webmush_probe_parse(struct lua_State *L) {
  int lvl = webmush_parsesep ? webmush_parselevels : (int)L->nCcalls - (int)webmush_parsebase;
  probe.reserved[R_PARSE_LAST] = lvl;
  if (lvl > probe.reserved[R_PARSE_MAX]) probe.reserved[R_PARSE_MAX] = lvl;
}

EMSCRIPTEN_KEEPALIVE
void vm_r2_set_limits(int maxccalls, int parselimit, int cbweight, int sqlite_exprdepth, int hybrid_depth) {
  webmush_set_maxccalls(maxccalls);
  webmush_set_parselimit(parselimit);
  webmush_set_cbweight(cbweight);
  webmush_set_sqlite_exprdepth(sqlite_exprdepth);
  if (hybrid_depth > 0) webmush_hybrid_depth = (unsigned int)hybrid_depth;
}

static void probe_callhook(lua_State *L, lua_Debug *ar) {
  int nc = L->nCcalls;
  (void)ar;
  probe.last_nc = nc;
  if (nc > probe.max_nc) probe.max_nc = nc;
  probe.reserved[R_CALLMARKS]++;
}

static int r2_callmark(lua_State *L) {
  if (lua_toboolean(L, 1)) lua_sethook(L, probe_callhook, LUA_MASKCALL, 0);
  else lua_sethook(L, NULL, 0, 0);
  return 0;
}

/* _webmush.nccalls([thread]) -> nCcalls, baseCcalls, Lua call depth of that thread */
static int r2_nccalls(lua_State *L) {
  lua_State *T = lua_isthread(L, 1) ? lua_tothread(L, 1) : L;
  lua_pushinteger(L, T->nCcalls);
  lua_pushinteger(L, T->baseCcalls);
  lua_pushinteger(L, (lua_Integer)(T->ci - T->base_ci));
  return 3;
}

static int r2_limits(lua_State *L) {
  lua_pushinteger(L, webmush_get_maxccalls());
  lua_pushinteger(L, webmush_get_parselimit());
  lua_pushinteger(L, webmush_get_cbweight());
  lua_pushinteger(L, webmush_get_sqlite_exprdepth());
  lua_pushinteger(L, (lua_Integer)webmush_hybrid_depth);
  return 5;
}

static int r2_hybrid(lua_State *L) {
  lua_pushinteger(L, (lua_Integer)webmush_heap_entries);
  lua_pushinteger(L, webmush_heap_held());
  return 2;
}

static int r2_parse_max(lua_State *L) {
  lua_pushinteger(L, probe.reserved[R_PARSE_MAX]);
  if (lua_toboolean(L, 1)) probe.reserved[R_PARSE_MAX] = 0;
  return 1;
}

static int r2_parsing(lua_State *L) {
  lua_pushinteger(L, webmush_parsesep ? webmush_parselevels : 0);
  lua_pushboolean(L, webmush_parsesep);
  return 2;
}

/* the probe code calls this after vm_new; here vm_new has already registered
   everything (webmush_probe_register below), so it re-registers the same */
EMSCRIPTEN_KEEPALIVE
void vm_r2_init(lua_State *L) {
  static const luaL_Reg fns[] = {
    {"callmark", r2_callmark}, {"nccalls", r2_nccalls}, {"limits2", r2_limits},
    {"hybrid", r2_hybrid}, {"parse_max", r2_parse_max}, {"parsing", r2_parsing}, {NULL, NULL}
  };
  const luaL_Reg *r;
  lua_getglobal(L, "_webmush");
  if (!lua_istable(L, -1)) { lua_pop(L, 1); return; }
  for (r = fns; r->name; r++) {
    lua_pushcfunction(L, r->func);
    lua_setfield(L, -2, r->name);
  }
  lua_pop(L, 1);
}

/* called by vm/src/vm.c's vm_new (-DWEBMUSH_PROBE) with _webmush on top */
static int probe_nccalls1(lua_State *L) { lua_pushinteger(L, L->nCcalls); return 1; }
void webmush_probe_register(lua_State *L) {
  static const luaL_Reg fns[] = {
    {"mark", probe_mark}, {"nccalls", probe_nccalls1}, {"trace", probe_trace},
    {"pcre_rc", probe_pcre_rc}, {"patdepth_max", probe_patdepth_max},
    {"limits", probe_limits}, {"lpeg_limit", probe_lpeg_limit},
    {"parse_limit", probe_parse_limit}, {"sqlite_exprdepth", probe_sqlite_exprdepth},
    {"sqlite_limit", probe_sqlite_limit}, {NULL, NULL}
  };
  static const luaL_Reg fns2[] = {
    {"callmark", r2_callmark}, {"nccalls", r2_nccalls}, {"limits2", r2_limits},
    {"hybrid", r2_hybrid}, {"parse_max", r2_parse_max}, {"parsing", r2_parsing}, {NULL, NULL}
  };
  const luaL_Reg *r;
  for (r = fns; r->name; r++) {
    lua_pushcfunction(L, r->func);
    lua_setfield(L, -2, r->name);
  }
  /* and the nesting hooks, as vm_r2_init would (their nccalls replaces the
     basic one) */
  for (r = fns2; r->name; r++) {
    lua_pushcfunction(L, r->func);
    lua_setfield(L, -2, r->name);
  }
}

/* ======================================================================
 * PCRE nested-group hooks
 * ====================================================================== */

int webmush_pcre_parens_limit = 50;   /* PCRE 8.45 PARENS_NEST_LIMIT (stock 250) */

EMSCRIPTEN_KEEPALIVE
void vm_r3_set_limits(int parens_limit) {
  if (parens_limit > 0) webmush_pcre_parens_limit = parens_limit;
}

EMSCRIPTEN_KEEPALIVE
int vm_r3_parens_limit(void) {
  unsigned long v = 0;
  pcre_config(PCRE_CONFIG_PARENS_LIMIT, &v);
  return (int)v;
}

/* kind 0 "(", 1 "(?:", 2 "(?=", 3 "(?>" -- n openers, "a", n closers; kind 4
 * "((a)|b)*"-style with n groups. Compile, study, and run once on a short
 * subject. Returns 0 = compiled, > 0 = PCRE compile error code (82 = too
 * deeply nested), -1 = bad arguments / out of memory. */
EMSCRIPTEN_KEEPALIVE
int vm_r3_compile_nested(int n, int kind) {
  static const char *open[4] = {"(", "(?:", "(?=", "(?>"};
  char *p, *q;
  const char *err = NULL;
  int code = 0, off = 0, i, ov[99];
  pcre *re;
  pcre_extra *extra;
  if (n < 1 || kind < 0 || kind > 4) return -1;
  p = malloc((size_t)n * 8 + 16);
  if (p == NULL) return -1;
  q = p;
  if (kind < 4) {
    size_t ol = strlen(open[kind]);
    for (i = 0; i < n; i++) { memcpy(q, open[kind], ol); q += ol; }
    *q++ = 'a';
    for (i = 0; i < n; i++) *q++ = ')';
  } else {
    for (i = 0; i < n; i++) *q++ = '(';
    *q++ = 'a'; *q++ = ')';
    for (i = 1; i < n; i++) { memcpy(q, "|b)*", 4); q += 4; }
  }
  *q = 0;
  re = pcre_compile2(p, 0, &code, &err, &off, NULL);
  free(p);
  if (re == NULL) return code > 0 ? code : 1;
  err = NULL;
  extra = pcre_study(re, 0, &err);
  (void)webmush_pcre_exec(re, extra, "abababaaab", 10, 0, 0, ov, 99);
  if (extra) pcre_free_study(extra);
  pcre_free(re);
  return 0;
}
