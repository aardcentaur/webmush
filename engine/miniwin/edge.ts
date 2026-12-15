// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// DrawEdge, for WindowRectOp action 5.
//
// Written for WebMUSH from two sources only:
//  1. Microsoft's public documentation of DrawEdge: the edge bits
//     BDR_RAISEDOUTER 0x1, BDR_SUNKENOUTER 0x2, BDR_RAISEDINNER 0x4,
//     BDR_SUNKENINNER 0x8 (EDGE_RAISED 5, EDGE_ETCHED 6, EDGE_BUMP 9,
//     EDGE_SUNKEN 10), and the flags BF_LEFT 0x1, BF_TOP 0x2, BF_RIGHT 0x4,
//     BF_BOTTOM 0x8, BF_DIAGONAL 0x10, BF_MIDDLE 0x800, BF_SOFT 0x1000,
//     BF_ADJUST 0x2000, BF_FLAT 0x4000, BF_MONO 0x8000; a border is two
//     one-pixel rings, outer then inner, each lit on its top and left and
//     shaded on its bottom and right according to raised or sunken.
//  2. The pixels Windows 10 drew in the recording
//     (the scenes recording 4_scenes.json in windows-oracle/results/, scenes
//     rect_edge_kinds, rect_edge_flags, rect_edge_partial,
//     rect_edge_diagonal, rect_edge_bad), which fix every colour and line
//     below. What each scene showed is noted beside the rule it fixed.

/** Windows 10's system colours as the recorded edges show them (COLORREF;
 * all are greys, so the byte order does not matter). */
export const SYSTEM_COLOURS = {
  /** COLOR_3DLIGHT: raised outer top-left (rect_edge_kinds, raised). */
  light: 0xe3e3e3,
  /** COLOR_3DHILIGHT: raised inner top-left. */
  hilight: 0xffffff,
  /** COLOR_3DSHADOW: raised inner bottom-right. */
  shadow: 0xa0a0a0,
  /** COLOR_3DDKSHADOW: raised outer bottom-right. */
  dkShadow: 0x696969,
  /** COLOR_3DFACE: BF_MIDDLE's fill (rect_edge_flags 1) and BF_FLAT's inner ring. */
  face: 0xf0f0f0,
  /** COLOR_WINDOWFRAME: BF_MONO's outer ring (rect_edge_flags 4). */
  windowFrame: 0x646464,
  /** COLOR_WINDOW: BF_MONO's inner ring (rect_edge_flags 4). */
  window: 0xffffff,
} as const;

export const BF_LEFT = 0x1;
export const BF_TOP = 0x2;
export const BF_RIGHT = 0x4;
export const BF_BOTTOM = 0x8;
export const BF_DIAGONAL = 0x10;
export const BF_MIDDLE = 0x800;
export const BF_SOFT = 0x1000;
export const BF_FLAT = 0x4000;
export const BF_MONO = 0x8000;

const BDR_RAISEDOUTER = 0x1;
const BDR_SUNKENOUTER = 0x2;
const BDR_RAISEDINNER = 0x4;
const BDR_SUNKENINNER = 0x8;

/** Where a ring's colours go: its top-left lines and its bottom-right lines. */
interface Ring {
  readonly topLeft: number;
  readonly bottomRight: number;
}

/** What DrawEdge needs of a pixel surface. */
export interface EdgeTarget {
  /** Fills [l, r) x [t, b), clipped. */
  fill(l: number, t: number, r: number, b: number, colour: number): void;
  set(x: number, y: number, colour: number): void;
}

/**
 * The two rings' colours, outer first. A ring whose bits are both clear is
 * null (not drawn, takes no room).
 *
 * From rect_edge_kinds (all four documented edges, BF_RECT):
 *  - raised outer: top-left 3DLIGHT, bottom-right 3DDKSHADOW
 *  - sunken outer: top-left 3DSHADOW, bottom-right 3DHILIGHT
 *  - raised inner: top-left 3DHILIGHT, bottom-right 3DSHADOW
 *  - sunken inner: top-left 3DDKSHADOW, bottom-right 3DLIGHT
 * From rect_edge_flags (EDGE_RAISED only):
 *  - BF_SOFT: the two top-left colours trade places (outer 3DHILIGHT, inner
 *    3DLIGHT); bottom-right unchanged. Applied to the other edges by the same
 *    trade; only EDGE_RAISED with BF_SOFT is recorded.
 *  - BF_FLAT: outer ring 3DSHADOW all round, inner ring 3DFACE all round.
 *  - BF_MONO: outer ring WINDOWFRAME all round, inner ring WINDOW all round.
 *    BF_FLAT and BF_MONO together were not recorded; BF_MONO is taken first.
 */
function rings(edge: number, flags: number): [Ring | null, Ring | null] {
  const c = SYSTEM_COLOURS;
  const hasOuter = (edge & (BDR_RAISEDOUTER | BDR_SUNKENOUTER)) !== 0;
  const hasInner = (edge & (BDR_RAISEDINNER | BDR_SUNKENINNER)) !== 0;
  const flat = (o: number, i: number): [Ring | null, Ring | null] => [
    hasOuter ? { topLeft: o, bottomRight: o } : null,
    hasInner ? { topLeft: i, bottomRight: i } : null,
  ];
  if (flags & BF_MONO) return flat(c.windowFrame, c.window);
  if (flags & BF_FLAT) return flat(c.shadow, c.face);
  let outer: Ring | null = null,
    inner: Ring | null = null;
  if (edge & BDR_RAISEDOUTER) outer = { topLeft: c.light, bottomRight: c.dkShadow };
  else if (edge & BDR_SUNKENOUTER) outer = { topLeft: c.shadow, bottomRight: c.hilight };
  if (edge & BDR_RAISEDINNER) inner = { topLeft: c.hilight, bottomRight: c.shadow };
  else if (edge & BDR_SUNKENINNER) inner = { topLeft: c.dkShadow, bottomRight: c.light };
  if (flags & BF_SOFT && outer && inner) {
    [outer, inner] = [
      { topLeft: inner.topLeft, bottomRight: outer.bottomRight },
      { topLeft: outer.topLeft, bottomRight: inner.bottomRight },
    ];
  }
  return [outer, inner];
}

