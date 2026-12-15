// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions adapted from PCRE 8.45's NO_RECURSE heap-frame code, Copyright
// University of Cambridge, BSD licence.

/* pcre_match_heap.c -- the heap half of the hybrid PCRE matcher (patch 05).
 *
 * pcre_exec.c (patch 05 applied, WEBMUSH_HYBRID NOT defined here, so it is
 * the stock file) compiled with NO_RECURSE and renamed
 * webmush_pcre_exec_norec, plus the entry point the hybrid gate in the other
 * translation unit calls: webmush_match_heap() runs one sub-match (and
 * everything below it) in this unit's static, heap-frame match(). It is in
 * the same translation unit so it can see match(), heapframe and
 * release_match_heapframes(), which are static.
 */
#define NO_RECURSE
#define pcre_exec webmush_pcre_exec_norec
#include "pcre_exec.c"
#undef pcre_exec
#undef rdepth   /* the stock file #undefs "flags" but not "rdepth" after match() */

#include <emscripten/stack.h>

unsigned int webmush_hybrid_depth = 32;   /* N: native levels before the heap tier */

/* statistics, read by the test build */
unsigned int webmush_heap_entries = 0;
unsigned int webmush_heap_min_free = 0xffffffffu;

/* ONE persistent base frame; its Xnextframe chain survives between calls and
   between execs, so in steady state no frame is malloc'd. */
static heapframe hy_base;     /* Xprevframe = NULL, Xnextframe = NULL (static) */
static int hy_busy = 0;

int
webmush_match_heap(PCRE_PUCHAR eptr, const pcre_uchar *ecode, PCRE_PUCHAR mstart,
  int offset_top, match_data *md, eptrblock *eptrb, unsigned int rdepth)
{
int rc;
unsigned int fr = (unsigned int)emscripten_stack_get_free();
void *saved = md->match_frames_base;
webmush_heap_entries++;
if (fr < webmush_heap_min_free) webmush_heap_min_free = fr;
if (!hy_busy)
  {
  hy_busy = 1;
  hy_base.Xprevframe = NULL;
  md->match_frames_base = &hy_base;
  rc = match(eptr, ecode, mstart, offset_top, md, eptrb, rdepth);
  hy_busy = 0;
  }
else
  {
  /* Re-entered (a callout ran another exec while the chain is in use):
     a temporary base frame on the C stack, released afterwards. */
  heapframe tmp;
  tmp.Xprevframe = NULL;
  tmp.Xnextframe = NULL;
  md->match_frames_base = &tmp;
  rc = match(eptr, ecode, mstart, offset_top, md, eptrb, rdepth);
  release_match_heapframes(&tmp);
  }
md->match_frames_base = saved;
return rc;
}

/* frames held in the persistent chain (excluding the static base) */
int
webmush_heap_held(void)
{
int n = 0;
heapframe *f = hy_base.Xnextframe;
while (f != NULL) { n++; f = f->Xnextframe; }
return n;
}
