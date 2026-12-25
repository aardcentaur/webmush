// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

/*
 * vm.c -- the C glue of WebMUSH's WebAssembly module: the exports the host
 * calls (vm_new, vm_new_plain, vm_run, vm_run_setup, vm_call, vm_has,
 * vm_lookup, vm_close, the limits, the result buffer, the re-entry charge,
 * image decoding), the outcome codes, the value encoding (byte format in
 * vm_internal.h), MUSHclient's dotted-name lookup, the stop check's C side
 * (patch 02 is the interpreter side), and print to JavaScript as bytes. The
 * world functions are in world.c.
 *
 * Production states have no `_webmush` global; the test build (WEBMUSH_PROBE)
 * adds one with test helpers (the probe hooks of vm/test/c/probe.c and the
 * re-entry hook `host`).
 *
 * Imports (all optional; each is a property of the Module object):
 *   Module.onLuaOutput(L, ptr, len) print(...) output: len bytes at ptr, one
 *                                   call per print, including the final "\n"
 *   Module.onLuaError(L, ptr, len)  a library failed to open in vm_new
 *   Module.bridgeRunBegin(L)        the outermost call from JS into Lua begins
 *   Module.bridgeRunEnd(L, stopped) ...and ends (stopped = 1 if a stop hit it)
 *   Module.bridgePollStop() -> 0|1  1 if the page asked to stop the current run
 *   Module.vmWorldCall(...)         a world function was called (world.c)
 *   Module.bridgeSleep(ms) -> 0|1   socket.sleep: sleep up to ms milliseconds
 *                                   (less if the page asks for a stop); 1 if
 *                                   the host slept, 0 if it has no sleep
 *                                   (luasocket_standins.c)
 *   Module.vmStore(op, a, b, c, d)  a file operation on the host's store,
 *                                   once vm_storage_attach was called (store.h)
 *   Module.vmTestHost(L, n) -> int  TEST BUILD ONLY: see _webmush.host below
 *
 * Libraries are opened in the order MUSHclient 5.07 opens them
 * (scripting/lua_scripting.cpp, CScriptEngine::OpenLuaDelayed), minus the
 * parts that are MUSHclient C++ (RegisterLuaRoutines, the progress dialog,
 * luacom). LuaBitOp is opened straight after luaL_openlibs, where LuaJIT's
 * built-in bit library would sit, so MUSHclient's own bit functions are then
 * registered into the same table on top of it, as they are in a
 * LuaJIT-based MUSHclient.
 *
 * GetNestedFunction (lookup of a dotted name) is ported from MUSHclient 5.07,
 * Utilities.cpp (GetNestedFunction, StringToVector, GetWord, trim), which is
 * Copyright (C) 2010 Nick Gammon; see
 * external/mushclient-fiendish/licences.
 */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <emscripten.h>

#include "lua.h"
#include "lauxlib.h"
#include "lualib.h"
#include "lstate.h"   /* Lua core internal: L->nCcalls, for the re-entry charge */
#include "vm_internal.h"

/* MUSHclient's helpers (no headers of their own) */
int luaopen_rex(lua_State *L);
int luaopen_bits(lua_State *L);
int luaopen_compress(lua_State *L);
int luaopen_lsqlite3(lua_State *L);
int luaopen_lpeg(lua_State *L);
/* The `bc` library: lbc_bcl.c (MUSHclient's bc library on bc 7.1.0's
   number code). */
int luaopen_bc(lua_State *L);
/* LuaBitOp */
int luaopen_bit(lua_State *L);
/* LuaSocket 3.1.0's `socket.core` (luasocket.h) and `mime.core` (mime.h),
   compiled into the module */
int luaopen_socket_core(lua_State *L);
int luaopen_mime_core(lua_State *L);
/* patch 09 (ldo.c, lparser.c) and patch 08 (lsqlite3.c) */
void webmush_set_maxccalls(int n);
void webmush_set_parselimit(int n);
void webmush_set_cbweight(int w);
void webmush_set_sqlite_exprdepth(int n);
/* patch 13 (lpcap.c) */
void webmush_set_lpeg_maxreclevel(int n);
int webmush_get_lpeg_maxreclevel(void);
void luaD_chargeccalls(lua_State *L, int n);
void luaD_unchargeccalls(lua_State *L, int n);
#ifdef WEBMUSH_PROBE
/* vm/test/c/probe.c: the test build's extra _webmush.* helpers */
void webmush_probe_register(lua_State *L);
#endif

/* The version of this module's interface (vm_version); the host refuses a
   module whose number it does not know. 14: adds AdjustColour for the host
   (vm_adjust_colour, adjust_colour.cpp). 13: adds the blend modes for the
   host (vm_blend, blend.cpp). 12: adds the Double Metaphone keys of
   a word for the host (vm_metaphone, metaphone.cpp). 11: the loaders that
   vm_run_setup hands over are LuaSocket 3.1.0's `socket.core` and
   `mime.core`. 10: adds vm_lookup, a lookup that also reports an error it
   raised, with the error. 9: adds image decoding
   for the host (vm_image_decode, image_decode.cpp). 8: adds scaled alpha blending for
   the host (vm_alpha_blend_scaled, alpha_blend.cpp). 7: adds a state with
   stock Lua only
   (vm_new_plain), vm_run_setup (a chunk that receives the loaders compiled
   into the module and the private host functions, table 2 of the world
   table), the import bridgeSleep, and LuaSocket's `socket.core` in
   the module. 6: the store answers one more
   operation, ST_SQL_IDENTITY (store.h), which keys the shared memory of
   SQLite's write-ahead log; a host without it cannot serve a database in
   that mode. 5: adds SQLite's C interface for
   the host (the vm_sqlite_* exports, sqlite_service.c). 4: adds the lpeg
   capture nesting
   limit as a start-up setting (vm_set_lpeg_limit,
   webmush_get_lpeg_maxreclevel). 3: adds files on the host's store
   (vm_storage_attach and the import vmStore, store.h) and the
   regular-expression service (vm_regex_compile, vm_regex_exec,
   vm_regex_free, regex_service.c). 2: adds the world-function binding
   (vm_world_load, vm_world_loaded, vm_world_reserve, the import
   vmWorldCall); a host that loads a world table must know it. 1: the
   interface without world functions. */
#define VM_INTERFACE_VERSION 14

#define INTERRUPT_MSG "interrupted"

