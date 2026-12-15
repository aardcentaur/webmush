// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/* pcre_glue.c -- the one entry to PCRE's matcher in the module.
 *
 * MUSHclient's lrexlib.c is compiled with -Dpcre_exec=webmush_pcre_exec (no
 * source edit), so every match it makes comes here. The module holds no stock
 * recursive pcre_exec: the matcher is patch 05's hybrid (pcre_exec.c compiled
 * with -DWEBMUSH_HYBRID -Dpcre_exec=webmush_pcre_exec_hybrid), which recurses
 * natively for webmush_hybrid_depth (32) levels and runs anything deeper on
 * heap frames (vm/src/pcre_match_heap.c).
 *
 *   webmush_pcre_reclimit   match_limit_recursion for every match: 200,000,
 *                          a memory bound (about 312 bytes of heap per level,
 *                          about 62 MB): with heap frames the recursion
 *                          limit no longer guards the stack, so it is
 *                          lowered to act as a memory bound. PCRE's
 *                          config.h defines MATCH_LIMIT_RECURSION without
 *                          #ifndef, so it cannot be set by a -D definition.
 *   match_limit            PCRE's default (10,000,000), untouched.
 *
 * The test build (-DWEBMUSH_PROBE) adds switches the depth probes use: webmush_pcre_norec (plain NO_RECURSE), webmush_pcre_matchlimit,
 * webmush_pcre_last_rc.
 */
#include <string.h>
#include "pcre.h"

int webmush_pcre_exec_hybrid(const pcre *, const pcre_extra *, PCRE_SPTR, int,
                            int, int, int *, int);

unsigned long webmush_pcre_reclimit = 200000;

#ifdef WEBMUSH_PROBE
int webmush_pcre_exec_norec(const pcre *, const pcre_extra *, PCRE_SPTR, int,
                           int, int, int *, int);
int webmush_pcre_norec = 0;
unsigned long webmush_pcre_matchlimit = 0;
int webmush_pcre_last_rc = 0;
#endif

int webmush_pcre_exec(const pcre *code, const pcre_extra *extra, PCRE_SPTR subject,
                     int length, int startoffset, int options, int *ovector,
                     int ovecsize) {
  pcre_extra local;
  int rc;
#ifdef WEBMUSH_PROBE
  if (webmush_pcre_reclimit || webmush_pcre_matchlimit) {
#else
  if (webmush_pcre_reclimit) {
#endif
    if (extra) local = *extra; else memset(&local, 0, sizeof local);
    if (webmush_pcre_reclimit) {
      local.flags |= PCRE_EXTRA_MATCH_LIMIT_RECURSION;
      local.match_limit_recursion = webmush_pcre_reclimit;
    }
#ifdef WEBMUSH_PROBE
    if (webmush_pcre_matchlimit) {
      local.flags |= PCRE_EXTRA_MATCH_LIMIT;
      local.match_limit = webmush_pcre_matchlimit;
    }
#endif
    extra = &local;
  }
#ifdef WEBMUSH_PROBE
  rc = webmush_pcre_norec
    ? webmush_pcre_exec_norec(code, extra, subject, length, startoffset, options, ovector, ovecsize)
    : webmush_pcre_exec_hybrid(code, extra, subject, length, startoffset, options, ovector, ovecsize);
  webmush_pcre_last_rc = rc;
#else
  rc = webmush_pcre_exec_hybrid(code, extra, subject, length, startoffset, options, ovector, ovecsize);
#endif
  return rc;
}
