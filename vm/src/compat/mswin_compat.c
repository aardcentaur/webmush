// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/mswin_compat.c -- the Microsoft CRT functions MUSHclient's C helpers
 * call that Emscripten's libc lacks. See compat/io.h and compat/mswin.h.
 *
 * The _findfirsti64 family (utils.readdir) lists the host's store when one is
 * attached (store.h, ST_READDIR: the store matches the pattern as Windows
 * does), and Emscripten's in-memory files otherwise.
 */
#include <dirent.h>
#include <errno.h>
#include <fnmatch.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include "io.h"
#include "mswin.h"
#include "../store.h"

/* _ui64toa: unsigned 64-bit integer to text in base 2..36, lower case
   (as the Microsoft CRT does; bits.c upper-cases the result itself). */
char *_ui64toa(unsigned long long value, char *buffer, int radix) {
  char tmp[66];
  int n = 0, i;
  if (radix < 2 || radix > 36) { buffer[0] = 0; return buffer; }
  do {
    int d = (int)(value % (unsigned)radix);
    tmp[n++] = (char)(d < 10 ? '0' + d : 'a' + d - 10);
    value /= (unsigned)radix;
  } while (value);
  for (i = 0; i < n; i++) buffer[i] = tmp[n - 1 - i];
  buffer[n] = 0;
  return buffer;
}

/* _findfirsti64 family: one open scan at a time is enough for readdir. */
#define MAX_FINDS 16
static struct {
  DIR *dir;
  char path[1024];   /* directory, with trailing '/' */
  char pattern[260];
} finds[MAX_FINDS];

static int fill_next(int h, struct _finddatai64_t *data) {
  struct dirent *e;
  while ((e = readdir(finds[h].dir)) != NULL) {
    char full[1300];
    struct stat st;
    if (fnmatch(finds[h].pattern, e->d_name, FNM_CASEFOLD) != 0) continue;
    memset(data, 0, sizeof *data);
    strncpy(data->name, e->d_name, sizeof data->name - 1);
    strcpy(full, finds[h].path);
    strncat(full, e->d_name, sizeof full - strlen(full) - 1);
    if (stat(full, &st) == 0) {
      data->size = (long long)st.st_size;
      data->time_create = -1;
      data->time_access = (long long)st.st_atime;
      data->time_write = (long long)st.st_mtime;
      data->attrib = S_ISDIR(st.st_mode) ? _A_SUBDIR : _A_ARCH;
      if (!(st.st_mode & S_IWUSR)) data->attrib |= _A_RDONLY;
    }
    return 0;
  }
  errno = ENOENT;
  return -1;
}

/* Listings from the store: handles MAX_FINDS and up. */
static struct {
  unsigned char *list;   /* the listing (store.h), malloc'd by the host */
  size_t pos;            /* the next entry */
  unsigned left;         /* entries not yet returned */
} sfinds[MAX_FINDS];

static unsigned rd32(const unsigned char *p) {
  return (unsigned)p[0] | (unsigned)p[1] << 8 | (unsigned)p[2] << 16 | (unsigned)p[3] << 24;
}
static double rdf64(const unsigned char *p) {
  double d;
  memcpy(&d, p, 8);
  return d;
}

static int store_next(int s, struct _finddatai64_t *data) {
  const unsigned char *p;
  unsigned nlen;
  if (sfinds[s].left == 0) { errno = ENOENT; return -1; }
  p = sfinds[s].list + sfinds[s].pos;
  nlen = rd32(p);
  memset(data, 0, sizeof *data);
  memcpy(data->name, p + 4, nlen < sizeof data->name - 1 ? nlen : sizeof data->name - 1);
  p += 4 + nlen;
  data->attrib = rd32(p);
  data->size = (long long)rdf64(p + 4);
  data->time_create = (long long)rdf64(p + 12);
  data->time_access = (long long)rdf64(p + 20);
  data->time_write = (long long)rdf64(p + 28);
  sfinds[s].pos += 4 + nlen + 4 + 32;
  sfinds[s].left--;
  return 0;
}

