// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

/*
 * adjust_colour.cpp -- MUSHclient's AdjustColour for the host, through the
 * export vm_adjust_colour. The conversion to hue, luminance and saturation
 * and back is CColor (Color.cpp, from Fiendish's MUSHclient), compiled
 * unchanged. The methods are those of AdjustColour (Utilities.cpp).
 */
#include <emscripten/emscripten.h>

#include "StdAfx.h"

#include "Color.h"

// `value` plus `step` in single precision, kept between 0 and 1.
static float Step (float value, float step)
  {
  value += step;
  return value > 1.0f ? 1.0f : value < 0.0f ? 0.0f : value;
  }

/*
 * The low 24 bits of `color` (a COLORREF) changed by `method`: 1 inverts
 * it, 2 makes it lighter, 3 darker, 4 less colorful and 5 more colorful.
 * Any other method leaves it as it is.
 */
extern "C" EMSCRIPTEN_KEEPALIVE
COLORREF vm_adjust_colour (long color, int method)
  {
  CColor clr (color & 0xFFFFFF);
  switch (method)
    {
    case 1: return clr ^ 0xFFFFFF;
    case 2: clr.SetLuminance (Step (clr.GetLuminance (), 0.02f)); break;
    case 3: clr.SetLuminance (Step (clr.GetLuminance (), -0.02f)); break;
    case 4: clr.SetSaturation (Step (clr.GetSaturation (), -0.05f)); break;
    case 5: clr.SetSaturation (Step (clr.GetSaturation (), 0.05f)); break;
    }
  return clr;
  }