/* Outcomes of vm_run and vm_call, returned and written as the first byte of
   the result buffer. Where an outcome is also a Lua status, the number is
   Lua's: 0 ok, 2 run-time error, 3 syntax, 4 memory, 5 error handler; then
   6 stopped (the stop check fired in this outermost run) and 7 missing
   (vm_call only: no such function). Payloads after the outcome byte: ok, a
   value list (the return values); error, the message (a string value) then
   the traceback (a string value) or nil; syntax, the message; the rest,
   nothing. */
#define OUT_OK 0
#define OUT_ERROR 2
#define OUT_SYNTAX 3
#define OUT_MEMORY 4
#define OUT_HANDLER 5
#define OUT_STOPPED 6
#define OUT_MISSING 7

/* Value tags, placeholder kinds and VM_MAX_DEPTH: vm_internal.h */

/* ---------------------------------------------------------------- imports */

EM_JS(void, js_output, (lua_State *L, const char *s, size_t len), {
  if (Module.onLuaOutput) Module.onLuaOutput(L, s, len);
});

EM_JS(void, js_error, (lua_State *L, const char *s, size_t len), {
  if (Module.onLuaError) Module.onLuaError(L, s, len);
});

/* 1 if the page asked to stop the current run */
EM_JS(int, js_poll_stop, (void), {
  return Module.bridgePollStop ? Module.bridgePollStop() : 0;
});

EM_JS(void, js_run_begin, (lua_State *L), {
  if (Module.bridgeRunBegin) Module.bridgeRunBegin(L);
});

EM_JS(void, js_run_end, (lua_State *L, int interrupted), {
  if (Module.bridgeRunEnd) Module.bridgeRunEnd(L, interrupted);
});

/* ------------------------------------------------------- the stop check */
/* The check is compiled into the interpreter (patch 02, lvm.c). No
   lua_sethook is ever called, so a script's own debug.sethook neither
   removes the mechanism nor is disturbed by it. The countdown counts CHECKS
   (taken backward jumps, calls, entries from C), not instructions; a C
   function call counts webmush_cweight checks, so a loop of slow C calls polls
   at least every calls_per_poll C calls whatever N is. */

#define NO_CHECKS 0x3fffffff
static int hook_n = 10000;        /* checks between polls (N); 0 = never poll */
static int stopping = 0;          /* stop seen during the current outermost run */
static int depth = 0;             /* nesting of JS -> Lua calls */

int webmush_countdown = 10000;     /* read and decremented by lvm.c */
static int calls_per_poll = 8;    /* a poll at least every this many C calls */
int webmush_cweight = 10000 / 8;   /* read by lvm.c */

static void set_weights(void) {
  int w = hook_n > 0 ? hook_n / calls_per_poll : 1;
  webmush_cweight = w > 0 ? w : 1;
}

/* called by lvm.c when the countdown runs out; 1 = raise */
int webmush_poll(lua_State *L) {
  (void)L;
  if (stopping) { webmush_countdown = 1; return 1; }
  webmush_countdown = hook_n > 0 ? hook_n : NO_CHECKS;
  if (hook_n <= 0 || !js_poll_stop()) return 0;
  stopping = 1;
  webmush_countdown = 1;   /* every later check raises again */
  return 1;
}

/* called by lvm.c after webmush_poll returned 1; does not return */
void webmush_interrupt(lua_State *L) {
  lua_pushliteral(L, INTERRUPT_MSG);
  lua_error(L);
}

static void install_check(void) {
  set_weights();
  webmush_countdown = hook_n > 0 ? hook_n : NO_CHECKS;
}

static void enter(lua_State *L) {
  if (depth++ == 0) {
    stopping = 0;
    js_run_begin(L);
  }
}

static void leave(lua_State *L) {
  if (--depth == 0) {
    int was = stopping;
    stopping = 0;
    install_check();   /* back to N for the next run */
    js_run_end(L, was);
  }
}

/* The host's SQLite calls (sqlite_service.c) take part in the same stop
   check. A step or exec is bracketed like a run, so that one made while no
   Lua runs is a run the page can stop, and one made from a world function
   counts as part of the Lua run that called it. */
void webmush_service_enter(void) { enter(NULL); }
void webmush_service_leave(void) { leave(NULL); }

/* SQLite's progress handler on the host's connections: 1 (interrupt the
   statement) once a stop has been seen in this outermost run, or when the
   page asks now. A stop seen here is the run's stop: every later check of
   the Lua run that called the statement raises, so the run ends stopped. */
int webmush_service_poll_stop(void) {
  if (stopping) return 1;
  if (hook_n <= 0 || !js_poll_stop()) return 0;
  stopping = 1;
  webmush_countdown = 1;
  return 1;
}

/* A Lua status to an outcome. `stopped` comes from the module's own flag,
   never from the message, and wins over every status: once the stop check
   has fired in this outermost run, the run is stopped, even if the script
   caught the error and finished (every later check raises again anyway).
   Call before leave(). */
static int outcome_of(int status) {
  if (stopping) return OUT_STOPPED;
  if (status == 0) return OUT_OK;
  switch (status) {
    case LUA_ERRSYNTAX: return OUT_SYNTAX;
    case LUA_ERRMEM: return OUT_MEMORY;
    case LUA_ERRERR: return OUT_HANDLER;
    default: return OUT_ERROR;
  }
}

/* -------------------------------------------------------- result buffer */
/* One buffer, owned by the module, rewritten by every vm_run, vm_call,
   vm_image_decode and vm_metaphone, and by a vm_lookup that raised. Read it
   (vm_result_ptr, vm_result_len) before the next call into the module. A
   nested call (a re-entry) finishes before the outer call writes its own
   result, so nesting does not mix them. */

static VmBuf result = { NULL, 0, 0, 0 };
#define rb (result.p)
#define rb_len (result.len)
#define rb_failed (result.failed)

/* A buffer that grew past this many bytes is freed when it is reset. */
#define VMBUF_KEEP ((size_t)1024 * 1024)

void vmbuf_reset(VmBuf *b) {
  if (b->cap > VMBUF_KEEP) {
    free(b->p);
    b->p = NULL;
    b->cap = 0;
  }
  b->len = 0;
  b->failed = 0;
}

int vmbuf_reserve(VmBuf *b, size_t n) {
  size_t cap;
  unsigned char *p;
  if (b->failed) return 0;
  if (b->len + n <= b->cap) return 1;
  cap = b->cap ? b->cap : 256;
  while (cap < b->len + n) {
    if (cap > SIZE_MAX / 2) { b->failed = 1; return 0; }
    cap *= 2;
  }
  p = (unsigned char *)realloc(b->p, cap);
  if (p == NULL) { b->failed = 1; return 0; }
  b->p = p; b->cap = cap;
  return 1;
}

