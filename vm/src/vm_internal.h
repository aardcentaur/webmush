// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * vm_internal.h -- what vm.c shares with world.c. Not an interface of the
 * module itself; it does define the value encoding both files write and
 * read, which is the byte format the host uses for every value that crosses.
 *
 * The value encoding (little-endian throughout). A value is a tag byte and
 * what follows it:
 *   0 nil, 1 false, 2 true          nothing
 *   3 number                        8 bytes: an IEEE 754 double (NaN,
 *                                   infinities and -0 cross unchanged)
 *   4 string                        u32 length, then that many bytes (any
 *                                   bytes; not text)
 *   5 table                         u32 n, then n values (the array part:
 *                                   keys 1..n); u32 k, then k pairs of values
 *                                   (key, value): the keyed part
 *   6 placeholder (Lua to host only) 1 byte, a P_ kind below
 * A value list is a u32 count, then that many values.
 *
 * Tables from Lua: the array part is keys 1..n where n is the length of the
 * longest run of non-nil values from key 1; the keyed part is every other
 * pair in lua_next order. Tables are read raw (no metamethod runs,
 * metatables do not cross). A table met twice on different paths is encoded
 * twice; a table met again on its own path is a cycle placeholder. The
 * top-level value is level 0; a table at level VM_MAX_DEPTH is a "deep"
 * placeholder.
 *
 * Tables into Lua: lua_createtable(n, 0), the array values stored at 1..n
 * with lua_rawseti (a nil leaves a hole), then each pair with lua_rawset (a
 * later equal key wins). A nil or NaN key, a placeholder, a table at level
 * VM_MAX_DEPTH or more, or a buffer shorter than its lengths say is a Lua
 * error (the host refuses all of these before calling).
 */
#ifndef VM_INTERNAL_H
#define VM_INTERNAL_H

#include <stddef.h>
#include <stdint.h>
#include "lua.h"

/* Value tags (the encoding above) */
#define T_NIL 0
#define T_FALSE 1
#define T_TRUE 2
#define T_NUMBER 3
#define T_STRING 4
#define T_TABLE 5
#define T_PLACEHOLDER 6
/* placeholder kinds */
#define P_FUNCTION 1
#define P_USERDATA 2
#define P_LIGHTUSERDATA 3
#define P_THREAD 4
#define P_CYCLE 5     /* a table already being encoded on the same path */
#define P_DEEP 6      /* a table nested deeper than VM_MAX_DEPTH */

/* Tables nested deeper than this do not cross (both directions). */
#define VM_MAX_DEPTH 100

/* A growable byte buffer in the module's memory. `failed` is set when an
   allocation failed; every later write is then dropped. */
typedef struct {
  unsigned char *p;
  size_t len, cap;
  int failed;
} VmBuf;

void vmbuf_reset(VmBuf *b);
int vmbuf_reserve(VmBuf *b, size_t n);
void vmbuf_put(VmBuf *b, const void *src, size_t n);
void vmbuf_u8(VmBuf *b, unsigned v);
void vmbuf_u32(VmBuf *b, uint32_t v);
void vmbuf_f64(VmBuf *b, double d);
void vmbuf_string(VmBuf *b, const char *s, size_t len);

/* Encode the value at absolute stack index idx into b (raw access; `open`
   is the stack index of a table of the tables on the current path). May
   raise a memory error. */
void vm_encode_value(VmBuf *b, lua_State *L, int idx, int open, int level);

typedef struct {
  const unsigned char *p, *end;
} VmReader;

/* Push one encoded value; raises on a malformed buffer or a placeholder. */
void vm_decode_value(lua_State *L, VmReader *r, int level);

/* world.c: called by vm_new for every new state (after its libraries are
   open); does nothing if no world table was loaded. Returns 0, or nonzero
   with an error message on the stack. */
int vm_world_register(lua_State *L);

/* world.c: pushes a new table of the private host functions, by name. May
   raise a memory error, so call it inside a protected call. */
void vm_world_push_private(lua_State *L);

#endif
