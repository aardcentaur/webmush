// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * image_decode.cpp -- BMP, PNG and TGA decoding for the host, through the
 * export vm_image_decode (vm.c). The image format is determined by its first
 * few bytes, whereas Nick Gammon's MUSHclient goes by the file extension and
 * reads only PNG from memory.
 *
 * The decoding is LoadImageMemory (image_loaders.cpp, from Fiendish's
 * MUSHclient), compiled unchanged against compat/windows/windows.h.
 * This file is only its C entry point.
 */
#include <stdint.h>

#include "image_loaders.h"
#include "scripting/errors.h"

extern "C" {

/*
 * Decodes `len` bytes at `data`. A nonzero `swap` moves the fourth byte of
 * each 32-bit pixel to the front. Returns 0 and sets the outputs, or a
 * MUSHclient error code. The palette has `colors` entries of blue, green,
 * red and a fourth byte. The pixels are `height` rows of `stride` bytes, top
 * row first. Both stay valid until webmush_image_free(*handle).
 */
int webmush_image_decode(const unsigned char *data, size_t len, int swap, void **handle,
                         uint32_t *width, uint32_t *height, uint32_t *depth, uint32_t *stride,
                         uint32_t *colors, const unsigned char **palette,
                         const unsigned char **pixels) {
  HBITMAP bitmap = NULL;
  long result;
  try {
    result = LoadImageMemory(data, len, bitmap, swap != 0);
  } catch (...) {
    return eUnableToLoadImage;
  }
  if (result != eOK) return static_cast<int>(result);
  *handle = bitmap;
  *width = static_cast<uint32_t>(bitmap->width);
  *height = static_cast<uint32_t>(bitmap->height < 0 ? -bitmap->height : bitmap->height);
  *depth = bitmap->bit_count;
  *stride = static_cast<uint32_t>(bitmap->stride);
  *colors = bitmap->colors;
  *palette = reinterpret_cast<const unsigned char *>(bitmap->palette);
  *pixels = bitmap->bits;
  return eOK;
}

void webmush_image_free(void *handle) { DeleteObject(static_cast<HBITMAP>(handle)); }

}  // extern "C"
