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
//  2. The pixels Windows 10 draws, which fix every colour and line below.

/** Windows 10's system colours as its edges show them (COLORREF;
 * all are greys, so the byte order does not matter). */
export const SYSTEM_COLOURS = {
  /** COLOR_3DLIGHT: raised outer top-left. */
  light: 0xe3e3e3,
  /** COLOR_3DHILIGHT: raised inner top-left. */
  hilight: 0xffffff,
  /** COLOR_3DSHADOW: raised inner bottom-right. */
  shadow: 0xa0a0a0,
  /** COLOR_3DDKSHADOW: raised outer bottom-right. */
  dkShadow: 0x696969,
  /** COLOR_3DFACE: BF_MIDDLE's fill and BF_FLAT's inner ring. */
  face: 0xf0f0f0,
  /** COLOR_WINDOWFRAME: BF_MONO's outer ring. */
  windowFrame: 0x646464,
  /** COLOR_WINDOW: BF_MONO's inner ring. */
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
  readonly width: number;
  /** Fills [l, r) x [t, b), clipped. */
  fill(l: number, t: number, r: number, b: number, colour: number): void;
  set(x: number, y: number, colour: number): void;
}

/**
 * The two rings' colours, outer first. A ring whose bits are both clear is
 * null (not drawn, takes no room).
 *
 * Without the flags below:
 *  - raised outer: top-left 3DLIGHT, bottom-right 3DDKSHADOW
 *  - sunken outer: top-left 3DSHADOW, bottom-right 3DHILIGHT
 *  - raised inner: top-left 3DHILIGHT, bottom-right 3DSHADOW
 *  - sunken inner: top-left 3DDKSHADOW, bottom-right 3DLIGHT
 * With them:
 *  - BF_SOFT: the two top-left colours trade places (outer 3DHILIGHT, inner
 *    3DLIGHT); bottom-right unchanged. The other edges make the same trade.
 *  - BF_FLAT: outer ring 3DSHADOW all round, inner ring 3DFACE all round.
 *  - BF_MONO: outer ring WINDOWFRAME all round, inner ring WINDOW all round.
 *    BF_MONO is taken first when BF_FLAT is set too.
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
  // bottom-right colour owns the top-right and bottom-left corners,
  // and a side that is not drawn leaves the other lines running to the
  // rectangle's corner. After a ring, the rectangle shrinks by one pixel on
  // each side that was drawn, and only those.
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
  // BF_MIDDLE fills what is left with 3DFACE, or with BF_MONO with WINDOW,
  // the colour of the mono inner ring.
  if (flags & BF_MIDDLE) {
    s.fill(l, t, r, b, flags & BF_MONO ? SYSTEM_COLOURS.window : SYSTEM_COLOURS.face);
  }
}

/**
 * Diagonal edges (BF_DIAGONAL):
 *  - the line is at 45 degrees across a square whose side is the shorter
 *    side of the rectangle, s = min(width, height); the square is at the
 *    rectangle's left, and at its top when it is taller than wide;
 *  - the line runs "/" (bottom-left to top-right) when BF_LEFT and BF_BOTTOM,
 *    or BF_TOP and BF_RIGHT, are both set, otherwise "\" (0x1F, every flag,
 *    gives "/");
 *  - the outer ring's colour is drawn on the square's diagonal, s pixels;
 *    the inner ring's colour beside it, the same pixels moved one to the
 *    right when BF_TOP is set and one to the left when it is not, leaving out
 *    the one that falls outside the square (s - 1 pixels);
 *  - the colours are the rings' bottom-right colours when BF_BOTTOM is set,
 *    otherwise their top-left colours.
 * BF_MIDDLE with BF_DIAGONAL, which by the documentation fills a triangle,
 * draws no fill here.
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
  // The inner line is one pixel to either side, so the walk goes one past the
  // target's left and right.
  const last = Math.min(side, s.width - l + 1);
  for (let k = Math.max(0, -l - 1); k < last; k++) {
    const x = l + k,
      y = rising ? t + side - 1 - k : t + k;
    if (outerColour !== null) s.set(x, y, outerColour);
    const xi = x + shift;
    if (innerColour !== null && xi >= l && xi < l + side) s.set(xi, y, innerColour);
  }
}
