// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Where each miniwindow goes on the output area, and the output text's
// rectangle, worked out as MUSHclient's output view does it each time it
// paints (mushview.cpp, MUSHclient 5.07):
//
// - CMUSHView::OnDraw paints the windows flagged "draw underneath" first,
//   then the text, then the others; before each group it calls
//   Calculate_MiniWindow_Rectangles for that group, then Blit_Bitmap for
//   each shown window of it that is not "temporarily hidden".
// - Calculate_MiniWindow_Rectangles places the corner windows (4, 6, 8, 10)
//   and centred ones (12), then shares what is left of each wall among the
//   windows centred on it (5, 7, 9, 11), in drawing order, hiding for now the
//   last ones that do not fit. Windows flagged "absolute location" go where
//   they asked. Positions 0..3 (the "stretch" modes) are placed at 0, 0.
// - Blit_Bitmap is then called with "use the rectangle" for every position
//   except 13, so in 5.07 nothing is stretched: positions 0..3 are drawn at
//   their own size at the top left. Only 13 (tile) is drawn differently,
//   repeated from 0, 0 over the whole output area. Blit_Bitmap leaves the
//   window's rectangle as (left, top, left + width, top + height); a window
//   of no width or height is not drawn and keeps the rectangle Calculate gave
//   it (for the corner modes that is left, top, width, height, as written).
// - The rectangles are what hit testing and WindowInfo 10..13 read, and
//   "temporarily hidden" is WindowInfo 6. Calculate clears that flag on
//   every window before each group, so after a paint it is false for the
//   windows drawn underneath whatever happened while they were drawn.

import type { Placement } from "../../protocol/surface.ts";

/** A rectangle as CRect holds it: right and bottom exclusive. */
export interface WindowRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** The output area's size in pixels (the view's client rectangle). */
export interface OutputSize {
  readonly width: number;
  readonly height: number;
}

/** What placement needs of a window. */
export interface LayoutInput {
  readonly name: string;
  /** WindowCreate's Left and Top (used with the absolute-location flag). */
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly position: number;
  readonly flags: number;
  readonly show: boolean;
  /** Where it was left by the last paint (kept when not placed now). */
  readonly rect: WindowRect;
}

/** Where a window went. */
export interface WindowLayout {
  /** m_rect after the paint. */
  readonly rect: WindowRect;
  /** m_bTemporarilyHide after the paint (WindowInfo 6). */
  readonly tempHide: boolean;
  /** Seen on the output area: shown, and not hidden for lack of room while
   * its group was drawn. */
  readonly visible: boolean;
  /** Where the page puts the picture. */
  readonly placement: Placement;
}

const UNDERNEATH = 0x01;
const ABSOLUTE = 0x02;

/** A double converted to a 32-bit long as MSVC does: truncation; a value
 * that does not fit (or is not a number) becomes 0x80000000. */
function toLong(d: number): number {
  if (!Number.isFinite(d)) return -2147483648;
  const t = Math.trunc(d);
  return t > 2147483647 || t < -2147483648 ? -2147483648 : t;
}

/** C's division of longs: truncated towards zero. */
const div = (a: number, b: number): number => Math.trunc(a / b);

/** CRect (l, t, r, b), as the source writes it (for the corner modes the
 * last two are a width and a height, which Blit_Bitmap then relies on). */
const rect = (left: number, top: number, right: number, bottom: number): WindowRect => ({
  left,
  top,
  right,
  bottom,
});

/**
 * Calculate_MiniWindow_Rectangles (mushview.cpp line 7310) for one group:
 * the rectangle given to each window it places, and the windows hidden
 * because their wall had no room.
 */
