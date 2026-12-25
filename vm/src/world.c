// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

/*
 * world.c -- the world-function binding: one routine serving every
 * MUSHclient world function and every `utils` function implemented in
 * TypeScript, driven by a signature table the host loads into the module
 * before the first state (vm_world_load; the byte format is below).
 *
 * A call: Lua calls one of the registered C functions (wf_000 ... wf_3ff, one
 * per table index, so that no upvalue or name lookup is needed and the
 * functions look like MUSHclient's: plain C functions with no upvalues). The
 * routine checks the arguments in the function's own check order with
 * ports of MUSHclient's helpers (my_checkstring and friends) or of Lua's
 * (luaL_checkstring and friends, which word an error in a method call
 * differently), writes them into one shared buffer, and calls the one host
 * import, Module.vmWorldCall, with the function's index. The host writes the
 * results back into the same buffer; the routine pushes them, or raises the
 * error the host asked for.
 *
 * Ported from MUSHclient 5.07, scripting/lua_methods.cpp (my_argerror,
 * my_typerror, my_tag_error, my_checklstring, my_optlstring, my_checknumber,
 * my_optnumber, optboolean, concatArgs, RegisterLuaRoutines' world table and
 * _G metatable), which is Copyright (C) Nick Gammon; see
 * external/mushclient-fiendish/licences. The luaL_ forms follow Lua 5.1.4's
 * lauxlib.c (MIT, Copyright (C) 1994-2008 Lua.org, PUC-Rio).
 *
 * Table 2, host, is private: its functions are registered in no global and in
 * no table a script can reach. vm_world_push_private makes a new table of
 * them for the code that sets a state up (vm_run_setup). They are checked,
 * passed and answered like any other function.
 *
 * Every "no value" test uses the argument count at entry (`top`), because the
 * routine may push values of its own above the arguments (a joined string,
 * the name table) before the last check.
 *
 * The table (little-endian): "M" "W", format byte 1, u16 function count F (at
 * most 1,024), then F functions (the index of a function is its position),
 * then u32 length and a value list (vm_internal.h) of 2k values: name
 * (string), value, for the globals every state gets (the constant tables).
 *
 * A function: u8 table (0 world, 1 utils, 2 host); u8 name length, the name; u8 N
 * declared arguments, N kind bytes; u8 K, K order entries (argument 1..N to
 * check, in the order MUSHclient checks them; 0 = the variadic part); u8
 * variadic kind and its data:
 *   0 none
 *   1 joined (concatArgs: Note, Send)  u8 from (= N + 1), u8 separator
 *                                       length, the separator
 *   2 groups (ColourNote, ColourTell)   u8 from (= N + 1), u8 group size G,
 *                                       G kind bytes, G order entries
 *                                       (positions within the group, 1..G,
 *                                       in check order)
 *   3 repeat (ANSI, utils.utf8encode)   u8 from (= N + 1), one kind byte
 *   4 pass-through (CallPlugin)         u8 from (arguments from there on are
 *                                       passed as "any", unchecked)
 * A kind byte: K_ and F_ below. Every checked declared argument must be in
 * the order exactly once; a malformed table is refused whole.
 *
 * The shared buffer, written for each call: u32 slot count, u32 argument
 * count (lua_gettop), then one slot per position (declared arguments, then
 * the variadic ones; a joined string is one slot). A slot is a value in the
 * encoding of vm_internal.h, or one of the W_ tags below. The host may call
 * back into Lua meanwhile; the buffer may then be rewritten and moved, so the
 * host decodes the arguments first and writes its results only after. The
 * results are read by the code vmWorldCall returns (R_ below).
 */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <emscripten.h>

#include "lua.h"
#include "lauxlib.h"
#include "lstate.h"   /* G(L)->mainthread: the state a coroutine belongs to */
#include "vm_internal.h"

/* ---------------------------------------------------------- the table */