void vmbuf_put(VmBuf *b, const void *src, size_t n) {
  if (!vmbuf_reserve(b, n)) return;
  memcpy(b->p + b->len, src, n);
  b->len += n;
}

void vmbuf_u8(VmBuf *b, unsigned v) { unsigned char c = (unsigned char)v; vmbuf_put(b, &c, 1); }

void vmbuf_u32(VmBuf *b, uint32_t v) {   /* little-endian */
  unsigned char c[4];
  c[0] = v & 0xff; c[1] = (v >> 8) & 0xff; c[2] = (v >> 16) & 0xff; c[3] = (v >> 24) & 0xff;
  vmbuf_put(b, c, 4);
}

void vmbuf_f64(VmBuf *b, double d) {     /* IEEE 754, little-endian (WebAssembly is) */
  vmbuf_put(b, &d, 8);
}

void vmbuf_string(VmBuf *b, const char *s, size_t len) {
  vmbuf_u8(b, T_STRING);
  vmbuf_u32(b, (uint32_t)len);
  vmbuf_put(b, s, len);
}

/* the result buffer's shorthands */
static void rb_reset(void) { vmbuf_reset(&result); }
static void rb_put(const void *src, size_t n) { vmbuf_put(&result, src, n); }
static void rb_u8(unsigned v) { vmbuf_u8(&result, v); }
static void rb_u32(uint32_t v) { vmbuf_u32(&result, v); }
static void rb_string(const char *s, size_t len) { vmbuf_string(&result, s, len); }

/* --------------------------------------------------------- value encoding */

/* Encode the value at absolute stack index idx. Raw access only (no
   metamethod runs, no Lua code). `open` is a table of the tables being
   encoded on the current path, for cycle detection. Called only inside a
   protected call (encode_body), because growing the Lua stack may raise a
   memory error. */
void vm_encode_value(VmBuf *b, lua_State *L, int idx, int open, int level) {
  switch (lua_type(L, idx)) {
    case LUA_TNIL: vmbuf_u8(b, T_NIL); break;
    case LUA_TBOOLEAN: vmbuf_u8(b, lua_toboolean(L, idx) ? T_TRUE : T_FALSE); break;
    case LUA_TNUMBER: vmbuf_u8(b, T_NUMBER); vmbuf_f64(b, (double)lua_tonumber(L, idx)); break;
    case LUA_TSTRING: {
      size_t len;
      const char *s = lua_tolstring(L, idx, &len);
      vmbuf_string(b, s, len);
      break;
    }
    case LUA_TTABLE: {
      int n, i, t;
      size_t countpos;
      uint32_t nkeyed = 0;
      if (level >= VM_MAX_DEPTH) { vmbuf_u8(b, T_PLACEHOLDER); vmbuf_u8(b, P_DEEP); break; }
      lua_pushvalue(L, idx);
      lua_rawget(L, open);
      i = lua_toboolean(L, -1);
      lua_pop(L, 1);
      if (i) { vmbuf_u8(b, T_PLACEHOLDER); vmbuf_u8(b, P_CYCLE); break; }
      luaL_checkstack(L, 4, "value too deep to encode");
      lua_pushvalue(L, idx);
      lua_pushboolean(L, 1);
      lua_rawset(L, open);
      t = lua_gettop(L) + 1;
      lua_pushvalue(L, idx);  /* the table, at t */
      /* array part: 1..n, the longest run of non-nil values from 1 */
      for (n = 0;; n++) {
        lua_rawgeti(L, t, n + 1);
        i = lua_isnil(L, -1);
        lua_pop(L, 1);
        if (i) break;
      }
      vmbuf_u8(b, T_TABLE);
      vmbuf_u32(b, (uint32_t)n);
      for (i = 1; i <= n; i++) {
        lua_rawgeti(L, t, i);
        vm_encode_value(b, L, lua_gettop(L), open, level + 1);
        lua_pop(L, 1);
      }
      /* keyed part: every other pair, in lua_next's order */
      countpos = b->len;
      vmbuf_u32(b, 0);   /* patched below */
      lua_pushnil(L);
      while (lua_next(L, t) != 0) {   /* key at -2, value at -1 */
        int skip = 0;
        if (lua_type(L, -2) == LUA_TNUMBER) {
          lua_Number k = lua_tonumber(L, -2);
          skip = k >= 1 && k <= n && k == (lua_Number)(int)k;
        }
        if (!skip) {
          int top = lua_gettop(L);
          vm_encode_value(b, L, top - 1, open, level + 1);
          vm_encode_value(b, L, top, open, level + 1);
          nkeyed++;
        }
        lua_pop(L, 1);   /* keep the key for lua_next */
      }
      if (!b->failed) {
        unsigned char *p = b->p + countpos;
        p[0] = nkeyed & 0xff; p[1] = (nkeyed >> 8) & 0xff;
        p[2] = (nkeyed >> 16) & 0xff; p[3] = (nkeyed >> 24) & 0xff;
      }
      lua_pop(L, 1);   /* the table copy */
      lua_pushvalue(L, idx);
      lua_pushnil(L);
      lua_rawset(L, open);   /* off the path: a shared table is encoded again */
      break;
    }
    case LUA_TFUNCTION: vmbuf_u8(b, T_PLACEHOLDER); vmbuf_u8(b, P_FUNCTION); break;
    case LUA_TUSERDATA: vmbuf_u8(b, T_PLACEHOLDER); vmbuf_u8(b, P_USERDATA); break;
    case LUA_TLIGHTUSERDATA: vmbuf_u8(b, T_PLACEHOLDER); vmbuf_u8(b, P_LIGHTUSERDATA); break;
    case LUA_TTHREAD: vmbuf_u8(b, T_PLACEHOLDER); vmbuf_u8(b, P_THREAD); break;
    default: vmbuf_u8(b, T_NIL); break;   /* LUA_TNONE: not reached */
  }
}

/* Protected: its arguments are the values to encode, written after the
   outcome byte already in the buffer as: u32 count, values. */
static int encode_body(lua_State *L) {
  int n = lua_gettop(L), i, open;
  lua_newtable(L);
  open = lua_gettop(L);
  rb_u32((uint32_t)n);
  for (i = 1; i <= n; i++) vm_encode_value(&result, L, i, open, 0);
  return 0;
}