function calculate(
  windows: readonly LayoutInput[],
  size: OutputSize,
  underneath: boolean,
): { placed: Map<string, WindowRect>; hidden: Set<string> } {
  const cr = size.width,
    cb = size.height;
  const placed = new Map<string, WindowRect>();
  const hidden = new Set<string>();
  let topLeftX = 0,
    topLeftY = 0;
  let topRightX = cr,
    topRightY = 0;
  let bottomLeftX = 0,
    bottomLeftY = cb;
  let bottomRightX = cr,
    bottomRightY = cb;
  let topWidths = 0,
    rightWidths = 0,
    bottomWidths = 0,
    leftWidths = 0;
  const topOnes: LayoutInput[] = [],
    rightOnes: LayoutInput[] = [];
  const bottomOnes: LayoutInput[] = [],
    leftOnes: LayoutInput[] = [];

  for (const w of windows) {
    if (!w.show) continue;
    if (((w.flags & UNDERNEATH) !== 0) !== underneath) continue;
    const iw = w.width,
      ih = w.height;
    if (w.flags & ABSOLUTE) {
      placed.set(w.name, rect(w.left, w.top, w.left + iw, w.top + ih));
      continue;
    }
    switch (w.position) {
      case 0: // stretch to output window
        placed.set(w.name, rect(0, 0, cr, cb));
        break;
      case 1: {
        // stretch with aspect ratio
        const ratio = iw / ih;
        placed.set(w.name, rect(0, 0, toLong(cb * ratio), cb));
        break;
      }
      case 2: // stretch to frame: the frame's size is not known here, and
        // Blit_Bitmap overwrites everything but the top left (0, 0)
        placed.set(w.name, rect(0, 0, cr, cb));
        break;
      case 3: {
        const ratio = iw / ih;
        placed.set(w.name, rect(0, 0, toLong(cb * ratio), cb));
        break;
      }
      case 4: {
        // top left
        const r = rect(0, 0, iw, ih);
        placed.set(w.name, r);
        topLeftX = Math.max(topLeftX, r.right);
        topLeftY = Math.max(topLeftY, r.bottom);
        break;
      }
      case 5: // centre left-right at top
        topWidths += iw;
        topOnes.push(w);
        break;
      case 6: {
        // top right
        const r = rect(cr - iw, 0, iw, ih);
        placed.set(w.name, r);
        topRightX = Math.min(topRightX, r.left);
        topRightY = Math.max(topRightY, r.bottom);
        break;
      }
      case 7: // on right, centre top-bottom
        rightWidths += ih;
        rightOnes.push(w);
        break;
      case 8: {
        // on right at bottom
        const r = rect(cr - iw, cb - ih, iw, ih);
        placed.set(w.name, r);
        bottomRightX = Math.min(bottomRightX, r.left);
        bottomRightY = Math.min(bottomRightY, r.top);
        break;
      }
      case 9: // centre left-right at bottom
        bottomWidths += iw;
        bottomOnes.push(w);
        break;
      case 10: {
        // on left, at bottom
        const r = rect(0, cb - ih, iw, ih);
        placed.set(w.name, r);
        bottomLeftX = Math.max(bottomLeftX, r.right);
        bottomLeftY = Math.min(bottomLeftY, r.top);
        break;
      }
      case 11: // on left, centre top-bottom
        leftWidths += ih;
        leftOnes.push(w);
        break;
      case 12: // centre all
        placed.set(w.name, rect(div(cr - iw, 2), div(cb - ih, 2), iw, ih));
        break;
      default: // 13 (tile) and anything else: not placed here
        break;
    }
  }

  const topRoom = topRightX - topLeftX;
  const rightRoom = bottomRightY - topRightY;
  const bottomRoom = bottomRightX - bottomLeftX;
  const leftRoom = bottomLeftY - topLeftY;

  // the last ones that do not fit are hidden for now
  const shed = (ones: LayoutInput[], widths: number, room: number, along: "w" | "h"): number => {
    while (ones.length && widths > room) {
      const w = ones.pop()!;
      widths -= along === "w" ? w.width : w.height;
      hidden.add(w.name);
    }
    return widths;
  };
  topWidths = shed(topOnes, topWidths, topRoom, "w");
  rightWidths = shed(rightOnes, rightWidths, rightRoom, "h");
  bottomWidths = shed(bottomOnes, bottomWidths, bottomRoom, "w");
  leftWidths = shed(leftOnes, leftWidths, leftRoom, "h");

  // the gaps: one more than the windows on the wall
  let gap = div(topRoom - topWidths, topOnes.length + 1);
  let start = topLeftX + gap;
  for (const w of topOnes) {
    placed.set(w.name, rect(start, 0, w.width, w.height));
    start += w.width + gap;
  }
  gap = div(rightRoom - rightWidths, rightOnes.length + 1);
  start = topRightY + gap;
  for (const w of rightOnes) {
    placed.set(w.name, rect(cr - w.width, start, w.width, w.height));
    start += w.height + gap;
  }
  gap = div(bottomRoom - bottomWidths, bottomOnes.length + 1);
  start = bottomLeftX + gap;
  for (const w of bottomOnes) {
    placed.set(w.name, rect(start, cb - w.height, w.width, w.height));
    start += w.width + gap;
  }
  gap = div(leftRoom - leftWidths, leftOnes.length + 1);
  start = topLeftY + gap;
  for (const w of leftOnes) {
    placed.set(w.name, rect(0, start, w.width, w.height));
    start += w.height + gap;
  }
  return { placed, hidden };
}

