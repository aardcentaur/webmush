// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/windows_standins.cpp -- the definitions for compat/windows/windows.h.
 */
#include <errno.h>
#include <stdlib.h>
#include <string.h>

#include <new>

#include "windows/windows.h"

namespace {

// In 64 bits, because the bits of a very wide row do not fit in 32.
unsigned long long RowBytes(LONG width, WORD bit_count) {
  return (static_cast<unsigned long long>(width) * bit_count + 31) / 32 * 4;
}

DWORD Rows(LONG height) { return static_cast<DWORD>(height < 0 ? -height : height); }

// The most pixel bytes a bitmap may have. The module's memory never shrinks,
// so a larger bitmap is refused.
const unsigned long long MaxBitmapBytes = 128ull * 1024 * 1024;

// One channel of a pixel, scaled to eight bits. A channel of fewer than eight
// bits has its high bits repeated below them. A wider one keeps its high bits.
struct Channel {
  int shift = 0, length = 0;

  explicit Channel(DWORD mask) {
    for (; !(mask & 1); mask >>= 1) ++shift;
    for (; mask & 1; mask >>= 1) ++length;
  }

  unsigned Scale(DWORD pixel) const {
    const int down = shift + length - 8;
    DWORD value = down < 0 ? pixel << -down : pixel >> down;
    value &= length < 8 ? (0xFFu << (8 - length)) & 0xFF : 0xFF;
    return static_cast<unsigned>(value | (value >> length));
  }
};

bool Contiguous(DWORD mask) {
  if (!mask) return false;
  const DWORD shifted = mask / (mask & (0u - mask));
  return !(shifted & (shifted + 1));
}

}  // namespace

HBITMAP CreateDIBSection(HDC, const BITMAPINFO *info, UINT usage, void **bits, HANDLE section,
                         DWORD) {
  *bits = NULL;
  const BITMAPINFOHEADER &h = info->bmiHeader;
  const WORD depth = h.biBitCount;
  if (usage != DIB_RGB_COLORS || section || h.biPlanes != 1 || h.biCompression != BI_RGB ||
      h.biWidth <= 0 || h.biHeight == 0 || h.biHeight < -MAXLONG ||
      (depth != 1 && depth != 4 && depth != 8 && depth != 16 && depth != 24 && depth != 32))
    return NULL;
  const DWORD palette_size = depth <= 8 ? 1u << depth : 0;
  const DWORD colors = palette_size ? (h.biClrUsed ? h.biClrUsed : palette_size) : 0;
  if (colors > palette_size) return NULL;
  const unsigned long long row_bytes = RowBytes(h.biWidth, depth);
  const unsigned long long bytes = row_bytes * Rows(h.biHeight);
  if (row_bytes > MaxBitmapBytes || bytes > MaxBitmapBytes) return NULL;
  const size_t stride = static_cast<size_t>(row_bytes);

  HBITMAP bitmap = new (std::nothrow) WindowsBitmap();
  if (!bitmap) return NULL;
  bitmap->bits = static_cast<unsigned char *>(calloc(bytes ? static_cast<size_t>(bytes) : 1, 1));
  if (!bitmap->bits) {
    delete bitmap;
    return NULL;
  }
  bitmap->width = h.biWidth;
  bitmap->height = h.biHeight;
  bitmap->bit_count = depth;
  bitmap->stride = stride;
  bitmap->colors = colors;
  memcpy(bitmap->palette, info->bmiColors, colors * sizeof(RGBQUAD));
  *bits = bitmap->bits;
  return bitmap;
}