/* argument kinds (low 4 bits of a kind byte) and flags */
#define K_ANY 0
#define K_STRING 1
#define K_OPTSTRING 2
#define K_NUMBER 3
#define K_OPTNUMBER 4
#define K_BOOLEAN 5
#define K_OPTBOOLEAN 6
#define K_MASK 0x0f
#define F_WHOLE 0x10    /* the whole string: not cut at its first zero byte */
#define F_NAME 0x20     /* a name: interned per state (put_name) */
#define F_STOCK 0x40    /* checked by a stock luaL_ helper (method wording) */
#define F_INTEGER 0x80  /* luaL_checkinteger / luaL_optinteger */

/* variadic kinds */
#define V_NONE 0
#define V_CONCAT 1
#define V_GROUPS 2
#define V_REPEAT 3
#define V_PASS 4

#define MAX_FUNCS 1024
#define MAX_DECLARED 32
#define MAX_GROUP 8
#define MAX_NAMES 4096   /* names interned per state; beyond, sent as bytes */

typedef struct {
  unsigned char table;               /* 0 world, 1 utils, 2 host */
  const char *name;
  unsigned char namelen;
  unsigned char nargs;
  const unsigned char *args;         /* nargs kind bytes */
  unsigned char norder;
  const unsigned char *order;        /* 1..nargs check that argument; 0 the variadic part */
  unsigned char vkind, vfrom;
  const char *sep;                   /* V_CONCAT */
  unsigned char seplen;
  unsigned char gsize;               /* V_GROUPS */
  const unsigned char *gkinds, *gorder;
  unsigned char each;                /* V_REPEAT: kind byte */
} WFunc;

static unsigned char *wdata = NULL;     /* the loaded table, kept */
static WFunc *wfuncs = NULL;
static int nwfuncs = 0;
static const unsigned char *wglobals = NULL;   /* value list: name, value, ... */
static size_t wglobals_len = 0;

/* The shared argument and result buffer. */
static VmBuf wb = { NULL, 0, 0, 0 };

static int valid_kind(unsigned k) { return (k & K_MASK) <= K_OPTBOOLEAN; }

/* Parse and keep a table (format: top of this file). 0 ok, -2 malformed,
   -3 out of memory. Replaces any table loaded before. */