/* Encode the top `n` values of L (an ok outcome) and pop them. */
static int encode_results(lua_State *L, int n) {
  int status;
  rb_reset();
  rb_u8(OUT_OK);
  lua_pushcfunction(L, encode_body);
  lua_insert(L, -(n + 1));
  status = lua_pcall(L, n, 0, 0);
  if (status != 0) lua_pop(L, 1);
  if (status != 0 || rb_failed) {
    rb_reset();
    rb_u8(OUT_MEMORY);
    return OUT_MEMORY;
  }
  return OUT_OK;
}

/* --------------------------------------------------------- value decoding */

typedef VmReader Reader;

static uint32_t rd_u32(lua_State *L, Reader *r) {
  uint32_t v;
  if (r->end - r->p < 4) luaL_error(L, "argument buffer truncated");
  v = (uint32_t)r->p[0] | ((uint32_t)r->p[1] << 8) | ((uint32_t)r->p[2] << 16) |
      ((uint32_t)r->p[3] << 24);
  r->p += 4;
  return v;
}

/* Push one encoded value. Raises (inside a protected call) on a malformed
   buffer. Placeholders are refused: nothing that cannot cross comes in. */
void vm_decode_value(lua_State *L, Reader *r, int level) {
  int tag;
  if (r->p >= r->end) luaL_error(L, "argument buffer truncated");
  tag = *r->p++;
  switch (tag) {
    case T_NIL: lua_pushnil(L); break;
    case T_FALSE: lua_pushboolean(L, 0); break;
    case T_TRUE: lua_pushboolean(L, 1); break;
    case T_NUMBER: {
      double d;
      if (r->end - r->p < 8) luaL_error(L, "argument buffer truncated");
      memcpy(&d, r->p, 8);
      r->p += 8;
      lua_pushnumber(L, (lua_Number)d);
      break;
    }
    case T_STRING: {
      uint32_t len = rd_u32(L, r);
      if ((uint32_t)(r->end - r->p) < len) luaL_error(L, "argument buffer truncated");
      lua_pushlstring(L, (const char *)r->p, len);
      r->p += len;
      break;
    }
    case T_TABLE: {
      uint32_t n, k, i;
      if (level >= VM_MAX_DEPTH) luaL_error(L, "argument nested too deeply");
      luaL_checkstack(L, 3, "argument nested too deeply");
      n = rd_u32(L, r);
      if (n > (uint32_t)(r->end - r->p)) luaL_error(L, "argument buffer truncated");
      lua_createtable(L, (int)n, 0);
      for (i = 1; i <= n; i++) {
        vm_decode_value(L, r, level + 1);
        lua_rawseti(L, -2, (int)i);
      }
      k = rd_u32(L, r);
      if (k > (uint32_t)(r->end - r->p)) luaL_error(L, "argument buffer truncated");
      for (i = 0; i < k; i++) {
        vm_decode_value(L, r, level + 1);
        vm_decode_value(L, r, level + 1);
        if (lua_isnil(L, -2)) luaL_error(L, "table key is nil");
        if (lua_type(L, -2) == LUA_TNUMBER && lua_tonumber(L, -2) != lua_tonumber(L, -2))
          luaL_error(L, "table key is NaN");
        lua_rawset(L, -3);
      }
      break;
    }
    default:
      luaL_error(L, "argument of a kind that cannot cross (tag %d)", tag);
  }
}

/* ------------------------------------------------ dotted function names */

#define SPACES " \t\r\n"

/* MUSHclient's trim(): spaces, tabs, CR and LF off both ends */
static void trim(const char **s, size_t *len) {
  while (*len > 0 && strchr(SPACES, (*s)[0]) != NULL && (*s)[0] != '\0') { (*s)++; (*len)--; }
  while (*len > 0 && strchr(SPACES, (*s)[*len - 1]) != NULL && (*s)[*len - 1] != '\0') (*len)--;
}

/* GetNestedFunction (MUSHclient 5.07, Utilities.cpp), without its message
   box: split the name on "." (StringToVector with trimming), start at the
   globals, and index with lua_gettable (so __index metamethods run, as in
   MUSHclient) while the current value is a table. Found only if every part
   was used and the result is a function. Leaves the value it reached on the
   stack and returns 1 if it is the function. Must run protected. The name
   ends at its first NUL byte, as MUSHclient's C string does. */
static int get_nested_function(lua_State *L, const char *name, size_t len) {
  const char *s = name, *dot;
  const char *nul = memchr(name, '\0', len);
  size_t rest;
  int used_all = 1;
  if (nul != NULL) len = (size_t)(nul - name);
  rest = len;
  trim(&s, &rest);
  lua_pushvalue(L, LUA_GLOBALSINDEX);
  if (rest == 0) { lua_pop(L, 1); lua_pushnil(L); return 0; }   /* no parts */
  for (;;) {
    const char *part = s;
    size_t plen;
    int last;
    dot = memchr(s, '.', rest);
    last = dot == NULL;
    plen = last ? rest : (size_t)(dot - s);
    if (!last) { rest -= plen + 1; s = dot + 1; trim(&s, &rest); }
    trim(&part, &plen);
    if (!lua_istable(L, -1)) { used_all = 0; break; }
    lua_pushlstring(L, part, plen);
    lua_gettable(L, -2);
    lua_remove(L, -2);
    /* StringToVector stops splitting when what remains is empty, so a
       trailing "." gives one final empty part, as below */
    if (last) break;
    if (rest == 0) {
      if (!lua_istable(L, -1)) { used_all = 0; break; }
      lua_pushlstring(L, "", 0);
      lua_gettable(L, -2);
      lua_remove(L, -2);
      break;
    }
  }
  return used_all && lua_isfunction(L, -1);
}

/* ------------------------------------------------------ print and errors */

/* print, as in lbaselib.c, but the line goes to JavaScript in one piece. */
static int vm_print(lua_State *L) {
  int n = lua_gettop(L), i;
  luaL_Buffer b;
  lua_getglobal(L, "tostring");
  luaL_buffinit(L, &b);
  for (i = 1; i <= n; i++) {
    const char *s;
    lua_pushvalue(L, n + 1);  /* tostring */
    lua_pushvalue(L, i);
    lua_call(L, 1, 1);
    s = lua_tostring(L, -1);
    if (s == NULL) return luaL_error(L, LUA_QL("tostring") " must return a string to "
                                        LUA_QL("print"));
    if (i > 1) luaL_addchar(&b, '\t');
    luaL_addvalue(&b);
  }
  luaL_addchar(&b, '\n');
  luaL_pushresult(&b);
  {
    size_t len;
    const char *s = lua_tolstring(L, -1, &len);
    js_output(L, s, len);
  }
  return 0;
}

