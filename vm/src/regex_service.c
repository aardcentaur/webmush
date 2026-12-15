// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * regex_service.c -- PCRE for the host's regular-expression service (the
 * engine's triggers and aliases), the same PCRE that Lua's rex library uses.
 *
 * Matching goes through webmush_pcre_exec (pcre_glue.c): the hybrid matcher,
 * its recursion limit and PCRE's default match limit, exactly as for rex. A
 * match that PCRE abandons at a limit returns PCRE's negative code
 * (PCRE_ERROR_MATCHLIMIT -8, PCRE_ERROR_RECURSIONLIMIT -21), which the host
 * reports as an error, never as "no match".
 *
 * A compiled pattern is PCRE's own block, allocated in the module's memory;
 * it lives until vm_regex_free or until the module instance goes away.
 */
#include <stddef.h>
#include <emscripten.h>
#include "pcre.h"

int webmush_pcre_exec(const pcre *code, const pcre_extra *extra, PCRE_SPTR subject,
                     int length, int startoffset, int options, int *ovector,
                     int ovecsize);

/* Compiles the NUL-terminated `pattern` with PCRE `options`.
   On success returns the pattern and fills out[0..3]: the number of capturing
   groups, the number of named groups, the size of one name-table entry and
   the address of the name table (PCRE's format: each entry is the group
   number, two bytes, most significant first, then the name and a zero byte,
   in name order).
   On failure returns 0 and fills out[0..2]: PCRE's compile error number, the
   byte offset where it stopped and the address of its message (a C string). */
EMSCRIPTEN_KEEPALIVE
pcre *vm_regex_compile(const char *pattern, int options, int *out) {
  const char *message = 0;
  int offset = 0, code = 0;
  unsigned char *table = 0;
  pcre *re = pcre_compile2(pattern, options, &code, &message, &offset, 0);
  if (!re) {
    out[0] = code;
    out[1] = offset;
    out[2] = (int)(size_t)message;
    return 0;
  }
  out[0] = out[1] = out[2] = 0;
  pcre_fullinfo(re, 0, PCRE_INFO_CAPTURECOUNT, &out[0]);
  pcre_fullinfo(re, 0, PCRE_INFO_NAMECOUNT, &out[1]);
  pcre_fullinfo(re, 0, PCRE_INFO_NAMEENTRYSIZE, &out[2]);
  pcre_fullinfo(re, 0, PCRE_INFO_NAMETABLE, &table);
  out[3] = (int)(size_t)table;
  return re;
}

/* Matches `length` bytes at `subject` from `start`; `ovector` holds
   `ovecsize` ints (3 per group, the whole match included). PCRE's result:
   > 0 a match (the number of groups set, plus one), -1 no match, other
   negative values errors (PCRE's codes). */
EMSCRIPTEN_KEEPALIVE
int vm_regex_exec(const pcre *re, const char *subject, int length, int start, int options,
                  int *ovector, int ovecsize) {
  return webmush_pcre_exec(re, 0, (PCRE_SPTR)subject, length, start, options, ovector, ovecsize);
}

EMSCRIPTEN_KEEPALIVE
void vm_regex_free(pcre *re) {
  pcre_free(re);
}
