// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

/*
 * blend.cpp -- MUSHclient's blend modes for the host, through the export
 * vm_blend. The arithmetic of each mode is in blending.h and Color.cpp, from
 * Fiendish's MUSHclient, compiled unchanged. The loops here follow
 * CMiniWindow::BlendImage (miniwindow.cpp).
 */
#include <emscripten/emscripten.h>

#include "StdAfx.h"

#include "Color.h"
#include "blending.h"

namespace {

// Calls draw (target, rA, gA, bA, rB, gB, bB) for each pixel. A row may end
// in padding, so each row starts afresh.
template <class Draw>
void EachPixel (const uint8 * a, uint8 * b, int height, int per_line, Draw draw)
  {
  for (int row = 0; row < height; row++, a += per_line, b += per_line)
    for (int i = 0; i < per_line - 2; i += 3)
      draw (b + i, a [i + 2], a [i + 1], a [i], b [i + 2], b [i + 1], b [i]);
  }

} // namespace

#define BLEND_CHANNEL(mode, name, Op) \
  case mode: \
    for (int i = 0; i < height * per_line; i++) \
      b [i] = opacity < 1.0 ? Blend_Opacity (a [i], b [i], Op, opacity) : Op (a [i], b [i]); \
    break;

#define BLEND_COLOR(mode, name, red, green, blue) \
  case mode: \
    EachPixel (a, b, height, per_line, [=] (uint8 * out, int rA, int gA, int bA, int rB, int gB, int bB) { \
      out [0] = opacity < 1.0 ? Simple_Opacity (bB, blue, opacity) : (blue); \
      out [1] = opacity < 1.0 ? Simple_Opacity (gB, green, opacity) : (green); \
      out [2] = opacity < 1.0 ? Simple_Opacity (rB, red, opacity) : (red); \
    }); \
    break;

extern "C" {

/*
 * Blends the pixels of `a` onto those of `b`, in place. Both hold `height`
 * rows of `per_line` bytes, each pixel blue, green and red, each row padded
 * to four bytes. The opacity is 0 to 1. Returns 0, or 1 for a mode it does
 * not have. Dissolve is one of those, because the host has the random
 * numbers.
 */
EMSCRIPTEN_KEEPALIVE
int vm_blend (const uint8 * a, uint8 * b, int height, int per_line, int mode, double opacity)
  {
  static uint8 cos_table [256];
  if (!cos_table [255])
    for (int i = 0; i < 256; i++)
      cos_table [i] = (uint8) (64.0 - cos ((double) i * (3.1415926535898 / 255.0)) * 64.0 + 0.5);

  switch (mode)
    {
    MUSHCLIENT_BLEND_MODES (BLEND_CHANNEL, BLEND_CHANNEL, BLEND_COLOR, SKIP_BLEND_MODE)

    case BlendHueMode:
    case BlendSaturationMode:
    case BlendColourMode:
    case BlendLuminanceMode:
      EachPixel (a, b, height, per_line, [=] (uint8 * out, int rA, int gA, int bA, int rB, int gB, int bB) {
        CColor cA (RGB (rA, gA, bA)), cB (RGB (rB, gB, bB));
        if (mode == BlendHueMode || mode == BlendColourMode) cB.SetHue (cA.GetHue ());
        if (mode == BlendSaturationMode || mode == BlendColourMode) cB.SetSaturation (cA.GetSaturation ());
        if (mode == BlendLuminanceMode) cB.SetLuminance (cA.GetLuminance ());
        out [0] = Simple_Opacity (bB, cB.GetBlue (), opacity);
        out [1] = Simple_Opacity (gB, cB.GetGreen (), opacity);
        out [2] = Simple_Opacity (rB, cB.GetRed (), opacity);
      });
      break;

    case BlendHslMode:  // hue in red, saturation in green and luminance in blue
      EachPixel (a, b, height, per_line, [=] (uint8 * out, int rA, int gA, int bA, int rB, int gB, int bB) {
        const CColor cA (RGB (rA, gA, bA));
        out [0] = Simple_Opacity (bB, cA.GetLuminance () * 255, opacity);
        out [1] = Simple_Opacity (gB, cA.GetSaturation () * 255, opacity);
        out [2] = Simple_Opacity (rB, (cA.GetHue () / 360.0) * 255, opacity);
      });
      break;

    default:
      return 1;
    }
  return 0;
  }

} // extern "C"