static int call_open(lua_State *L, lua_CFunction f) {
  lua_pushcfunction(L, f);
  return lua_pcall(L, 0, 0, 0);
}

/* a library failed to open: its message to onLuaError, then close */
static void open_failed(lua_State *L) {
  size_t n = 0;
  const char *m = lua_tolstring(L, -1, &n);
  if (m == NULL) { m = "(error object is not a string)"; n = strlen(m); }
  js_error(L, m, n);
  lua_close(L);
}

/* The traceback of the latest string error, kept apart from the message
   (set by the error handler, read when the error outcome is written). */
static char *tb = NULL;
static size_t tb_len = 0;
static int tb_valid = 0;

static void tb_set(const char *s, size_t len) {
  char *p = (char *)realloc(tb, len ? len : 1);
  tb_valid = 0;
  if (p == NULL) return;
  tb = p;
  memcpy(tb, s, len);
  tb_len = len;
  tb_valid = 1;
}

/* The error handler of every run and call. Returns the message unchanged
   if it is a string (and records the traceback separately), a description
   if it is not. No traceback once a stop has been seen. */
static int traceback(lua_State *L) {
  size_t mlen, rlen;
  const char *msg, *r;
  tb_valid = 0;
  if (!lua_isstring(L, 1)) {
    /* non-string error object: describe it, keep it recognisable */
    if (luaL_callmeta(L, 1, "__tostring") && lua_isstring(L, -1)) return 1;
    lua_pushfstring(L, "(error object is a %s value)", luaL_typename(L, 1));
    return 1;
  }
  if (stopping) { lua_settop(L, 1); return 1; }
  lua_settop(L, 1);
  lua_getfield(L, LUA_GLOBALSINDEX, "debug");
  if (!lua_istable(L, -1)) { lua_settop(L, 1); return 1; }
  lua_getfield(L, -1, "traceback");
  if (!lua_isfunction(L, -1)) { lua_settop(L, 1); return 1; }
  lua_pushvalue(L, 1);
  lua_pushinteger(L, 2);
  lua_call(L, 2, 1);
  msg = lua_tolstring(L, 1, &mlen);
  r = lua_tolstring(L, -1, &rlen);
  if (r != NULL) {
    /* debug.traceback(msg, 2) is msg .. "\n" .. "stack traceback:..." */
    if (rlen > mlen && memcmp(r, msg, mlen) == 0 && r[mlen] == '\n')
      tb_set(r + mlen + 1, rlen - mlen - 1);
    else
      tb_set(r, rlen);
  }
  lua_settop(L, 1);
  return 1;
}

/* Write a failed outcome: error: message, traceback (string or nil);
   syntax: message; the rest carry nothing. The error value is on top. */
static void write_failure(lua_State *L, int out) {
  rb_reset();
  rb_u8(out);
  if (out == OUT_ERROR || out == OUT_SYNTAX) {
    size_t len;
    const char *msg = lua_tolstring(L, -1, &len);
    if (msg == NULL) { msg = "(error object is not a string)"; len = strlen(msg); }
    rb_string(msg, len);
    if (out == OUT_ERROR) {
      if (tb_valid) rb_string(tb, tb_len);
      else rb_u8(T_NIL);
    }
  }
  if (rb_failed) { rb_reset(); rb_u8(OUT_MEMORY); }
  tb_valid = 0;
}

/* ---------------------------------------------------------------- exports */

/* The version of this module's interface (VM_INTERFACE_VERSION above). */
EMSCRIPTEN_KEEPALIVE
int vm_version(void) {
  return VM_INTERFACE_VERSION;
}

static int states_made = 0;   /* limits are refused once a state exists */

/* The C random generator behind math.random, seeded once when the module
   instance starts, with the clock in whole seconds, as MUSHclient seeds it
   once at program start (MUSHclient.cpp: srand (timer)). Every Lua state of
   an instance then shares the one sequence, a state made later continues it
   rather than restarting it, and math.randomseed(n) still gives n's fixed
   sequence. */
__attribute__((constructor))
static void seed_c_random(void) {
  srand((unsigned) time(NULL));
}

/* The four depth limits, set together before the first state is made, so
   that they cannot change under a running state. The host sets them per
   browser engine at start-up: Safari's worker stack is much shallower than
   Chromium's or Firefox's, so its run-time limit is 30 where theirs is 200.
   0 = set; -1 = refused, because a state has already been made in this
   instance (nothing changes). Each value is clamped as its patch's setter
   clamps it (patch 09: run-time and parser limits, callback weight;
   patch 08: SQLite expression depth). */
EMSCRIPTEN_KEEPALIVE
int vm_set_depth_limits(int maxccalls, int parselimit, int sqlite_exprdepth, int cbweight) {
  if (states_made) return -1;
  webmush_set_maxccalls(maxccalls);
  webmush_set_parselimit(parselimit);
  webmush_set_sqlite_exprdepth(sqlite_exprdepth);
  webmush_set_cbweight(cbweight);
  return 0;
}

/* The highest lpeg capture nesting limit the module accepts: lpeg 1.1.0's
   own limit, which the stacks of Chromium and Firefox hold even from deep
   Lua nesting. The test build accepts more (up to patch 13's clamp), so
   that a test can let nested captures run until the stack runs out. */
#ifdef WEBMUSH_PROBE
#define LPEG_LIMIT_HIGHEST 100000
#else
#define LPEG_LIMIT_HIGHEST 200
#endif

/* The lpeg capture nesting limit (patch 13): how many levels of nested
   captures a match may evaluate before the Lua error "subcapture nesting
   too deep". Set before the first state is made, like the depth limits,
   because how much nesting the stack holds differs by browser engine; never
   set, it is 200. 0 = set; -1 = refused, because a state has already been
   made (nothing changes); -2 = refused, because n is below 1 or above
   LPEG_LIMIT_HIGHEST (nothing changes). */
EMSCRIPTEN_KEEPALIVE
int vm_set_lpeg_limit(int n) {
  if (states_made) return -1;
  if (n < 1 || n > LPEG_LIMIT_HIGHEST) return -2;
  webmush_set_lpeg_maxreclevel(n);
  return 0;
}

