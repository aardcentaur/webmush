// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * metaphone.cpp -- the Double Metaphone keys of a word for the host, through
 * the export vm_metaphone (vm.c): the script functions Metaphone and
 * utils.metaphone.
 *
 * The encoding is MString::DoubleMetaphone (Dmetaph.cpp, from MUSHclient),
 * compiled unchanged against compat/mfc/stdafx.h. This file is only its C
 * entry point.
 */
#include "stdafx.h"

#include <Dmetaph.h>

extern "C" {
#include "vm_internal.h"

/*
 * Appends three C strings to `out`, each with its zero byte: what Metaphone
 * returns for `word` with keys of `length` letters, then the primary key and
 * the alternative key. Returns 1 if there is an alternative key, 0 if not, or
 * -1 if memory ran out.
 *
 * DoubleMetaphone shortens a key by writing a zero byte into it. The joined
 * string of a shortened primary key therefore ends before the comma.
 */
int webmush_metaphone(const char *word, int length, VmBuf *out) {
  try {
    MString m(word, length);
    CString str1, str2;
    m.DoubleMetaphone(str1, str2);
    CString joined(str1);
    if (!str2.IsEmpty()) joined += "," + str2;
    for (const CString *s : {&joined, &str1, &str2})
      vmbuf_put(out, s->GetString(), strlen(s->GetString()) + 1);
    return out->failed ? -1 : !str2.IsEmpty();
  } catch (...) {
    return -1;
  }
}

}  // extern "C"
