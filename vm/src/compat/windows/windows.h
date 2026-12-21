// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/windows/windows.h -- a shim for the Windows headers, so that
 * Windows C++ sources that build bitmaps in memory compile unchanged into the
 * module. A source gets it in place of the real header by having this
 * directory on its include path. It holds the integer types, the bitmap file
 * and info structures, and a few GDI and file functions; anything else a
 * source uses is a compile error, which shows what would have to be added.
 *
 * A bitmap is a WindowsBitmap in ordinary memory. CreateDIBSection allocates
 * one, SetDIBits converts rows whose channels are given by bit masks into it,
 * and DeleteObject frees it. The path and file functions always report that
 * no file was found, so a source should be given its files' bytes and decode
 * from memory. The definitions are in compat/windows_standins.cpp.
 */
#ifndef WEBMUSH_COMPAT_WINDOWS_H
#define WEBMUSH_COMPAT_WINDOWS_H

#include <stddef.h>
#include <stdio.h>
#include <wchar.h>

typedef unsigned char BYTE;
typedef unsigned short WORD;
typedef unsigned long DWORD;
typedef long LONG;
typedef int BOOL;
typedef unsigned int UINT;
typedef void *HANDLE;
typedef void *HDC;
typedef void *HGDIOBJ;
typedef const char *LPCTSTR;
typedef const wchar_t *LPCWSTR;
typedef wchar_t *LPWSTR;

static_assert(sizeof(DWORD) == 4 && sizeof(LONG) == 4, "Windows' 32-bit integer types");

#define MAXLONG 0x7fffffffL
#define MAXDWORD 0xffffffffUL
#define MAX_PATH 260
#define CP_ACP 0
#define ERROR_FILE_NOT_FOUND 2UL
#define ERROR_PATH_NOT_FOUND 3UL
#define BI_RGB 0UL
#define BI_RLE8 1UL
#define BI_RLE4 2UL
#define BI_BITFIELDS 3UL
#define DIB_RGB_COLORS 0U

#pragma pack(push, 2)
typedef struct tagBITMAPFILEHEADER {
  WORD bfType;
  DWORD bfSize;
  WORD bfReserved1, bfReserved2;
  DWORD bfOffBits;
} BITMAPFILEHEADER;
#pragma pack(pop)

typedef struct tagBITMAPCOREHEADER {
  DWORD bcSize;
  WORD bcWidth, bcHeight, bcPlanes, bcBitCount;
} BITMAPCOREHEADER;

typedef struct tagBITMAPINFOHEADER {
  DWORD biSize;
  LONG biWidth, biHeight;
  WORD biPlanes, biBitCount;
  DWORD biCompression, biSizeImage;
  LONG biXPelsPerMeter, biYPelsPerMeter;
  DWORD biClrUsed, biClrImportant;
} BITMAPINFOHEADER;

typedef struct {
  DWORD bV5Size;
  LONG bV5Width, bV5Height;
  WORD bV5Planes, bV5BitCount;
  DWORD bV5Compression, bV5SizeImage;
  LONG bV5XPelsPerMeter, bV5YPelsPerMeter;
  DWORD bV5ClrUsed, bV5ClrImportant;
  DWORD bV5RedMask, bV5GreenMask, bV5BlueMask, bV5AlphaMask, bV5CSType;
  LONG bV5Endpoints[9];
  DWORD bV5GammaRed, bV5GammaGreen, bV5GammaBlue;
  DWORD bV5Intent, bV5ProfileData, bV5ProfileSize, bV5Reserved;
} BITMAPV5HEADER;

typedef struct tagRGBTRIPLE {
  BYTE rgbtBlue, rgbtGreen, rgbtRed;
} RGBTRIPLE;

typedef struct tagRGBQUAD {
  BYTE rgbBlue, rgbGreen, rgbRed, rgbReserved;
} RGBQUAD;

typedef struct tagBITMAPINFO {
  BITMAPINFOHEADER bmiHeader;
  RGBQUAD bmiColors[1];
} BITMAPINFO;

static_assert(sizeof(BITMAPFILEHEADER) == 14 && sizeof(BITMAPCOREHEADER) == 12 &&
                  sizeof(BITMAPINFOHEADER) == 40 && sizeof(BITMAPV5HEADER) == 124 &&
                  sizeof(RGBTRIPLE) == 3 && sizeof(RGBQUAD) == 4,
              "the layouts of the Windows bitmap structures");

/* A device-independent bitmap. Its rows start at the top when height is
   negative, and each is padded to a multiple of four bytes. */
typedef struct WindowsBitmap {
  LONG width, height;
  WORD bit_count;
  size_t stride;
  DWORD colors;
  RGBQUAD palette[256];
  unsigned char *bits;
} *HBITMAP;

HBITMAP CreateDIBSection(HDC hdc, const BITMAPINFO *info, UINT usage, void **bits, HANDLE section,
                         DWORD offset);
int SetDIBits(HDC hdc, HBITMAP bitmap, UINT start, UINT lines, const void *bits,
              const BITMAPINFO *info, UINT usage);
BOOL DeleteObject(HGDIOBJ object);
BOOL GdiFlush(void);

int MultiByteToWideChar(UINT code_page, DWORD flags, const char *text, int length, wchar_t *wide,
                        int wide_length);
DWORD GetFullPathNameW(LPCWSTR name, DWORD size, LPWSTR path, LPWSTR *file_part);
DWORD SearchPathW(LPCWSTR directories, LPCWSTR name, LPCWSTR extension, DWORD size, LPWSTR path,
                  LPWSTR *file_part);
DWORD GetLastError(void);
FILE *_wfopen(const wchar_t *path, const wchar_t *mode);
FILE *_wfsopen(const wchar_t *path, const wchar_t *mode, int share);

inline int _wcsnicmp(const wchar_t *a, const wchar_t *b, size_t n) { return wcsncasecmp(a, b, n); }
inline int _fseeki64(FILE *file, long long offset, int origin) { return fseeko(file, offset, origin); }
inline long long _ftelli64(FILE *file) { return ftello(file); }

#endif