#ifdef WEBMUSH_PROBE
/* TEST BUILD ONLY. _webmush.host(n): a C function that calls back into the
   host, standing in for a world function that re-enters Lua, so that the
   re-entry charge can be tested on its own. Module.vmTestHost(L, n) returns an
   integer: >= 0 is returned to Lua; -1 makes the call fail with the Lua
   error "C stack overflow" (the host refused the re-entry); any other
   negative value with "host error". */
EM_JS(int, js_test_host, (lua_State *L, double n), {
  return Module.vmTestHost ? Module.vmTestHost(L, n) : 0;
});

static int probe_host(lua_State *L) {
  int r = js_test_host(L, (double)luaL_optnumber(L, 1, 0));
  if (r == -1) return luaL_error(L, "C stack overflow");
  if (r < 0) return luaL_error(L, "host error");
  lua_pushinteger(L, r);
  return 1;
}
#endif

int vm_world_parse(const unsigned char *buf, size_t len);
int vm_world_count(void);

/* sqlite_service.c: limits on every SQLite connection */
void webmush_sqlite_setup(void);

/* store_io.c and sqlite_vfs.c */
extern int webmush_store_on;
int webmush_sqlite_vfs_register(void);

/* Files go to the host's store from now on (store.h): Lua's file calls
   through store_io.c, utils.readdir, and SQLite through its file layer
   "webmush", made SQLite's default. Before the first state only, so that no
   state ever holds a file of the other kind. 0 attached (or already
   attached); -1 refused, because a state has already been made; -2 SQLite
   refused its file layer. */
EMSCRIPTEN_KEEPALIVE
int vm_storage_attach(void) {
  if (webmush_store_on) return 0;
  if (states_made) return -1;
  if (webmush_sqlite_vfs_register() != 0) return -2;
  webmush_store_on = 1;
  return 0;
}

/* Load the world-function table (byte format in world.c), before the first
   state. 0 loaded; -1 refused, because a
   state has already been made (nothing changes); -2 malformed; -3 no
   memory. */
EMSCRIPTEN_KEEPALIVE
int vm_world_load(const unsigned char *buf, size_t len) {
  if (states_made) return -1;
  return vm_world_parse(buf, len);
}

/* The number of functions in the loaded table, or -1 if none is loaded. */
EMSCRIPTEN_KEEPALIVE
int vm_world_loaded(void) {
  return vm_world_count();
}

/* os.clock from the host's timer: the C library's clock() returns -1 after 2,147 seconds. */
static int vm_os_clock(lua_State *L) {
  lua_pushnumber(L, emscripten_get_now() / 1000.0);
  return 1;
}

static void install_os_clock(lua_State *L) {
  lua_getglobal(L, "os");
  lua_pushcfunction(L, vm_os_clock);
  lua_setfield(L, -2, "clock");
  lua_pop(L, 1);
}

/* A new Lua state with stock Lua only: the standard libraries and print to
   JavaScript, none of MUSHclient's libraries and no world functions, as the
   state of a thread that llthreads2 starts. NULL if the state cannot be
   made. */
EMSCRIPTEN_KEEPALIVE
lua_State *vm_new_plain(void) {
  lua_State *L;
  states_made = 1;
  L = luaL_newstate();
  if (L == NULL) return NULL;
  luaL_openlibs(L);
  lua_register(L, "print", vm_print);
  install_os_clock(L);
  install_check();
  return L;
}

/* A new Lua state with every library open. NULL on failure (the error goes
   to onLuaError with L = the failed state). Nothing of WebMUSH's is left in
   the state's globals. */
EMSCRIPTEN_KEEPALIVE
lua_State *vm_new(void) {
  /* MUSHclient's order */
  static const lua_CFunction mush[] = {
    luaopen_rex, luaopen_bits, luaopen_compress, luaopen_bc,
    luaopen_lsqlite3, luaopen_lpeg, NULL
  };
  int i;
  lua_State *L;
  states_made = 1;
  webmush_sqlite_setup();
  L = luaL_newstate();
  if (L == NULL) return NULL;
  luaL_openlibs(L);
  if (call_open(L, luaopen_bit) != 0) { open_failed(L); return NULL; }
  for (i = 0; mush[i]; i++)
    if (call_open(L, mush[i]) != 0) { open_failed(L); return NULL; }
  lua_settop(L, 0);
  lua_register(L, "print", vm_print);
  install_os_clock(L);

  /* ==== world functions ===============================================
     The world functions (MUSHclient's `world` table, its global aliases
     through _G's metatable, the `utils` functions implemented by the host)
     and the constant tables, from the table the host loaded with
     vm_world_load (world.c). Without a table, a state has none of them. */
  if (vm_world_register(L) != 0) { open_failed(L); return NULL; }

#ifdef WEBMUSH_PROBE
  /* test build only: the _webmush table (the probe helpers) and the
     re-entry test hook */
  lua_newtable(L);
  lua_pushcfunction(L, probe_host);
  lua_setfield(L, -2, "host");
  webmush_probe_register(L);
  lua_setglobal(L, "_webmush");
#endif
  install_check();
  return L;
}

/* Opens a LuaSocket module and registers its table under `name`. LuaSocket
   3.1.0's `open` returns a table and registers it nowhere. The Lua files that
   MUSHclient ships are LuaSocket 2.0.2's, which call module(name) and need the
   C functions in that module's table. So the entries go where LuaSocket
   2.0.2's luaL_openlib(L, name, ...) puts them. That is the table
   package.loaded[name], or else the global `name`, which is made if there is
   none. A global of that name that is not a table is an error. */
static int open_luasocket(lua_State *L, const char *name, lua_CFunction open) {
  static const luaL_Reg none[] = { { NULL, NULL } };
  luaL_register(L, name, none);
  open(L);
  lua_pushnil(L);
  while (lua_next(L, -2)) {
    lua_pushvalue(L, -2);
    lua_insert(L, -2);
    /* LuaSocket 2.0.2 sets _VERSION, the one string, without metamethods and
       everything else with them */
    if (lua_type(L, -1) == LUA_TSTRING) lua_rawset(L, -5);
    else lua_settable(L, -5);
  }
  lua_pop(L, 1);
  return 1;
}

static int open_socket_core(lua_State *L) {
  return open_luasocket(L, "socket", luaopen_socket_core);
}

static int open_mime_core(lua_State *L) {
  return open_luasocket(L, "mime", luaopen_mime_core);
}

/* Protected: pushes the one argument of a set-up chunk, a new table H:
   H.native, the loaders of the modules compiled into the module, by the name
   a script requires them under; H.host, the private host functions
   (vm_world_push_private). */