static int store_findfirst(const char *spec, struct _finddatai64_t *data) {
  int s;
  double r;
  for (s = 0; s < MAX_FINDS && sfinds[s].list; s++) {}
  if (s == MAX_FINDS) { errno = EINVAL; return -1; }
  r = webmush_store(ST_READDIR, (double)(size_t)spec, (double)strlen(spec), 0, 0);
  if (r <= 0) {
    errno = r == -WIN_EINVAL ? EINVAL : ENOENT;
    return -1;
  }
  sfinds[s].list = (unsigned char *)(size_t)r;
  sfinds[s].left = rd32(sfinds[s].list);
  sfinds[s].pos = 4;
  if (store_next(s, data) != 0) {
    free(sfinds[s].list);
    sfinds[s].list = NULL;
    errno = ENOENT;
    return -1;
  }
  return MAX_FINDS + s;
}

static int fs_findfirst(const char *spec, struct _finddatai64_t *data) {
  int h;
  size_t i, len = strlen(spec), cut = 0;
  char *dirpart;
  if (len == 0 || len >= sizeof finds[0].path) { errno = EINVAL; return -1; }
  for (h = 0; h < MAX_FINDS && finds[h].dir; h++) {}
  if (h == MAX_FINDS) { errno = EINVAL; return -1; }
  /* Split "dir\pattern" or "dir/pattern"; backslashes become '/'. */
  for (i = 0; i < len; i++) if (spec[i] == '/' || spec[i] == '\\') cut = i + 1;
  dirpart = finds[h].path;
  if (cut == 0) strcpy(dirpart, "./");
  else {
    memcpy(dirpart, spec, cut);
    dirpart[cut] = 0;
    for (i = 0; i < cut; i++) if (dirpart[i] == '\\') dirpart[i] = '/';
  }
  strncpy(finds[h].pattern, spec + cut, sizeof finds[h].pattern - 1);
  finds[h].pattern[sizeof finds[h].pattern - 1] = 0;
  if (finds[h].pattern[0] == 0) strcpy(finds[h].pattern, "*");
  finds[h].dir = opendir(dirpart);
  if (!finds[h].dir) { errno = ENOENT; return -1; }
  if (fill_next(h, data) != 0) { _findclose(h); errno = ENOENT; return -1; }
  return h;
}

intptr_t _findfirsti64(const char *spec, struct _finddatai64_t *data) {
  return webmush_store_on ? store_findfirst(spec, data) : fs_findfirst(spec, data);
}

int _findnexti64(intptr_t h, struct _finddatai64_t *data) {
  if (h >= MAX_FINDS && h < 2 * MAX_FINDS && sfinds[h - MAX_FINDS].list) {
    return store_next(h - MAX_FINDS, data);
  }
  if (h < 0 || h >= MAX_FINDS || !finds[h].dir) { errno = EINVAL; return -1; }
  return fill_next(h, data);
}

int _findclose(intptr_t h) {
  if (h >= MAX_FINDS && h < 2 * MAX_FINDS && sfinds[h - MAX_FINDS].list) {
    free(sfinds[h - MAX_FINDS].list);
    sfinds[h - MAX_FINDS].list = NULL;
    return 0;
  }
  if (h < 0 || h >= MAX_FINDS || !finds[h].dir) return -1;
  closedir(finds[h].dir);
  finds[h].dir = NULL;
  return 0;
}

/* _open/_read/_write/_close for zlib's gz*.c (see compat/zlib_crt.h). */
#include <fcntl.h>
#include <stdarg.h>
#include <unistd.h>
#include "zlib_crt.h"

int _open(const char *path, int flags, ...) {
  int mode = 0;
  if (flags & O_CREAT) {
    va_list ap;
    va_start(ap, flags);
    mode = va_arg(ap, int);
    va_end(ap);
  }
  return open(path, flags, mode);
}
int _read(int fd, void *buf, unsigned int count) { return (int)read(fd, buf, count); }
int _write(int fd, const void *buf, unsigned int count) { return (int)write(fd, buf, count); }
int _close(int fd) { return close(fd); }
