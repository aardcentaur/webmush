// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/store_stdio.h -- force-included (clang -include) when compiling
 * Lua's liolib.c, lauxlib.c, loslib.c and loadlib.c, so that every file
 * Lua opens (io, dofile, loadfile, require's search, os.remove, os.rename,
 * os.tmpname, io.tmpfile) goes through the module's own C file layer,
 * store_io.c, instead of the C library's stdio. No line of Lua is edited:
 * the names are redirected here, before Lua's sources include <stdio.h>.
 *
 * With a store attached the layer gives the Windows C library's behaviour
 * (text mode, error numbers and their texts, positions in text files);
 * without one it hands every call to the C library unchanged.
 *
 * `FILE` becomes `webmush_FILE` only in these four files, so Lua's file
 * handles hold the layer's objects; nothing else in the module sees them.
 */
#ifndef WEBMUSH_COMPAT_STORE_STDIO_H
#define WEBMUSH_COMPAT_STORE_STDIO_H

#include <stdio.h>
#include <string.h>
#include <errno.h>
#include <stddef.h>

typedef struct webmush_FILE webmush_FILE;

webmush_FILE *webmush_std(int which);
webmush_FILE *webmush_fopen(const char *path, const char *mode);
webmush_FILE *webmush_freopen(const char *path, const char *mode, webmush_FILE *f);
webmush_FILE *webmush_tmpfile(void);
int webmush_fclose(webmush_FILE *f);
int webmush_getc(webmush_FILE *f);
int webmush_ungetc(int c, webmush_FILE *f);
char *webmush_fgets(char *s, int n, webmush_FILE *f);
size_t webmush_fread(void *p, size_t size, size_t n, webmush_FILE *f);
size_t webmush_fwrite(const void *p, size_t size, size_t n, webmush_FILE *f);
int webmush_fprintf(webmush_FILE *f, const char *fmt, ...);
int webmush_fscanf(webmush_FILE *f, const char *fmt, ...);
int webmush_fseek(webmush_FILE *f, long offset, int whence);
long webmush_ftell(webmush_FILE *f);
int webmush_fflush(webmush_FILE *f);
int webmush_setvbuf(webmush_FILE *f, char *buf, int mode, size_t size);
int webmush_feof(webmush_FILE *f);
int webmush_ferror(webmush_FILE *f);
void webmush_clearerr(webmush_FILE *f);
int webmush_remove(const char *path);
int webmush_rename(const char *from, const char *to);
char *webmush_tmpnam(char *buf);
char *webmush_strerror(int en);

#undef FILE
#define FILE webmush_FILE
#undef stdin
#undef stdout
#undef stderr
#define stdin (webmush_std(0))
#define stdout (webmush_std(1))
#define stderr (webmush_std(2))
#undef getc
#undef ungetc
#define fopen webmush_fopen
#define freopen webmush_freopen
#define tmpfile webmush_tmpfile
#define fclose webmush_fclose
#define getc webmush_getc
#define ungetc webmush_ungetc
#define fgets webmush_fgets
#define fread webmush_fread
#define fwrite webmush_fwrite
#define fprintf webmush_fprintf
#define fscanf webmush_fscanf
#define fseek webmush_fseek
#define ftell webmush_ftell
#define fflush webmush_fflush
#define setvbuf webmush_setvbuf
#define feof webmush_feof
#define ferror webmush_ferror
#define clearerr webmush_clearerr
#define remove webmush_remove
#define rename webmush_rename
#define tmpnam webmush_tmpnam
#define strerror webmush_strerror
/* os.tmpname's buffer: room for a full Windows path (MAX_PATH) */
#undef L_tmpnam
#define L_tmpnam 260

#endif