static int push_setup_table(lua_State *L) {
  lua_newtable(L);
  lua_newtable(L);
  lua_pushcfunction(L, open_socket_core);
  lua_setfield(L, -2, "socket.core");
  lua_pushcfunction(L, open_mime_core);
  lua_setfield(L, -2, "mime.core");
  lua_setfield(L, -2, "native");
  vm_world_push_private(L);
  lua_setfield(L, -2, "host");
  return 1;
}

/* The body of vm_run and vm_run_setup. With `setup`, the chunk is called
   with the table of push_setup_table, built inside a protected call so that
   a memory error is an outcome like any other. */
static int run_chunk(lua_State *L, const char *code, size_t len, const char *chunkname, int setup) {
  int status, base, out, top, nargs = 0;
  enter(L);
  tb_valid = 0;
  top = lua_gettop(L);
  lua_pushcfunction(L, traceback);
  base = lua_gettop(L);
  status = luaL_loadbuffer(L, code, len, chunkname);
  if (status == 0 && setup) {
    lua_pushcfunction(L, push_setup_table);
    status = lua_pcall(L, 0, 1, base);
    nargs = 1;
  }
  if (status == 0) status = lua_pcall(L, nargs, LUA_MULTRET, base);
  out = outcome_of(status);
  if (out == OUT_OK) {
    out = encode_results(L, lua_gettop(L) - base);
  } else {
    write_failure(L, out);
  }
  lua_settop(L, top);
  leave(L);
  return out;
}

/* Run a chunk: `len` bytes at `code`, named by the C string `chunkname`.
   Returns the outcome; the result buffer holds the outcome byte and its
   payload (ok: the chunk's return values). */
EMSCRIPTEN_KEEPALIVE
int vm_run(lua_State *L, const char *code, size_t len, const char *chunkname) {
  return run_chunk(L, code, len, chunkname, 0);
}

/* As vm_run, except that the chunk is called with one argument, the table H
   (push_setup_table). For the host's own code that sets a state up, never
   for a script's source. */
EMSCRIPTEN_KEEPALIVE
int vm_run_setup(lua_State *L, const char *code, size_t len, const char *chunkname) {
  return run_chunk(L, code, len, chunkname, 1);
}

/* Protected: decode the arguments, then look the function up. Its one
   argument is a light userdata pointing at a Reader over
   [u32 name length][name][u32 count][values]. Returns, on success, the
   function and then the arguments; if the name does not lead to a
   function, nothing. */
static int call_prepare(lua_State *L) {
  Reader *r = (Reader *)lua_touserdata(L, 1);
  uint32_t namelen, n, i;
  const char *name;
  lua_settop(L, 0);
  namelen = rd_u32(L, r);
  if ((uint32_t)(r->end - r->p) < namelen) luaL_error(L, "argument buffer truncated");
  name = (const char *)r->p;
  r->p += namelen;
  n = rd_u32(L, r);
  if (n > (uint32_t)(r->end - r->p)) luaL_error(L, "argument buffer truncated");
  luaL_checkstack(L, (int)n + 8, "too many arguments");
  for (i = 0; i < n; i++) vm_decode_value(L, r, 0);
  if (!get_nested_function(L, name, namelen)) return 0;
  lua_insert(L, 1);
  return lua_gettop(L);
}

/* Call the function named in `buf` (`len` bytes: u32 name length, the name,
   u32 argument count, the arguments in the value encoding) with those
   arguments. Returns the outcome: missing if the name does not lead to a
   function; otherwise as vm_run, with the function's return values. An
   error while decoding the arguments or looking the name up (an __index
   metamethod may run) is an error outcome. */
EMSCRIPTEN_KEEPALIVE
int vm_call(lua_State *L, const unsigned char *buf, size_t len) {
  int status, base, out, top, n;
  Reader r;
  r.p = buf; r.end = buf + len;
  enter(L);
  tb_valid = 0;
  top = lua_gettop(L);
  lua_pushcfunction(L, traceback);
  base = lua_gettop(L);
  lua_pushcfunction(L, call_prepare);
  lua_pushlightuserdata(L, &r);
  status = lua_pcall(L, 1, LUA_MULTRET, base);
  if (status == 0) {
    n = lua_gettop(L) - base;
    if (n == 0 && !stopping) {
      lua_settop(L, top);
      rb_reset();
      rb_u8(OUT_MISSING);
      leave(L);
      return OUT_MISSING;
    }
    if (n > 0) status = lua_pcall(L, n - 1, LUA_MULTRET, base);
  }
  out = outcome_of(status);
  if (out == OUT_OK) {
    out = encode_results(L, lua_gettop(L) - base);
  } else {
    write_failure(L, out);
  }
  lua_settop(L, top);
  leave(L);
  return out;
}

static int has_body(lua_State *L) {
  Reader *r = (Reader *)lua_touserdata(L, 1);
  lua_pushboolean(L, get_nested_function(L, (const char *)r->p, (size_t)(r->end - r->p)));
  return 1;
}

/* 1 if vm_call would find a function by this name (`len` bytes at `name`),
   0 if not. The lookup is MUSHclient's, so an __index metamethod may run;
   an error or a stop during it gives 0. Does not touch the result buffer. */
EMSCRIPTEN_KEEPALIVE
int vm_has(lua_State *L, const char *name, size_t len) {
  int status, found = 0, top;
  Reader r;
  r.p = (const unsigned char *)name; r.end = r.p + len;
  enter(L);
  top = lua_gettop(L);
  lua_pushcfunction(L, has_body);
  lua_pushlightuserdata(L, &r);
  status = lua_pcall(L, 1, 1, 0);
  if (status == 0) found = lua_toboolean(L, -1);
  lua_settop(L, top);
  leave(L);
  return found;
}

/* Looks a function up as vm_call would, by the name of `len` bytes at
   `name`, without calling it. The lookup is MUSHclient's, so an __index
   metamethod may run. Returns 1 if the name leads to a function and 0 if it
   does not. Returns 2 if the lookup raised an error. The result buffer then
   holds a value list of one value, the error as lua_tostring gives it (a
   string), or nil when that gives nothing. A stop during the lookup gives 0.
   Only an error writes to the result buffer. */