// Converts 16- or 32-bit rows described by bit masks into a bitmap of the same
// depth. Masks that already match the bitmap's format copy each pixel. Other
// 32-bit pixels get a zero fourth byte, and other 16-bit pixels become 5-5-5
// with a zero top bit. Scan lines are counted from the bottom of the image.
int SetDIBits(HDC, HBITMAP bitmap, UINT start, UINT lines, const void *bits,
              const BITMAPINFO *info, UINT usage) {
  const BITMAPINFOHEADER &h = info->bmiHeader;
  const WORD depth = h.biBitCount;
  const DWORD height = Rows(bitmap->height);
  if (usage != DIB_RGB_COLORS || h.biCompression != BI_BITFIELDS || depth != bitmap->bit_count ||
      (depth != 16 && depth != 32) || h.biWidth != bitmap->width || h.biHeight == 0 ||
      Rows(h.biHeight) != height || start > height || lines > height - start)
    return 0;
  DWORD masks[3];
  memcpy(masks, reinterpret_cast<const unsigned char *>(info) + h.biSize, sizeof masks);
  for (DWORD mask : masks)
    if (!Contiguous(mask)) return 0;

  const Channel red(masks[0]), green(masks[1]), blue(masks[2]);
  const bool wide = depth == 32;
  const bool unchanged = wide ? masks[0] == 0xFF0000 && masks[1] == 0xFF00 && masks[2] == 0xFF
                              : masks[0] == 0x7C00 && masks[1] == 0x3E0 && masks[2] == 0x1F;
  const size_t pixel_bytes = depth / 8;
  const size_t source_stride = static_cast<size_t>(RowBytes(h.biWidth, depth));
  for (UINT k = 0; k < lines; ++k) {
    const DWORD scan = h.biHeight > 0 ? start + k : start + lines - 1 - k;
    const DWORD row = bitmap->height < 0 ? height - 1 - scan : scan;
    const unsigned char *source = static_cast<const unsigned char *>(bits) + k * source_stride;
    unsigned char *dest = bitmap->bits + row * bitmap->stride;
    if (unchanged) {
      memcpy(dest, source, static_cast<size_t>(h.biWidth) * pixel_bytes);
      continue;
    }
    for (LONG x = 0; x < h.biWidth; ++x, source += pixel_bytes, dest += pixel_bytes) {
      DWORD pixel = source[0] | (static_cast<DWORD>(source[1]) << 8);
      if (wide) {
        pixel |= (static_cast<DWORD>(source[2]) << 16) | (static_cast<DWORD>(source[3]) << 24);
        dest[0] = static_cast<unsigned char>(blue.Scale(pixel));
        dest[1] = static_cast<unsigned char>(green.Scale(pixel));
        dest[2] = static_cast<unsigned char>(red.Scale(pixel));
        dest[3] = 0;
      } else {
        const unsigned packed = ((red.Scale(pixel) >> 3) << 10) | ((green.Scale(pixel) >> 3) << 5) |
                                (blue.Scale(pixel) >> 3);
        dest[0] = static_cast<unsigned char>(packed);
        dest[1] = static_cast<unsigned char>(packed >> 8);
      }
    }
  }
  return static_cast<int>(lines);
}

BOOL DeleteObject(HGDIOBJ object) {
  HBITMAP bitmap = static_cast<HBITMAP>(object);
  if (!bitmap) return 0;
  free(bitmap->bits);
  delete bitmap;
  return 1;
}

BOOL GdiFlush(void) { return 1; }

int MultiByteToWideChar(UINT, DWORD, const char *, int, wchar_t *, int) { return 0; }

DWORD GetFullPathNameW(LPCWSTR, DWORD, LPWSTR, LPWSTR *) { return 0; }

DWORD SearchPathW(LPCWSTR, LPCWSTR, LPCWSTR, DWORD, LPWSTR, LPWSTR *) { return 0; }

DWORD GetLastError(void) { return ERROR_FILE_NOT_FOUND; }

FILE *_wfopen(const wchar_t *, const wchar_t *) {
  errno = ENOENT;
  return NULL;
}

FILE *_wfsopen(const wchar_t *, const wchar_t *, int) {
  errno = ENOENT;
  return NULL;
}
