// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * alpha_blend.cpp -- alpha blending for the host, through the export
 * vm_alpha_blend_scaled: the miniwindow engine draws an image by its alpha
 * (WindowDrawImageAlpha), at its own size or with a source rectangle scaled
 * to another, synchronously inside the worker.
 *
 * The blending itself is MiniWindowAlphaImage::BlendScaled
 * (miniwindow_alpha_blend.cpp, by Avi Kelman, from Fiendish's MUSHclient),
 * compiled unchanged. This file is only its C entry point.
 */
#include <emscripten/emscripten.h>

#include "miniwindow_alpha_blend.h"

extern "C" {

/*
 * Blends part of an image onto pixels, scaling the image's source rectangle
 * (source_left, source_top, source_width, source_height) to
 * destination_width by destination_height.
 *
 * image:       image_width * image_height pixels of four bytes, rows top
 *              first with no padding: three colour bytes, then alpha (which
 *              is not read when opaque is non-zero). The colour bytes are
 *              treated alike, so their order only has to be the same as the
 *              destination's.
 * destination: width * height pixels of four bytes in the same layout, rows
 *              top first with no padding: the part of the scaled picture
 *              that starts offset_x, offset_y from its top left corner. Its
 *              colour bytes are changed in place; each fourth byte is left
 *              alone.
 * opacity:     0 to 1, applied to every pixel on top of the image's alpha.
 *
 * Returns 0, or 1 if memory ran out (the destination may then be partly
 * drawn).
 */
EMSCRIPTEN_KEEPALIVE
int vm_alpha_blend_scaled (const unsigned char * image, int image_width, int image_height, int opaque,
                           unsigned char * destination,
                           int source_left, int source_top, int source_width, int source_height,
                           int destination_width, int destination_height,
                           int offset_x, int offset_y, int width, int height, double opacity)
  {
  try
    {
    const MiniWindowAlphaImage source (image, image_width, image_height, image_width * 4, opaque != 0);
    source.BlendScaled (destination, width * 4, source_left, source_top, source_width, source_height,
                        destination_width, destination_height, offset_x, offset_y, width, height, opacity);
    return 0;
    }
  catch (...)
    {
    return 1;
    }
  }

} // extern "C"