EMSCRIPTEN_KEEPALIVE
int vm_lookup(lua_State *L, const char *name, size_t len) {
  int status, found = 0, top;
  Reader r;
  r.p = (const unsigned char *)name; r.end = r.p + len;
  enter(L);
  top = lua_gettop(L);
  lua_pushcfunction(L, has_body);
  lua_pushlightuserdata(L, &r);
  status = lua_pcall(L, 1, 1, 0);
  if (status == 0) {
    found = lua_toboolean(L, -1);
  } else if (!stopping) {
    size_t mlen;
    const char *msg = lua_tolstring(L, -1, &mlen);
    rb_reset();
    rb_u32(1);
    if (msg != NULL) rb_string(msg, mlen);
    else rb_u8(T_NIL);
    if (rb_failed) { rb_reset(); rb_u32(1); rb_u8(T_NIL); }
    found = 2;
  }
  lua_settop(L, top);
  leave(L);
  return found;
}

/* Where the result of the latest vm_run, vm_call, vm_image_decode,
   vm_metaphone or raising vm_lookup is. */
EMSCRIPTEN_KEEPALIVE
const unsigned char *vm_result_ptr(void) { return rb; }

EMSCRIPTEN_KEEPALIVE
size_t vm_result_len(void) { return rb_len; }

/* ------------------------------------------------------ re-entry charge */

static int charge_body(lua_State *L) {
  int extra = *(int *)lua_touserdata(L, 1);
  lua_settop(L, 0);
  luaD_chargeccalls(L, extra);   /* patch 09: one level at a time, each checked */
  return 0;
}

/* A world function running in thread L is about to call back into Lua.
   Each such re-entry costs native stack, so it counts against the run-time
   nesting limit like any other nested call. Charge L's nesting count as a SQLite callback of weight
   `weight` is charged by patch 09's webmush_pcallcharged: weight - 1 extra
   levels, charged with luaD_chargeccalls inside a protected call, whose own
   level counts while the charge is made, so every level up to the current
   count + weight is checked against the run-time limit, and the nested
   call's own level brings the total to weight. Returns the count
   afterwards, or -1 if a check failed (then nothing stays charged: patch
   09's luaD_pcall restores the count). Undo with vm_uncharge(L, weight)
   once the nested call has returned. */
EMSCRIPTEN_KEEPALIVE
int vm_charge(lua_State *L, int weight) {
  int extra = weight > 1 ? weight - 1 : 0;
  int top = lua_gettop(L);
  if (!lua_checkstack(L, 2)) return -1;
  if (lua_cpcall(L, charge_body, &extra) != 0) {
    lua_settop(L, top);   /* the error message */
    return -1;
  }
  lua_settop(L, top);
  return (int)L->nCcalls;
}

/* Undo vm_charge(L, weight). Returns the count afterwards. */
EMSCRIPTEN_KEEPALIVE
int vm_uncharge(lua_State *L, int weight) {
  luaD_unchargeccalls(L, weight > 1 ? weight - 1 : 0);
  return (int)L->nCcalls;
}

/* The nesting count of thread L (for the host and the tests). */
EMSCRIPTEN_KEEPALIVE
int vm_nesting(lua_State *L) {
  return (int)L->nCcalls;
}

/* ----------------------------------------------------------------- other */

/* Bytes the state's Lua allocator holds (lua_gc's count). */
EMSCRIPTEN_KEEPALIVE
double vm_state_bytes(lua_State *L) {
  return (double)lua_gc(L, LUA_GCCOUNT, 0) * 1024.0 + (double)lua_gc(L, LUA_GCCOUNTB, 0);
}

/* Image decoding for the host (image_decode.cpp). */
int webmush_image_decode(const unsigned char *data, size_t len, int swap, void **handle,
                         uint32_t *width, uint32_t *height, uint32_t *depth, uint32_t *stride,
                         uint32_t *colors, const unsigned char **palette,
                         const unsigned char **pixels);
void webmush_image_free(void *handle);

#define E_UNABLE_TO_LOAD_IMAGE 30067

/* Decode a BMP, PNG or TGA image of `len` bytes at `data` as Fiendish's
   MUSHclient loads one from memory. A nonzero `swap` moves the fourth byte
   of each 32-bit pixel to the front. Returns 0 and writes five u32 values
   (width, height, bits per pixel, bytes per row, palette entries), then
   the palette (four bytes an entry, blue, green, red and a fourth byte),
   then the rows of pixels, top row first, to the result buffer. Otherwise
   returns MUSHclient's error code and leaves the buffer empty. */
EMSCRIPTEN_KEEPALIVE
int vm_image_decode(const unsigned char *data, size_t len, int swap) {
  void *handle = NULL;
  uint32_t w = 0, h = 0, depth = 0, stride = 0, colors = 0;
  const unsigned char *palette = NULL, *pixels = NULL;
  int rc;
  rb_reset();
  rc = webmush_image_decode(data, len, swap, &handle, &w, &h, &depth, &stride, &colors,
                            &palette, &pixels);
  if (rc != 0) return rc;
  rb_u32(w);
  rb_u32(h);
  rb_u32(depth);
  rb_u32(stride);
  rb_u32(colors);
  rb_put(palette, (size_t)colors * 4);
  rb_put(pixels, (size_t)stride * h);
  webmush_image_free(handle);
  if (rb_failed) {
    rb_reset();
    return E_UNABLE_TO_LOAD_IMAGE;
  }
  return 0;
}

/* Double Metaphone for the host (metaphone.cpp). */
int webmush_metaphone(const char *word, int length, VmBuf *out);

/* The Double Metaphone keys of the C string `word`, of up to `length`
   letters, from MUSHclient's encoder. Writes three C strings, each with its
   zero byte, to the result buffer: what Metaphone returns, the primary key
   and the alternative key. Returns 1 if there is an alternative key and 0 if
   not. If memory ran out, returns -1 and leaves the buffer empty. */
EMSCRIPTEN_KEEPALIVE
int vm_metaphone(const char *word, int length) {
  int rc;
  rb_reset();
  rc = webmush_metaphone(word, length, &result);
  if (rc < 0) rb_reset();
  return rc;
}

/* The stop check's interval: poll JavaScript every n checks (n <= 0: never
   poll, so nothing can be stopped). Applies to the whole module; L is
   accepted for compatibility with older callers and may be 0. The host
   never changes it (it is not a setting); the tests do. */
EMSCRIPTEN_KEEPALIVE
void vm_set_hook_count(lua_State *L, int n) {
  (void)L;
  hook_n = n;
  install_check();
}

/* Poll at least every k C function calls (k >= 1). */
EMSCRIPTEN_KEEPALIVE
void vm_set_calls_per_poll(int k) {
  calls_per_poll = k > 0 ? k : 1;
  set_weights();
}

EMSCRIPTEN_KEEPALIVE
void vm_close(lua_State *L) {
  lua_close(L);
}
