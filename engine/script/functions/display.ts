// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// GetSystemMetrics, GetSysColor and GetDeviceCaps (methods_info.cpp): each
// passes its index straight to the Windows call of the same name (for
// GetDeviceCaps, on a memory device context compatible with the screen).
// A page has no Windows to ask, so each index is answered from what the
// engine knows or not at all:
//
// - the screen's size, from the page's facts when it reports them (CSS
//   pixels: Windows gives a program that is not DPI-aware, as MUSHclient
//   is, the screen in 96-dots-per-inch units, which is what a browser's CSS
//   pixels are; GetDeviceCaps' desktop sizes are the device pixels);
// - facts that are the same on every display MUSHclient runs on today: 32
//   bits per pixel, one plane, a raster display, 96 logical dots per inch
//   (a program that is not DPI-aware always sees 96), more colours than a
//   palette holds;
// - the standard colours of Windows' default scheme;
// - everything else as Windows answers an index it does not support: 0.

import type { WorldArg, WorldContext, WorldReturn } from "../../api/world.ts";
import type { PageFacts } from "../session.ts";
import { ctx, done, num, type Registry, toLong } from "./common.ts";

/** RGB as a Windows COLORREF (`0x00BBGGRR`). */
const rgb = (r: number, g: number, b: number): number => r | (g << 8) | (b << 16);

/**
 * The colours of Windows' default scheme by `COLOR_*` index (Windows 10 and
 * 11 with no high-contrast theme). Index 25 has no colour and gives 0.
 */
export const SYSTEM_COLOURS: readonly number[] = [
  rgb(200, 200, 200), // 0 scroll bar
  rgb(0, 0, 0), // 1 desktop
  rgb(153, 180, 209), // 2 active caption
  rgb(191, 205, 219), // 3 inactive caption
  rgb(240, 240, 240), // 4 menu
  rgb(255, 255, 255), // 5 window
  rgb(100, 100, 100), // 6 window frame
  rgb(0, 0, 0), // 7 menu text
  rgb(0, 0, 0), // 8 window text
  rgb(0, 0, 0), // 9 caption text
  rgb(180, 180, 180), // 10 active border
  rgb(244, 247, 252), // 11 inactive border
  rgb(171, 171, 171), // 12 application workspace
  rgb(0, 120, 215), // 13 highlight
  rgb(255, 255, 255), // 14 highlight text
  rgb(240, 240, 240), // 15 button face
  rgb(160, 160, 160), // 16 button shadow
  rgb(109, 109, 109), // 17 grey text
  rgb(0, 0, 0), // 18 button text
  rgb(0, 0, 0), // 19 inactive caption text
  rgb(255, 255, 255), // 20 button highlight
  rgb(105, 105, 105), // 21 3D dark shadow
  rgb(227, 227, 227), // 22 3D light
  rgb(0, 0, 0), // 23 tooltip text
  rgb(255, 255, 225), // 24 tooltip background
  0, // 25 not used
  rgb(0, 102, 204), // 26 hot-tracked item
  rgb(185, 209, 234), // 27 active caption gradient
  rgb(215, 228, 242), // 28 inactive caption gradient
  rgb(0, 120, 215), // 29 menu highlight
  rgb(240, 240, 240), // 30 menu bar
];

/** `SM_CXSCREEN` and `SM_CYSCREEN`. */
const SM_CXSCREEN = 0;
const SM_CYSCREEN = 1;

/** `GetDeviceCaps` indices answered. */
const TECHNOLOGY = 2;
const HORZRES = 8;
const VERTRES = 10;
const BITSPIXEL = 12;
const PLANES = 14;
const NUMCOLORS = 24;
const LOGPIXELSX = 88;
const LOGPIXELSY = 90;
const DESKTOPVERTRES = 117;
const DESKTOPHORZRES = 118;
/** `DT_RASDISPLAY`. */
const RASTER_DISPLAY = 1;

function screen(c: WorldContext): { width: number; height: number; ratio: number } | null {
  const page: PageFacts | null = ctx(c).s.page?.() ?? null;
  const sc = page?.screen;
  if (page === null || sc === undefined || sc === null) return null;
  return {
    width: Math.round(sc.width),
    height: Math.round(sc.height),
    ratio: page.devicePixelRatio,
  };
}

function systemMetrics(c: WorldContext, a: readonly WorldArg[]): WorldReturn {
  const index = toLong(num(a[0]));
  if (index === SM_CXSCREEN || index === SM_CYSCREEN) {
    const sc = screen(c);
    if (sc === null) return 0;
    return index === SM_CXSCREEN ? sc.width : sc.height;
  }
  return 0;
}

function deviceCaps(c: WorldContext, a: readonly WorldArg[]): WorldReturn {
  const index = toLong(num(a[0]));
  switch (index) {
    case TECHNOLOGY:
      return RASTER_DISPLAY;
    case BITSPIXEL:
      return 32;
    case PLANES:
      return 1;
    case NUMCOLORS: // more colours than a palette: -1
      return -1;
    case LOGPIXELSX:
    case LOGPIXELSY:
      return 96;
    case HORZRES:
    case VERTRES:
    case DESKTOPHORZRES:
    case DESKTOPVERTRES: {
      const sc = screen(c);
      if (sc === null) return 0;
      if (index === HORZRES) return sc.width;
      if (index === VERTRES) return sc.height;
      const scale = index === DESKTOPHORZRES ? sc.width : sc.height;
      return Math.round(scale * sc.ratio);
    }
  }
  return 0;
}

export const DISPLAY_FUNCTIONS: Registry = {
  "world.GetSystemMetrics": done(systemMetrics),
  "world.GetSysColor": done((_c, a) => SYSTEM_COLOURS[toLong(num(a[0]))] ?? 0),
  "world.GetDeviceCaps": done(deviceCaps),
};
