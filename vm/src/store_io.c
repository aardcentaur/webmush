// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * store_io.c -- the C file layer under Lua's io and os libraries, loadfile,
 * dofile and require (compat/store_stdio.h redirects their stdio calls
 * here), and the module's one import for files, Module.vmStore (store.h).
 *
 * With a store attached (vm_storage_attach), files live in the host's store
 * and behave as the Windows C library's do:
 *   - the mode string goes to the store unchanged ("r", "w+b", "rt", the
 *     Microsoft letters), which decides text or binary; the store converts
 *     line endings and stops text reads at Ctrl-Z;
 *   - error numbers are the Windows C library's, and strerror (here,
 *     webmush_strerror) gives its texts: a failed io.open returns
 *     nil, "path: No such file or directory", 2;
 *   - writing on a handle opened only for reading, or reading one opened only
 *     for writing, fails at once with "Bad file descriptor" (9), as there;
 *   - reads and writes are buffered (4096 bytes, Windows' stream buffer).
 *     Before the position is reported or moved, the bytes read ahead and not
 *     used are given back to the store (Storage.unread), so that the position
 *     in a text file is the store's byte offset, as Windows' ftell gives,
 *     however many CR LF pairs the buffer held;
 *   - io.tmpfile is an anonymous file in the store's memory, binary, read
 *     and write, gone when closed (on Windows a hidden file removed on
 *     close); os.tmpname gives a fresh name in the install folder's temp
 *     folder, created if missing, without creating the file (Windows gives
 *     a name in the user's temp folder, also without creating it);
 *   - io.stdin reads nothing and io.stdout and io.stderr discard what is
 *     written, as MUSHclient has no console.
 * Without a store every call goes to the C library (Emscripten's in-memory
 * files), as before.
 */
#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <emscripten.h>

#include "store.h"

/* The struct these functions use; Lua's four files see it only as
   `webmush_FILE` through compat/store_stdio.h. */
typedef struct webmush_FILE {
  int kind;            /* MF_STORE, MF_REAL, MF_NULL */
  FILE *real;          /* MF_REAL: the C library's stream */
  int h;               /* MF_STORE: the host's handle */
  int can_read, can_write;
  int err, eof;
  int bufmode;         /* _IOFBF, _IOLBF (the same on Windows), _IONBF */
  size_t bufsize;
  unsigned char *buf;  /* UNGET bytes of room for ungetc, then bufsize bytes */
  size_t rpos, rend;   /* read ahead: buf[rpos..rend) not yet used */
  size_t wlen;         /* written and not yet given to the store: buf[UNGET..UNGET+wlen) */
} webmush_FILE;

#define MF_STORE 0
#define MF_REAL 1
#define MF_NULL 2
#define UNGET 8
#define DEFAULT_BUF 4096

int webmush_store_on = 0;

EM_JS(double, js_store, (int op, double a, double b, double c, double d), {
  return Module.vmStore ? Module.vmStore(op, a, b, c, d) : -5;
});

double webmush_store(int op, double a, double b, double c, double d) {
  return js_store(op, a, b, c, d);
}

static double st(int op, double a, double b, double c, double d) {
  return js_store(op, a, b, c, d);
}

/* ------------------------------------------------------------ error texts */

/* The Windows C library's strerror texts (errno.h numbering). */
static const char *const WIN_TEXT[] = {
  "No error", "Operation not permitted", "No such file or directory", "No such process",
  "Interrupted function call", "Input/output error", "No such device or address",
  "Arg list too long", "Exec format error", "Bad file descriptor", "No child processes",
  "Resource temporarily unavailable", "Not enough space", "Permission denied", "Bad address",
  "Unknown error", "Resource device", "File exists", "Improper link", "No such device",
  "Not a directory", "Is a directory", "Invalid argument", "Too many open files in system",
  "Too many open files", "Inappropriate I/O control operation", "Unknown error",
  "File too large", "No space left on device", "Invalid seek", "Read-only file system",
  "Too many links", "Broken pipe", "Domain error", "Result too large", "Unknown error",
  "Resource deadlock avoided", "Unknown error", "Filename too long", "No locks available",
  "Function not implemented", "Directory not empty", "Illegal byte sequence",
};

char *webmush_strerror(int en) {
  if (!webmush_store_on) return strerror(en);
  if (en >= 0 && en < (int)(sizeof WIN_TEXT / sizeof WIN_TEXT[0])) return (char *)WIN_TEXT[en];
  return (char *)"Unknown error";
}

/* a store result: >= 0, or set errno and return -1 */
static double ok_or_errno(double r) {
  if (r >= 0) return r;
  errno = (int)-r;
  return -1;
}

/* ------------------------------------------------------- the std streams */

static webmush_FILE std_files[3];
static int std_ready = 0;

webmush_FILE *webmush_std(int which) {
  if (!std_ready) {
    int i;
    for (i = 0; i < 3; i++) memset(&std_files[i], 0, sizeof std_files[i]);
    std_ready = 1;
  }
  webmush_FILE *f = &std_files[which];
  if (webmush_store_on) {
    f->kind = MF_NULL;
    f->real = NULL;
    f->can_read = which == 0;
    f->can_write = which != 0;
  } else {
    f->kind = MF_REAL;
    f->real = which == 0 ? stdin : which == 1 ? stdout : stderr;
  }
  return f;
}

static int is_std(webmush_FILE *f) { return f >= std_files && f < std_files + 3; }

/* ------------------------------------------------------------ open, close */

static webmush_FILE *new_file(void) {
  webmush_FILE *f = calloc(1, sizeof *f);
  if (!f) { errno = ENOMEM; return NULL; }
  f->bufmode = _IOFBF;
  f->bufsize = DEFAULT_BUF;
  return f;
}

static void mode_rights(webmush_FILE *f, const char *mode) {
  int plus = strchr(mode, '+') != NULL;
  f->can_read = mode[0] == 'r' || plus;
  f->can_write = mode[0] != 'r' || plus;
}

static webmush_FILE *open_store(webmush_FILE *f, const char *path, const char *mode) {
  double h = st(ST_OPEN, (double)(size_t)path, (double)strlen(path), (double)(size_t)mode, 0);
  if (ok_or_errno(h) < 0) return NULL;
  f->kind = MF_STORE;
  f->h = (int)h;
  mode_rights(f, mode);
  return f;
}

webmush_FILE *webmush_fopen(const char *path, const char *mode) {
  webmush_FILE *f = new_file();
  if (!f) return NULL;
  if (webmush_store_on) {
    if (open_store(f, path, mode)) return f;
  } else {
    f->kind = MF_REAL;
    f->real = fopen(path, mode);
    if (f->real) return f;
  }
  {
    int en = errno;
    free(f);
    errno = en;
  }
  return NULL;
}

webmush_FILE *webmush_tmpfile(void) {
  webmush_FILE *f = new_file();
  if (!f) return NULL;
  if (webmush_store_on) {
    double h = st(ST_TMPFILE, 0, 0, 0, 0);
    if (ok_or_errno(h) >= 0) {
      f->kind = MF_STORE;
      f->h = (int)h;
      f->can_read = f->can_write = 1;
      return f;
    }
  } else {
    f->kind = MF_REAL;
    f->real = tmpfile();
    if (f->real) return f;
  }
  {
    int en = errno;
    free(f);
    errno = en;
  }
  return NULL;
}

static int flush_writes(webmush_FILE *f);
static int drop_reads(webmush_FILE *f);

/* gives the store everything pending and closes the store's file; the
   struct stays */
static int close_store(webmush_FILE *f) {
  int r = 0, en = 0;
  if (flush_writes(f) != 0) { r = EOF; en = errno; }
  if (ok_or_errno(st(ST_CLOSE, f->h, 0, 0, 0)) < 0 && r == 0) { r = EOF; en = errno; }
  f->rpos = f->rend = 0;
  f->wlen = 0;
  if (r) errno = en;
  return r;
}

int webmush_fclose(webmush_FILE *f) {
  int r = 0;
  if (is_std(f)) return f->kind == MF_REAL ? fclose(f->real) : 0;
  if (f->kind == MF_STORE) r = close_store(f);
  else if (f->kind == MF_REAL) r = fclose(f->real);
  {
    int en = errno;
    free(f->buf);
    free(f);
    errno = en;
  }
  return r;
}

webmush_FILE *webmush_freopen(const char *path, const char *mode, webmush_FILE *f) {
  if (f->kind == MF_REAL) {
    FILE *r = freopen(path, mode, f->real);
    if (!r) { int en = errno; free(f->buf); free(f); errno = en; return NULL; }
    f->real = r;
    return f;
  }
  if (f->kind == MF_STORE) close_store(f);
  f->err = f->eof = 0;
  if (webmush_store_on && open_store(f, path, mode)) return f;
  {
    int en = errno;
    if (!is_std(f)) { free(f->buf); free(f); }
    errno = en;
  }
  return NULL;
}

/* ------------------------------------------------------------- buffering */

static int ensure_buf(webmush_FILE *f) {
  if (f->buf) return 0;
  f->buf = malloc(UNGET + (f->bufsize ? f->bufsize : 1));
  if (!f->buf) { errno = ENOMEM; f->err = 1; return -1; }
  f->rpos = f->rend = UNGET;
  return 0;
}

/* gives the store the bytes written and not yet passed on */
static int flush_writes(webmush_FILE *f) {
  size_t done = 0;
  while (done < f->wlen) {
    double n = st(ST_WRITE, f->h, (double)(size_t)(f->buf + UNGET + done), (double)(f->wlen - done), 0);
    if (ok_or_errno(n) < 0) {
      f->err = 1;
      f->wlen = 0;
      return EOF;
    }
    if (n == 0) { errno = WIN_EIO; f->err = 1; f->wlen = 0; return EOF; }
    done += (size_t)n;
  }
  f->wlen = 0;
  return 0;
}

/* gives the store back the bytes read ahead and not used, so that its
   position is just after the last byte used; returns the position or -1 */
static double give_back(webmush_FILE *f) {
  size_t unread = f->rend > f->rpos ? f->rend - f->rpos : 0;
  f->rpos = f->rend = UNGET;
  if (unread == 0) return st(ST_TELL, f->h, 0, 0, 0);
  return st(ST_UNREAD, f->h, (double)unread, 0, 0);
}

static int drop_reads(webmush_FILE *f) {
  if (f->rend > f->rpos) {
    if (ok_or_errno(give_back(f)) < 0) { f->err = 1; return EOF; }
  }
  f->rpos = f->rend = UNGET;
  return 0;
}

/* refills the read buffer: 1 with bytes, 0 at the end, -1 on an error */
static int fill(webmush_FILE *f) {
  double n;
  if (!f->can_read) { errno = WIN_EBADF; f->err = 1; return -1; }
  if (f->wlen && flush_writes(f) != 0) return -1;
  if (ensure_buf(f) != 0) return -1;
  n = st(ST_READ, f->h, (double)(size_t)(f->buf + UNGET),
         (double)(f->bufmode == _IONBF ? 1 : f->bufsize), 0);
  if (ok_or_errno(n) < 0) { f->err = 1; return -1; }
  if (n == 0) { f->eof = 1; return 0; }
  f->rpos = UNGET;
  f->rend = UNGET + (size_t)n;
  return 1;
}

/* ---------------------------------------------------------------- reading */

int webmush_getc(webmush_FILE *f) {
  if (f->kind == MF_REAL) return getc(f->real);
  if (f->kind == MF_NULL) {
    if (!f->can_read) { errno = WIN_EBADF; f->err = 1; return EOF; }
    f->eof = 1;
    return EOF;
  }
  if (f->buf && f->rpos < f->rend) return f->buf[f->rpos++];
  if (fill(f) <= 0) return EOF;
  return f->buf[f->rpos++];
}

int webmush_ungetc(int c, webmush_FILE *f) {
  if (f->kind == MF_REAL) return ungetc(c, f->real);
  if (c == EOF || f->kind != MF_STORE) return EOF;
  if (ensure_buf(f) != 0 || f->rpos == 0) return EOF;
  f->buf[--f->rpos] = (unsigned char)c;
  f->eof = 0;
  return c & 0xff;
}

char *webmush_fgets(char *s, int n, webmush_FILE *f) {
  int i = 0;
  if (f->kind == MF_REAL) return fgets(s, n, f->real);
  if (n <= 0) return NULL;
  while (i < n - 1) {
    unsigned char *p, *nl;
    size_t avail, take;
    if (f->kind != MF_STORE || !f->buf || f->rpos >= f->rend) {
      int c = webmush_getc(f);
      if (c == EOF) break;
      s[i++] = (char)c;
      if (c == '\n') break;
      continue;
    }
    p = f->buf + f->rpos;
    avail = f->rend - f->rpos;
    take = (size_t)(n - 1 - i) < avail ? (size_t)(n - 1 - i) : avail;
    nl = memchr(p, '\n', take);
    if (nl) take = (size_t)(nl - p) + 1;
    memcpy(s + i, p, take);
    f->rpos += take;
    i += (int)take;
    if (nl) break;
  }
  if (i == 0) return NULL;
  s[i] = 0;
  return s;
}

size_t webmush_fread(void *ptr, size_t size, size_t n, webmush_FILE *f) {
  unsigned char *out = ptr;
  size_t want, got = 0;
  if (f->kind == MF_REAL) return fread(ptr, size, n, f->real);
  if (size == 0 || n == 0) return 0;
  want = size * n;
  if (f->kind == MF_NULL) {
    if (!f->can_read) { errno = WIN_EBADF; f->err = 1; return 0; }
    f->eof = 1;
    return 0;
  }
  while (got < want) {
    if (f->buf && f->rpos < f->rend) {
      size_t take = f->rend - f->rpos;
      if (take > want - got) take = want - got;
      memcpy(out + got, f->buf + f->rpos, take);
      f->rpos += take;
      got += take;
      continue;
    }
    if (f->bufmode != _IONBF && want - got >= f->bufsize && f->can_read) {
      /* a large read goes straight into the caller's memory */
      double r;
      if (f->wlen && flush_writes(f) != 0) break;
      r = st(ST_READ, f->h, (double)(size_t)(out + got), (double)(want - got), 0);
      if (ok_or_errno(r) < 0) { f->err = 1; break; }
      if (r == 0) { f->eof = 1; break; }
      got += (size_t)r;
      continue;
    }
    if (fill(f) <= 0) break;
  }
  return got / size;
}

/* fscanf with Lua's one format, LUA_NUMBER_SCAN ("%lf"): skips white space
   and reads a number as the Windows C library's scanf does (decimal with
   exponent, hexadecimal with "0x", "inf", "nan"); the first byte that cannot
   continue the number is given back. Returns 1, 0 (no number) or EOF. */
static int scan_double(webmush_FILE *f, double *out) {
  char t[512];
  int n = 0, c, digits = 0;
#define PUT(ch) do { if (n < (int)sizeof t - 1) t[n++] = (char)(ch); } while (0)
  do c = webmush_getc(f); while (c != EOF && isspace(c));
  if (c == EOF) return EOF;
  if (c == '+' || c == '-') { PUT(c); c = webmush_getc(f); }
  if (c == 'i' || c == 'I' || c == 'n' || c == 'N') {
    const char *word = (c == 'i' || c == 'I') ? "infinity" : "nan";
    int k = 0;
    while (word[k] && c != EOF && tolower(c) == word[k]) { PUT(c); k++; c = webmush_getc(f); }
    if (c != EOF) webmush_ungetc(c, f);
    if (word[0] == 'i' ? (k == 3 || k == 8) : k == 3) {
      t[n] = 0;
      *out = strtod(t, NULL);
      return 1;
    }
    return 0;
  }
  if (c == '0') {
    PUT(c);
    digits++;
    c = webmush_getc(f);
    if (c == 'x' || c == 'X') {
      int hex = 0;
      PUT(c);
      c = webmush_getc(f);
      while (c != EOF && isxdigit(c)) { PUT(c); hex++; c = webmush_getc(f); }
      if (c == '.') { PUT(c); c = webmush_getc(f);
        while (c != EOF && isxdigit(c)) { PUT(c); hex++; c = webmush_getc(f); } }
      if (hex && (c == 'p' || c == 'P')) {
        PUT(c); c = webmush_getc(f);
        if (c == '+' || c == '-') { PUT(c); c = webmush_getc(f); }
        while (c != EOF && isdigit(c)) { PUT(c); c = webmush_getc(f); }
      }
      if (c != EOF) webmush_ungetc(c, f);
      t[n] = 0;
      *out = strtod(t, NULL);
      return 1;
    }
  }
  while (c != EOF && isdigit(c)) { PUT(c); digits++; c = webmush_getc(f); }
  if (c == '.') {
    PUT(c);
    c = webmush_getc(f);
    while (c != EOF && isdigit(c)) { PUT(c); digits++; c = webmush_getc(f); }
  }
  if (digits && (c == 'e' || c == 'E')) {
    PUT(c);
    c = webmush_getc(f);
    if (c == '+' || c == '-') { PUT(c); c = webmush_getc(f); }
    while (c != EOF && isdigit(c)) { PUT(c); c = webmush_getc(f); }
  }
  if (c != EOF) webmush_ungetc(c, f);
#undef PUT
  if (!digits) return 0;
  t[n] = 0;
  *out = strtod(t, NULL);
  return 1;
}

int webmush_fscanf(webmush_FILE *f, const char *fmt, ...) {
  va_list ap;
  int r;
  va_start(ap, fmt);
  if (f->kind == MF_REAL) {
    r = vfscanf(f->real, fmt, ap);
  } else if (strcmp(fmt, "%lf") == 0) {
    r = f->kind == MF_NULL ? EOF : scan_double(f, va_arg(ap, double *));
  } else {
    errno = WIN_EINVAL;
    r = EOF;
  }
  va_end(ap);
  return r;
}

/* ---------------------------------------------------------------- writing */

size_t webmush_fwrite(const void *ptr, size_t size, size_t n, webmush_FILE *f) {
  const unsigned char *in = ptr;
  size_t want, done = 0;
  if (f->kind == MF_REAL) return fwrite(ptr, size, n, f->real);
  if (size == 0 || n == 0) return 0;
  want = size * n;
  if (!f->can_write) { errno = WIN_EBADF; f->err = 1; return 0; }
  if (f->kind == MF_NULL) return n;
  if (drop_reads(f) != 0) return 0;
  if (ensure_buf(f) != 0) return 0;
  if (f->bufmode == _IONBF || want >= f->bufsize) {
    if (flush_writes(f) != 0) return 0;
    while (done < want) {
      double r = st(ST_WRITE, f->h, (double)(size_t)(in + done), (double)(want - done), 0);
      if (ok_or_errno(r) < 0 || r == 0) { if (r == 0) errno = WIN_EIO; f->err = 1; break; }
      done += (size_t)r;
    }
    return done / size;
  }
  while (done < want) {
    size_t room = f->bufsize - f->wlen, take = want - done < room ? want - done : room;
    memcpy(f->buf + UNGET + f->wlen, in + done, take);
    f->wlen += take;
    done += take;
    if (f->wlen == f->bufsize && flush_writes(f) != 0) return (done - take) / size;
  }
  return n;
}

int webmush_fprintf(webmush_FILE *f, const char *fmt, ...) {
  char small[256], *p = small;
  va_list ap, ap2;
  int len;
  va_start(ap, fmt);
  if (f->kind == MF_REAL) {
    len = vfprintf(f->real, fmt, ap);
    va_end(ap);
    return len;
  }
  va_copy(ap2, ap);
  len = vsnprintf(small, sizeof small, fmt, ap);
  va_end(ap);
  if (len < 0) { va_end(ap2); return len; }
  if ((size_t)len >= sizeof small) {
    p = malloc((size_t)len + 1);
    if (!p) { va_end(ap2); errno = ENOMEM; return -1; }
    vsnprintf(p, (size_t)len + 1, fmt, ap2);
  }
  va_end(ap2);
  if (webmush_fwrite(p, 1, (size_t)len, f) != (size_t)len) len = -1;
  if (p != small) free(p);
  return len;
}

int webmush_fflush(webmush_FILE *f) {
  if (f == NULL) return fflush(NULL);
  if (f->kind == MF_REAL) return fflush(f->real);
  if (f->kind == MF_NULL) return 0;
  return flush_writes(f);
}

/* --------------------------------------------------------------- position */

int webmush_fseek(webmush_FILE *f, long offset, int whence) {
  double r;
  if (f->kind == MF_REAL) return fseek(f->real, offset, whence);
  if (f->kind == MF_NULL) { f->eof = 0; return 0; }
  if (whence != SEEK_SET && whence != SEEK_CUR && whence != SEEK_END) {
    errno = WIN_EINVAL;
    return -1;
  }
  if (flush_writes(f) != 0) return -1;
  if (whence == SEEK_CUR) {
    if (drop_reads(f) != 0) return -1;
  } else {
    f->rpos = f->rend = UNGET;
  }
  r = st(ST_SEEK, f->h, (double)offset, whence == SEEK_SET ? 0 : whence == SEEK_CUR ? 1 : 2, 0);
  if (ok_or_errno(r) < 0) return -1;
  f->eof = 0;
  return 0;
}

long webmush_ftell(webmush_FILE *f) {
  double r;
  if (f->kind == MF_REAL) return ftell(f->real);
  if (f->kind == MF_NULL) return 0;
  if (f->wlen && flush_writes(f) != 0) return -1;
  r = (f->buf && f->rend > f->rpos) ? give_back(f) : st(ST_TELL, f->h, 0, 0, 0);
  if (ok_or_errno(r) < 0) return -1;
  if (r > (double)LONG_MAX) { errno = WIN_EINVAL; return -1; }
  return (long)r;
}

int webmush_setvbuf(webmush_FILE *f, char *buf, int mode, size_t size) {
  (void)buf;
  if (f->kind == MF_REAL) return setvbuf(f->real, NULL, mode, size);
  if (mode != _IOFBF && mode != _IOLBF && mode != _IONBF) { errno = WIN_EINVAL; return -1; }
  /* the Windows C library: a buffer of 2 to INT_MAX bytes */
  if (mode != _IONBF && (size < 2 || size > INT_MAX)) { errno = WIN_EINVAL; return -1; }
  if (f->kind == MF_NULL) return 0;
  if (flush_writes(f) != 0 || drop_reads(f) != 0) return -1;
  free(f->buf);
  f->buf = NULL;
  f->bufmode = mode;
  f->bufsize = mode == _IONBF ? 1 : size;
  return 0;
}

int webmush_feof(webmush_FILE *f) { return f->kind == MF_REAL ? feof(f->real) : f->eof; }
int webmush_ferror(webmush_FILE *f) { return f->kind == MF_REAL ? ferror(f->real) : f->err; }
void webmush_clearerr(webmush_FILE *f) {
  if (f->kind == MF_REAL) clearerr(f->real);
  else f->err = f->eof = 0;
}

/* ------------------------------------------------------------------ names */

int webmush_remove(const char *path) {
  if (!webmush_store_on) return remove(path);
  return ok_or_errno(st(ST_REMOVE, (double)(size_t)path, (double)strlen(path), 0, 0)) < 0 ? -1 : 0;
}

int webmush_rename(const char *from, const char *to) {
  if (!webmush_store_on) return rename(from, to);
  return ok_or_errno(st(ST_RENAME, (double)(size_t)from, (double)strlen(from),
                        (double)(size_t)to, (double)strlen(to))) < 0 ? -1 : 0;
}

/* os.tmpname's buffer holds L_tmpnam (260) bytes: see compat/store_stdio.h */
char *webmush_tmpnam(char *buf) {
  static char own[260];
  double n;
  if (!webmush_store_on) return tmpnam(buf);
  if (!buf) buf = own;
  n = st(ST_TMPNAME, (double)(size_t)buf, 259, 0, 0);
  if (ok_or_errno(n) < 0) return NULL;
  buf[(size_t)n] = 0;
  return buf;
}
