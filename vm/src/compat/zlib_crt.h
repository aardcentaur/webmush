// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/zlib_crt.h -- force-included (clang -include) when compiling zlib's
 * gz*.c files.
 *
 * MUSHclient's copy of zlib/gzguts.h defines open/read/write/close as the
 * Microsoft CRT names _open/_read/_write/_close unconditionally (stock zlib
 * only does so on Windows). Emscripten's libc has no such names, so they are
 * declared here and defined in compat/mswin_compat.c as plain forwards to the
 * POSIX calls. Nothing in the Lua libraries calls the gz* API; this only lets
 * all of MUSHclient's zlib compile.
 */
#ifndef WEBMUSH_COMPAT_ZLIB_CRT_H
#define WEBMUSH_COMPAT_ZLIB_CRT_H
#include <stddef.h>
int _open(const char *path, int flags, ...);
int _read(int fd, void *buf, unsigned int count);
int _write(int fd, const void *buf, unsigned int count);
int _close(int fd);
#endif