/**
 * Draws an edge on the rectangle [l, r) x [t, b) (right and bottom excluded,
 * as GDI rectangles). `edge` and `flags` must already be valid
 * (WindowRectOp checks them: edge 5, 6, 9 or 10, and flags & 0xFF <= 0x1F).
 */
export function drawEdge(
  s: EdgeTarget,
  l: number,
  t: number,
  r: number,
  b: number,
  edge: number,
  flags: number,
): void {
  if (flags & BF_DIAGONAL) {
    drawDiagonalEdge(s, l, t, r, b, edge, flags);
    return;
  }
  // Rectangular edges. For each ring the top-left lines are drawn first and
  // the bottom-right lines over them, each along the whole side: so the
  // bottom-right colour owns the top-right and bottom-left corners
  // (rect_edge_kinds), and a side that is not drawn leaves the other lines
  // running to the rectangle's corner (rect_edge_partial: BF_LEFT|BF_TOP,
  // BF_TOP|BF_RIGHT, BF_LEFT|BF_BOTTOM, BF_RIGHT|BF_BOTTOM, all sunken). After
  // a ring, the rectangle shrinks by one pixel on each side that was drawn,
  // and only those.
  for (const ring of rings(edge, flags)) {
    if (!ring) continue;
    if (flags & BF_LEFT) s.fill(l, t, l + 1, b, ring.topLeft);
    if (flags & BF_TOP) s.fill(l, t, r, t + 1, ring.topLeft);
    if (flags & BF_RIGHT) s.fill(r - 1, t, r, b, ring.bottomRight);
    if (flags & BF_BOTTOM) s.fill(l, b - 1, r, b, ring.bottomRight);
    if (flags & BF_LEFT) l++;
    if (flags & BF_TOP) t++;
    if (flags & BF_RIGHT) r--;
    if (flags & BF_BOTTOM) b--;
  }
  // BF_MIDDLE fills what is left with 3DFACE (rect_edge_flags 1,
  // rect_edge_bad 4). With BF_MONO the fill is taken to be WINDOW, the colour
  // of the mono inner ring: not recorded.
  if (flags & BF_MIDDLE) {
    s.fill(l, t, r, b, flags & BF_MONO ? SYSTEM_COLOURS.window : SYSTEM_COLOURS.face);
  }
}

/**
 * Diagonal edges (BF_DIAGONAL). Recorded on a 28 x 20 rectangle with
 * EDGE_RAISED and flags 0x13, 0x16, 0x19, 0x1C (rect_edge_diagonal) and
 * 0x1F (rect_edge_bad 3). What those five show:
 *  - the line is at 45 degrees across a square whose side is the shorter
 *    side of the rectangle, s = min(width, height); the square is at the
 *    rectangle's left (with a rectangle taller than wide its vertical place
 *    was not recorded; it is put at the top);
 *  - the line runs "/" (bottom-left to top-right) when BF_LEFT and BF_BOTTOM,
 *    or BF_TOP and BF_RIGHT, are both set, otherwise "\" (0x1F, every flag,
 *    ran "/");
 *  - the outer ring's colour is drawn on the square's diagonal, s pixels;
 *    the inner ring's colour beside it, the same pixels moved one to the
 *    right when BF_TOP is set and one to the left when it is not, leaving out
 *    the one that falls outside the square (s - 1 pixels);
 *  - the colours are the rings' bottom-right colours when BF_BOTTOM is set,
 *    otherwise their top-left colours.
 * The other combinations of BF_LEFT, BF_TOP, BF_RIGHT and BF_BOTTOM follow
 * the same rules untested. BF_MIDDLE with BF_DIAGONAL (a filled triangle, by
 * the documentation) was not recorded and is not drawn.
 */
function drawDiagonalEdge(
  s: EdgeTarget,
  l: number,
  t: number,
  r: number,
  b: number,
  edge: number,
  flags: number,
): void {
  const side = Math.min(r - l, b - t);
  if (side <= 0) return;
  const L = (flags & BF_LEFT) !== 0,
    T = (flags & BF_TOP) !== 0;
  const R = (flags & BF_RIGHT) !== 0,
    B = (flags & BF_BOTTOM) !== 0;
  const rising = (L && B) || (T && R);
  const shift = T ? 1 : -1;
  const [outer, inner] = rings(edge, flags);
  const colourOf = (ring: Ring | null): number | null =>
    ring ? (B ? ring.bottomRight : ring.topLeft) : null;
  const outerColour = colourOf(outer),
    innerColour = colourOf(inner);
  for (let k = 0; k < side; k++) {
    const x = l + k,
      y = rising ? t + side - 1 - k : t + k;
    if (outerColour !== null) s.set(x, y, outerColour);
    const xi = x + shift;
    if (innerColour !== null && xi >= l && xi < l + side) s.set(xi, y, innerColour);
  }
}
