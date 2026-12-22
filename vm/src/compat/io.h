// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/io.h -- stand-in for the Microsoft CRT header <io.h>.
 *
 * MUSHclient's scripting/lua_compress.c includes <io.h> for the
 * _findfirsti64/_findnexti64/_findclose directory scan behind utils.readdir.
 * Emscripten's libc has no <io.h>. Rather than edit lua_compress.c, this
 * header (found first on the include path) supplies the few names it uses,
 * implemented in compat/mswin_compat.c over POSIX opendir/readdir/fnmatch.
 *
 * Only what lua_compress.c touches is provided.
 */
#ifndef WEBMUSH_COMPAT_IO_H
#define WEBMUSH_COMPAT_IO_H

#include <stdint.h>
#include <time.h>

#define _A_NORMAL 0x00
#define _A_RDONLY 0x01
#define _A_HIDDEN 0x02
#define _A_SYSTEM 0x04
#define _A_SUBDIR 0x10
#define _A_ARCH   0x20

struct _finddatai64_t {
  unsigned attrib;
  long long time_create;  /* -1 when unknown (as on FAT) */
  long long time_access;
  long long time_write;
  long long size;
  char name[260];
};

/* Returns a handle >= 0, or -1 with errno set (EINVAL or ENOENT). The handle
   is an intptr_t, as in the Microsoft CRT. */
intptr_t _findfirsti64(const char *spec, struct _finddatai64_t *data);
int _findnexti64(intptr_t handle, struct _finddatai64_t *data);
int _findclose(intptr_t handle);

#endif