/**
 * Lays out every window (given back to front, in drawing order) on an output
 * area of `size`, as one paint of the output view does.
 */
export function layoutWindows(
  windows: readonly LayoutInput[],
  size: OutputSize,
): Map<string, WindowLayout> {
  const rects = new Map<string, WindowRect>(windows.map((w) => [w.name, w.rect]));
  const drawnHidden = new Map<string, boolean>();
  let lastHidden = new Set<string>();
  for (const underneath of [true, false]) {
    const { placed, hidden } = calculate(windows, size, underneath);
    lastHidden = hidden;
    for (const w of windows) {
      if (((w.flags & UNDERNEATH) !== 0) !== underneath) continue;
      const raw = placed.get(w.name);
      if (raw) rects.set(w.name, raw);
      drawnHidden.set(w.name, hidden.has(w.name));
      if (!w.show || hidden.has(w.name)) continue;
      // Blit_Bitmap (mushview.cpp line 684)
      if (w.width <= 0 || w.height <= 0) continue; // not drawn; the rectangle stays
      if (w.position === 13) {
        rects.set(w.name, rect(0, 0, size.width, size.height));
        continue;
      }
      const r = rects.get(w.name)!;
      rects.set(w.name, rect(r.left, r.top, r.left + w.width, r.top + w.height));
    }
  }
  const out = new Map<string, WindowLayout>();
  for (const w of windows) {
    const r = rects.get(w.name)!;
    const hiddenWhenDrawn = drawnHidden.get(w.name) ?? false;
    out.set(w.name, {
      rect: r,
      tempHide: lastHidden.has(w.name),
      visible: w.show && !hiddenWhenDrawn,
      placement:
        w.position === 13
          ? { left: 0, top: 0, width: size.width, height: size.height, fit: "tile" }
          : { left: r.left, top: r.top, width: w.width, height: w.height, fit: "none" },
    });
  }
  return out;
}

/** What TextRectangle set (CMUSHclientDoc::TextRectangle,
 * scripting/methods/methods_output.cpp line 657), as given. */
export interface TextRectangleSettings {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly borderOffset: number;
  readonly borderColour: number;
  readonly borderWidth: number;
  readonly outsideFillColour: number;
  readonly outsideFillStyle: number;
}

/** No text rectangle: the text fills the output area. */
export const NO_TEXT_RECTANGLE: TextRectangleSettings = {
  left: 0,
  top: 0,
  right: 0,
  bottom: 0,
  borderOffset: 0,
  borderColour: 0,
  borderWidth: 0,
  outsideFillColour: 0,
  outsideFillStyle: 0,
};

/**
 * CMUSHView::GetTextRectangle (mushview.cpp line 7575): all zero means the
 * whole output area; otherwise a right or bottom of zero or less counts
 * from that edge, and is then kept at least 20 pixels past the left or top.
 */
export function resolveTextRectangle(t: TextRectangleSettings, size: OutputSize): WindowRect {
  if (t.left === 0 && t.top === 0 && t.right === 0 && t.bottom === 0) {
    return rect(0, 0, size.width, size.height);
  }
  let right = t.right,
    bottom = t.bottom;
  if (right <= 0) right = Math.max(right + size.width, t.left + 20);
  if (bottom <= 0) bottom = Math.max(bottom + size.height, t.top + 20);
  return rect(t.left, t.top, right, bottom);
}
