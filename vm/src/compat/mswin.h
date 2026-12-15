// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/mswin.h -- force-included (clang -include) when compiling
 * MUSHclient's scripting/bits.c.
 *
 * bits.c calls the Microsoft CRT function _ui64toa, which Emscripten's libc
 * does not have; C99 forbids calling an undeclared function, so it needs a
 * prototype. The definition is in compat/mswin_compat.c. (__int64, the other
 * Microsoft-ism in bits.c, is accepted by clang under -fms-extensions.)
 */
#ifndef WEBMUSH_COMPAT_MSWIN_H
#define WEBMUSH_COMPAT_MSWIN_H

char *_ui64toa(unsigned long long value, char *buffer, int radix);

#endif