int vm_world_parse(const unsigned char *buf, size_t len) {
  unsigned char *data;
  WFunc *funcs;
  const unsigned char *p, *end;
  int n, i, j;
  uint32_t glen;
#define NEED(k) do { if ((size_t)(end - p) < (size_t)(k)) goto bad; } while (0)
  data = (unsigned char *)malloc(len ? len : 1);
  if (data == NULL) return -3;
  memcpy(data, buf, len);
  p = data; end = data + len;
  NEED(5);
  if (p[0] != 'M' || p[1] != 'W' || p[2] != 1) goto bad;
  n = p[3] | (p[4] << 8);
  p += 5;
  if (n > MAX_FUNCS) goto bad;
  funcs = (WFunc *)calloc(n ? (size_t)n : 1, sizeof(WFunc));
  if (funcs == NULL) { free(data); return -3; }
  for (i = 0; i < n; i++) {
    WFunc *f = &funcs[i];
    unsigned char seen[MAX_DECLARED + 1];
    NEED(2);
    f->table = *p++;
    if (f->table > 2) goto badf;
    f->namelen = *p++;
    if (f->namelen == 0) goto badf;
    NEED(f->namelen);
    f->name = (const char *)p; p += f->namelen;
    NEED(1);
    f->nargs = *p++;
    if (f->nargs > MAX_DECLARED) goto badf;
    NEED(f->nargs);
    f->args = p; p += f->nargs;
    for (j = 0; j < f->nargs; j++) if (!valid_kind(f->args[j])) goto badf;
    NEED(1);
    f->norder = *p++;
    NEED(f->norder);
    f->order = p; p += f->norder;
    NEED(1);
    f->vkind = *p++;
    memset(seen, 0, sizeof seen);
    for (j = 0; j < f->norder; j++) {
      unsigned o = f->order[j];
      if (o > f->nargs || seen[o]++) goto badf;
      if (o == 0 && f->vkind == V_NONE) goto badf;
    }
    /* every checked declared argument is in the order exactly once */
    for (j = 0; j < f->nargs; j++)
      if ((f->args[j] & K_MASK) != K_ANY && !seen[j + 1]) goto badf;
    switch (f->vkind) {
      case V_NONE: break;
      case V_CONCAT:
        NEED(2);
        f->vfrom = *p++;
        f->seplen = *p++;
        NEED(f->seplen);
        f->sep = (const char *)p; p += f->seplen;
        if (f->vfrom != f->nargs + 1 || !seen[0]) goto badf;
        break;
      case V_GROUPS:
        NEED(2);
        f->vfrom = *p++;
        f->gsize = *p++;
        if (f->gsize == 0 || f->gsize > MAX_GROUP || f->vfrom != f->nargs + 1 || !seen[0]) goto badf;
        NEED(2 * f->gsize);
        f->gkinds = p; p += f->gsize;
        f->gorder = p; p += f->gsize;
        for (j = 0; j < f->gsize; j++) {
          if (!valid_kind(f->gkinds[j]) || f->gorder[j] < 1 || f->gorder[j] > f->gsize) goto badf;
          if (f->gkinds[j] & F_NAME) goto badf;
        }
        break;
      case V_REPEAT:
        NEED(2);
        f->vfrom = *p++;
        f->each = *p++;
        if (!valid_kind(f->each) || (f->each & F_NAME) || f->vfrom != f->nargs + 1 || !seen[0]) goto badf;
        break;
      case V_PASS:
        NEED(1);
        f->vfrom = *p++;
        if (f->vfrom < 1 || f->vfrom > f->nargs + 1) goto badf;
        break;
      default: goto badf;
    }
  }
  NEED(4);
  glen = (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
  p += 4;
  NEED(glen);
  if ((size_t)(end - p) != glen) goto badf;
  free(wdata); free(wfuncs);
  wdata = data; wfuncs = funcs; nwfuncs = n;
  wglobals = p; wglobals_len = glen;
  if (!vmbuf_reserve(&wb, 256)) return -3;
  return 0;
badf:
  free(funcs);
bad:
  free(data);
  return -2;
#undef NEED
}

/* ----------------------------------------------------- the host import */

/* Results of Module.vmWorldCall; any other code is the Lua error
   "no host for world functions" */
#define R_NONE 0      /* no values */
#define R_NUMBER 1    /* one number: a double at the buffer's start */
#define R_VALUES 2    /* a value list in the buffer (vm_world_reserve) */
#define R_ERROR 3     /* raise: u32 length, the message's bytes, in the buffer */

EM_JS(int, js_world_call, (lua_State *L, lua_State *main, int index, const unsigned char *buf, size_t len), {
  return Module.vmWorldCall ? Module.vmWorldCall(L, main, index, buf, len) : -1;
});

/* The host asks for room for its results: the buffer is reset to n bytes and
   its address returned (0 if there is no memory). */
EMSCRIPTEN_KEEPALIVE
unsigned char *vm_world_reserve(size_t n) {
  vmbuf_reset(&wb);
  if (!vmbuf_reserve(&wb, n < 8 ? 8 : n)) { vmbuf_reset(&wb); return NULL; }
  wb.len = n;
  return wb.p;
}

/* ---------------------------------------- argument checks (the ports) */

/* my_argerror (lua_methods.cpp) and, with `stock`, luaL_argerror (lauxlib.c):
   the stock form drops `self` from the count in a method call */
static int arg_error(lua_State *L, int narg, const char *extramsg, int stock) {
  lua_Debug ar;
  if (!lua_getstack(L, 0, &ar))  /* no stack frame? */
    return luaL_error(L, "bad argument #%d (%s)", narg, extramsg);
  lua_getinfo(L, "n", &ar);
  if (stock && ar.namewhat != NULL && strcmp(ar.namewhat, "method") == 0) {
    narg--;  /* do not count `self' */
    if (narg == 0)  /* error is in the self argument itself? */
      return luaL_error(L, "calling " LUA_QS " on bad self (%s)", ar.name, extramsg);
  }
  if (ar.name == NULL)
    ar.name = "?";
  return luaL_error(L, "bad argument #%d to " LUA_QS " (%s)", narg, ar.name, extramsg);
}

/* my_typerror / luaL_typerror, with "no value" past the entry count */
static int type_error(lua_State *L, int narg, int top, const char *tname, int stock) {
  const char *got = narg > top ? "no value" : luaL_typename(L, narg);
  const char *msg = lua_pushfstring(L, "%s expected, got %s", tname, got);
  return arg_error(L, narg, msg, stock);
}

static int is_none_or_nil(lua_State *L, int i, int top) {
  return i > top || lua_isnil(L, i);
}

/* my_checknumber / luaL_checknumber (and luaL_checkinteger with F_INTEGER) */
static double check_number(lua_State *L, int i, int top, unsigned kind) {
  if (i > top) type_error(L, i, top, "number", kind & F_STOCK);
  if (kind & F_INTEGER) {
    lua_Integer d = lua_tointeger(L, i);
    if (d == 0 && !lua_isnumber(L, i)) type_error(L, i, top, "number", kind & F_STOCK);
    return (double)d;
  } else {
    lua_Number d = lua_tonumber(L, i);
    if (d == 0 && !lua_isnumber(L, i)) type_error(L, i, top, "number", kind & F_STOCK);
    return (double)d;
  }
}

/* my_checklstring / luaL_checklstring; converts a number in place, as they
   do. Cut at the first zero byte unless F_WHOLE (MUSHclient reads a C string). */
static const char *check_string(lua_State *L, int i, int top, unsigned kind, size_t *len) {
  const char *s;
  if (i > top) type_error(L, i, top, "string", kind & F_STOCK);
  s = lua_tolstring(L, i, len);
  if (s == NULL) type_error(L, i, top, "string", kind & F_STOCK);
  if (!(kind & F_WHOLE)) *len = strlen(s);
  return s;
}

/* One checked argument, kept until the buffer is written. */
typedef struct {
  unsigned char tag;   /* S_* below */
  double num;
  const char *s;
  size_t len;
} Slot;

#define S_UNSET 0
#define S_DEFAULT 1
#define S_BOOL 2
#define S_NUMBER 3
#define S_STRING 4

/* Check argument i of kind `kind`, the way its helper does. */
static void check_arg(lua_State *L, int i, int top, unsigned kind, Slot *s) {
  switch (kind & K_MASK) {
    case K_STRING:
      s->s = check_string(L, i, top, kind, &s->len);
      s->tag = S_STRING;
      break;
    case K_OPTSTRING:   /* my_optlstring / luaL_optlstring */
      if (is_none_or_nil(L, i, top)) s->tag = S_DEFAULT;
      else { s->s = check_string(L, i, top, kind, &s->len); s->tag = S_STRING; }
      break;
    case K_NUMBER:
      s->num = check_number(L, i, top, kind);
      s->tag = S_NUMBER;
      break;
    case K_OPTNUMBER:   /* my_optnumber / luaL_optnumber / luaL_optinteger */
      if (is_none_or_nil(L, i, top)) s->tag = S_DEFAULT;
      else { s->num = check_number(L, i, top, kind); s->tag = S_NUMBER; }
      break;
    case K_BOOLEAN:     /* luaL_checktype (L, i, LUA_TBOOLEAN) */
      if (i > top || !lua_isboolean(L, i)) type_error(L, i, top, "boolean", kind & F_STOCK);
      s->num = lua_toboolean(L, i);
      s->tag = S_BOOL;
      break;
    case K_OPTBOOLEAN:  /* optboolean: absent or nil -> default; boolean; else a number */
      if (is_none_or_nil(L, i, top)) s->tag = S_DEFAULT;
      else if (lua_isboolean(L, i)) { s->num = lua_toboolean(L, i); s->tag = S_BOOL; }
      else { s->num = check_number(L, i, top, kind) != 0; s->tag = S_BOOL; }
      break;
    default:            /* any: not checked here */
      break;
  }
}

/* concatArgs (lua_methods.cpp): every argument from `from` on through the
   global tostring, each result cut at its first zero byte (std::string +=
   const char *), joined with the separator. Pushes the result. */
static void concat_args(lua_State *L, int top, int from, const char *sep, size_t seplen) {
  int i, ts;
  luaL_Buffer b;
  lua_getglobal(L, "tostring");
  ts = lua_gettop(L);
  luaL_buffinit(L, &b);
  for (i = from; i <= top; i++) {
    const char *s;
    size_t len;
    if (i > from && seplen) luaL_addlstring(&b, sep, seplen);
    lua_pushvalue(L, ts);
    lua_pushvalue(L, i);
    lua_call(L, 1, 1);
    s = lua_tolstring(L, -1, &len);
    if (s == NULL)
      luaL_error(L, "'tostring' must return a string to be concatenated");
    if (strlen(s) != len) {
      lua_pushlstring(L, s, strlen(s));
      lua_replace(L, -2);
    }
    luaL_addvalue(&b);
  }
  luaL_pushresult(&b);
  lua_remove(L, ts);
}

/* ------------------------------------------------------- the buffer */

/* slot tags in the argument buffer, beyond the value tags (vm_internal.h) */
#define W_STRREF 16     /* u32 address, u32 length: a checked string's bytes */
#define W_NAME 17       /* u32 id: a name seen before in this state */
#define W_NAME_NEW 18   /* u32 id, u32 address, u32 length: a new name */
#define W_NAME_RAW 19   /* u32 address, u32 length: a name not interned */
#define W_DEFAULT 20    /* an omitted optional argument: the signature's default */
#define W_ABSENT 21     /* no value at this position (an "any" argument) */

static char intern_key;   /* registry key of each state's name table */

static void put_ref(unsigned tag, const char *s, size_t len) {
  vmbuf_u8(&wb, tag);
  vmbuf_u32(&wb, (uint32_t)(uintptr_t)s);
  vmbuf_u32(&wb, (uint32_t)len);
}

/* A name: the state's name table maps each name (the Lua
   string at stack index i) to a small id, so the host converts it once. */
static void put_name(lua_State *L, int i, const char *s, size_t len, int *names) {
  int n;
  if (*names == 0) {
    lua_pushlightuserdata(L, &intern_key);
    lua_rawget(L, LUA_REGISTRYINDEX);
    *names = lua_gettop(L);
  }
  lua_pushvalue(L, i);
  lua_rawget(L, *names);
  if (lua_isnumber(L, -1)) {
    uint32_t id = (uint32_t)lua_tointeger(L, -1);
    lua_pop(L, 1);
    vmbuf_u8(&wb, W_NAME);
    vmbuf_u32(&wb, id);
    return;
  }
  lua_pop(L, 1);
  n = (int)lua_objlen(L, *names);
  if (n >= MAX_NAMES) { put_ref(W_NAME_RAW, s, len); return; }
  lua_pushvalue(L, i);
  lua_rawseti(L, *names, n + 1);
  lua_pushvalue(L, i);
  lua_pushinteger(L, n + 1);
  lua_rawset(L, *names);
  vmbuf_u8(&wb, W_NAME_NEW);
  vmbuf_u32(&wb, (uint32_t)(n + 1));
  vmbuf_u32(&wb, (uint32_t)(uintptr_t)s);
  vmbuf_u32(&wb, (uint32_t)len);
}

static void put_slot(lua_State *L, int i, unsigned kind, const Slot *s, int *names) {
  switch (s->tag) {
    case S_DEFAULT: vmbuf_u8(&wb, W_DEFAULT); break;
    case S_BOOL: vmbuf_u8(&wb, s->num ? T_TRUE : T_FALSE); break;
    case S_NUMBER: vmbuf_u8(&wb, T_NUMBER); vmbuf_f64(&wb, s->num); break;
    case S_STRING:
      if (kind & F_NAME) put_name(L, i, s->s, s->len, names);
      else put_ref(W_STRREF, s->s, s->len);
      break;
    default: vmbuf_u8(&wb, W_ABSENT); break;
  }
}

/* An "any" argument: its value in the value encoding, or "absent". */
static void put_any(lua_State *L, int i, int top, int *open) {
  if (i > top) { vmbuf_u8(&wb, W_ABSENT); return; }
  if (*open == 0) { lua_newtable(L); *open = lua_gettop(L); }
  vm_encode_value(&wb, L, i, *open, 0);
}

/* A variadic argument at position i after its check (groups, repeat). */
static void put_checked(lua_State *L, int i, int top, unsigned kind, int *open) {
  Slot s;
  s.tag = S_UNSET;
  if ((kind & K_MASK) == K_ANY) { put_any(L, i, top, open); return; }
  /* checked already: this reads the converted value again without raising */
  check_arg(L, i, top, kind, &s);
  put_slot(L, i, kind, &s, NULL);
}

/* ---------------------------------------------------------- the routine */

static int world_call(lua_State *L, int index) {
  const WFunc *f;
  int top = lua_gettop(L), i, j, rc, joined = 0, names = 0, open = 0;
  uint32_t nslots;
  Slot slots[MAX_DECLARED];
  if (index >= nwfuncs) return luaL_error(L, "no world function %d", index);
  f = &wfuncs[index];
  memset(slots, 0, sizeof(Slot) * f->nargs);

  /* 1. the checks, in the signature's order */
  for (j = 0; j < f->norder; j++) {
    unsigned o = f->order[j];
    if (o > 0) { check_arg(L, (int)o, top, f->args[o - 1], &slots[o - 1]); continue; }
    switch (f->vkind) {
      case V_CONCAT:
        concat_args(L, top, f->vfrom, f->sep, f->seplen);
        joined = lua_gettop(L);
        break;
      case V_GROUPS:   /* for (i = from; i <= top; i += size): one group, in its order */
        for (i = f->vfrom; i <= top; i += f->gsize) {
          int g;
          for (g = 0; g < f->gsize; g++) {
            int k = f->gorder[g] - 1;
            Slot s;
            check_arg(L, i + k, top, f->gkinds[k], &s);
          }
        }
        break;
      case V_REPEAT:
        if ((f->each & K_MASK) != K_ANY)
          for (i = f->vfrom; i <= top; i++) { Slot s; check_arg(L, i, top, f->each, &s); }
        break;
      default: break;
    }
  }

  /* 2. the buffer: u32 slot count, u32 argument count, then one slot per
     position */
  vmbuf_reset(&wb);
  nslots = f->nargs;
  switch (f->vkind) {
    case V_CONCAT: nslots += 1; break;
    case V_GROUPS: {
      int last = top;
      /* a trailing partial group has failed its check above */
      if (last >= f->vfrom) nslots += (uint32_t)(last - f->vfrom + 1);
      break;
    }
    case V_REPEAT: case V_PASS: {
      int from = f->vfrom > f->nargs ? f->vfrom : f->nargs + 1;
      if (top >= from) nslots += (uint32_t)(top - from + 1);
      break;
    }
    default: break;
  }
  vmbuf_u32(&wb, nslots);
  vmbuf_u32(&wb, (uint32_t)top);
  for (i = 1; i <= f->nargs; i++) {
    unsigned kind = f->args[i - 1];
    if ((kind & K_MASK) == K_ANY) put_any(L, i, top, &open);
    else put_slot(L, i, kind, &slots[i - 1], &names);
  }
  switch (f->vkind) {
    case V_CONCAT: {
      size_t len;
      const char *s = lua_tolstring(L, joined, &len);
      put_ref(W_STRREF, s, len);
      break;
    }
    case V_GROUPS:
      for (i = f->vfrom; i <= top; i++)
        put_checked(L, i, top, f->gkinds[(i - f->vfrom) % f->gsize], &open);
      break;
    case V_REPEAT:
      for (i = f->vfrom; i <= top; i++) put_checked(L, i, top, f->each, &open);
      break;
    case V_PASS:
      for (i = f->vfrom > f->nargs ? f->vfrom : f->nargs + 1; i <= top; i++) put_any(L, i, top, &open);
      break;
    default: break;
  }
  if (wb.failed) return luaL_error(L, "not enough memory");

  /* 3. the host */
  rc = js_world_call(L, G(L)->mainthread, index, wb.p, wb.len);

  /* 4. the results (the buffer may have moved while the host ran) */
  switch (rc) {
    case R_NONE:
      return 0;
    case R_NUMBER: {
      double d;
      memcpy(&d, wb.p, 8);
      lua_pushnumber(L, (lua_Number)d);
      return 1;
    }
    case R_VALUES: {
      VmReader r;
      uint32_t n, k;
      r.p = wb.p; r.end = wb.p + wb.len;
      if (wb.len < 4) return luaL_error(L, "world function results truncated");
      n = (uint32_t)r.p[0] | ((uint32_t)r.p[1] << 8) | ((uint32_t)r.p[2] << 16) | ((uint32_t)r.p[3] << 24);
      r.p += 4;
      if (n > (uint32_t)(r.end - r.p)) return luaL_error(L, "world function results truncated");
      luaL_checkstack(L, (int)n, "too many results");
      for (k = 0; k < n; k++) vm_decode_value(L, &r, 0);
      return (int)n;
    }
    case R_ERROR: {
      uint32_t n;
      if (wb.len < 4) return luaL_error(L, "world function error truncated");
      n = (uint32_t)wb.p[0] | ((uint32_t)wb.p[1] << 8) | ((uint32_t)wb.p[2] << 16) | ((uint32_t)wb.p[3] << 24);
      if (n > wb.len - 4) return luaL_error(L, "world function error truncated");
      luaL_where(L, 1);   /* as luaL_error: the position of the calling Lua code */
      lua_pushlstring(L, (const char *)wb.p + 4, n);
      lua_concat(L, 2);
      return lua_error(L);
    }
    default:
      return luaL_error(L, "no host for world functions");
  }
}

/* One C function per table index: wf_000 ... wf_3ff */
#define WF(n) static int wf_##n(lua_State *L) { return world_call(L, 0x##n); }
#define WF16(p) WF(p##0) WF(p##1) WF(p##2) WF(p##3) WF(p##4) WF(p##5) WF(p##6) WF(p##7) \
  WF(p##8) WF(p##9) WF(p##a) WF(p##b) WF(p##c) WF(p##d) WF(p##e) WF(p##f)
#define WF256(p) WF16(p##0) WF16(p##1) WF16(p##2) WF16(p##3) WF16(p##4) WF16(p##5) \
  WF16(p##6) WF16(p##7) WF16(p##8) WF16(p##9) WF16(p##a) WF16(p##b) WF16(p##c) \
  WF16(p##d) WF16(p##e) WF16(p##f)
WF256(0) WF256(1) WF256(2) WF256(3)
#define WT(n) wf_##n,
#define WT16(p) WT(p##0) WT(p##1) WT(p##2) WT(p##3) WT(p##4) WT(p##5) WT(p##6) WT(p##7) \
  WT(p##8) WT(p##9) WT(p##a) WT(p##b) WT(p##c) WT(p##d) WT(p##e) WT(p##f)
#define WT256(p) WT16(p##0) WT16(p##1) WT16(p##2) WT16(p##3) WT16(p##4) WT16(p##5) \
  WT16(p##6) WT16(p##7) WT16(p##8) WT16(p##9) WT16(p##a) WT16(p##b) WT16(p##c) \
  WT16(p##d) WT16(p##e) WT16(p##f)
static const lua_CFunction wf_table[MAX_FUNCS] = { WT256(0) WT256(1) WT256(2) WT256(3) };

/* --------------------------------------------------------- registration */

static const luaL_Reg no_functions[] = { { NULL, NULL } };

/* Protected (lua_cpcall): the world table, its global aliases through _G's
   metatable, the utils functions, the constant tables, the name table. */
static int register_body(lua_State *L) {
  int i, world, utils;
  VmReader r;
  lua_settop(L, 0);
  /* RegisterLuaRoutines: luaL_register (L, "world", worldlib) makes the
     global and package.loaded.world; _G's metatable __index is it */
  luaL_register(L, "world", no_functions);
  world = lua_gettop(L);
  luaL_register(L, "utils", no_functions);   /* the table luaopen_compress made */
  utils = lua_gettop(L);
  for (i = 0; i < nwfuncs; i++) {
    const WFunc *f = &wfuncs[i];
    if (f->table == 2) continue;   /* private: vm_world_push_private */
    lua_pushlstring(L, f->name, f->namelen);
    lua_pushcfunction(L, wf_table[i]);
    lua_rawset(L, f->table == 0 ? world : utils);
  }
  lua_pushvalue(L, LUA_GLOBALSINDEX);
  lua_newtable(L);
  lua_pushvalue(L, world);
  lua_setfield(L, -2, "__index");
  lua_setmetatable(L, -2);
  lua_pop(L, 1);
  /* the constant tables: a value list of name, value pairs */
  r.p = wglobals; r.end = wglobals + wglobals_len;
  if (wglobals_len >= 4) {
    uint32_t n = (uint32_t)r.p[0] | ((uint32_t)r.p[1] << 8) | ((uint32_t)r.p[2] << 16) | ((uint32_t)r.p[3] << 24);
    uint32_t k;
    r.p += 4;
    for (k = 0; k + 1 < n; k += 2) {
      vm_decode_value(L, &r, 0);   /* name */
      vm_decode_value(L, &r, 0);   /* value */
      lua_rawset(L, LUA_GLOBALSINDEX);
    }
  }
  /* each state's name table (put_name), in the registry */
  lua_pushlightuserdata(L, &intern_key);
  lua_newtable(L);
  lua_rawset(L, LUA_REGISTRYINDEX);
  lua_settop(L, 0);
  return 0;
}

/* Pushes a new table of the private host functions (table 2), by name; an
   empty table if there are none or no table is loaded. Also makes sure the
   state has its name table (put_name needs it, and a plain state never ran
   register_body). May raise a memory error: call it protected. */
void vm_world_push_private(lua_State *L) {
  int i;
  lua_pushlightuserdata(L, &intern_key);
  lua_rawget(L, LUA_REGISTRYINDEX);
  if (lua_isnil(L, -1)) {
    lua_pushlightuserdata(L, &intern_key);
    lua_newtable(L);
    lua_rawset(L, LUA_REGISTRYINDEX);
  }
  lua_pop(L, 1);
  lua_newtable(L);
  for (i = 0; i < nwfuncs; i++) {
    const WFunc *f = &wfuncs[i];
    if (f->table != 2) continue;
    lua_pushlstring(L, f->name, f->namelen);
    lua_pushcfunction(L, wf_table[i]);
    lua_rawset(L, -3);
  }
}

int vm_world_register(lua_State *L) {
  if (wfuncs == NULL) return 0;
  return lua_cpcall(L, register_body, NULL);
}

/* Whether a table is loaded (for vm_world_loaded). */
int vm_world_count(void) { return wfuncs == NULL ? -1 : nwfuncs; }
