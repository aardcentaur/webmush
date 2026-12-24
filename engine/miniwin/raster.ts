// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The software rasteriser: pixels, and the shapes Windows GDI draws without
// antialiasing.
//
// Conventions, which are GDI's:
//  * pixel (x, y) is the integer point (x, y); rectangles exclude their right
//    and bottom edges;
//  * cosmetic (one-pixel) pens step along the major axis, leave out each
//    segment's last pixel, and round ties in the minor axis towards the start;
//    dash patterns run on across the segments of one figure;
//  * wide pens fill the pen's outline by pixel centres;
//  * hatch and pattern brushes are 8x8 cells aligned to the window's origin.
// No Canvas 2D drawing: every pixel is computed here.

/** A colour as Windows stores it: 0x00BBGGRR (red in the low byte). */
export type Colorref = number;

// The 20 colours of the default palette, for PALETTEINDEX colours.
const SYSTEM_PALETTE: readonly number[] = [
  0x000000, 0x000080, 0x008000, 0x008080, 0x800000, 0x800080, 0x808000, 0xc0c0c0, 0xc0dcc0,
  0xf0caa6, 0xf0fbff, 0xa4a0a0, 0x808080, 0x0000ff, 0x00ff00, 0x00ffff, 0xff0000, 0xff00ff,
  0xffff00, 0xffffff,
];

/**
 * A COLORREF as GDI interprets it on a 24-bit surface. With bit 24 set
 * (PALETTEINDEX) the low 16 bits pick an entry of the default palette, and
 * black beyond it. Otherwise the low three bytes are the color. Numbers with
 * the top bit set, such as -1 (CLR_INVALID), and 0x10ffiiii (DIBINDEX) come
 * out black.
 */
export function colorref(c: number): Colorref {
  if (!Number.isFinite(c)) return 0;
  const v = c >>> 0;
  if (v >= 0x80000000 || v >>> 16 === 0x10ff) return 0;
  if (v & 0x01000000) return SYSTEM_PALETTE[v & 0xffff] ?? 0;
  return v & 0xffffff;
}

/** A rectangle of COLORREF pixels, row by row, top row first. The high byte
 * of a word in `px` is the pixel's fourth byte, which a 32-bit bitmap has and
 * no color uses. `bitblt` sets it to a 32-bit image's alpha. Drawing in a
 * color sets it to 0. */
export class Surface {
  readonly width: number;
  readonly height: number;
  readonly px: Uint32Array;

  constructor(width: number, height: number, fill: Colorref = 0) {
    this.width = Math.max(width, 0);
    this.height = Math.max(height, 0);
    this.px = new Uint32Array(this.width * this.height);
    if (fill) this.px.fill(fill);
  }

  inside(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.width && y < this.height;
  }

  /** The pixel's color, or -1 outside the surface. */
  get(x: number, y: number): number {
    return this.inside(x, y) ? this.px[y * this.width + x]! & 0xffffff : -1;
  }

  set(x: number, y: number, c: Colorref): void {
    if (this.inside(x, y)) this.px[y * this.width + x] = c;
  }

  /** Fills [l, r) x [t, b), clipped. */
  fill(l: number, t: number, r: number, b: number, c: Colorref): void {
    const L = Math.max(l, 0),
      T = Math.max(t, 0);
    const R = Math.min(r, this.width),
      B = Math.min(b, this.height);
    if (R <= L) return;
    for (let y = T; y < B; y++) this.px.fill(c, y * this.width + L, y * this.width + R);
  }
}

/** A run of pixels [x0, x1) on row y. */
export type Span = readonly [y: number, x0: number, x1: number];
export type Point = readonly [x: number, y: number];

// --------------------------------------------------------------------------
// Brushes
// --------------------------------------------------------------------------

/** Hatch brush cells (one byte per row, most significant bit on the left).
 * On Windows 10 the horizontal line is on row 3 and the vertical on column 4. */
export const HATCH_ROWS: ReadonlyMap<number, readonly number[]> = new Map([
  [2, [0x00, 0x00, 0x00, 0xff, 0x00, 0x00, 0x00, 0x00]], // HS_HORIZONTAL
  [3, [0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08]], // HS_VERTICAL
  [4, [0x80, 0x40, 0x20, 0x10, 0x08, 0x04, 0x02, 0x01]], // HS_FDIAGONAL
  [5, [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80]], // HS_BDIAGONAL
  [6, [0x08, 0x08, 0x08, 0xff, 0x08, 0x08, 0x08, 0x08]], // HS_CROSS
  [7, [0x81, 0x42, 0x24, 0x18, 0x18, 0x24, 0x42, 0x81]], // HS_DIAGCROSS
]);

/** MUSHclient's own 8x8 pattern brushes, styles 8..12 (miniwindow.cpp
 * ValidateBrushStyle and the bitmaps it builds). */
export const PATTERN_ROWS: ReadonlyMap<number, readonly number[]> = new Map([
  [8, [0xaa, 0x55, 0xaa, 0x55, 0xaa, 0x55, 0xaa, 0x55]],
  [9, [0x33, 0x33, 0xcc, 0xcc, 0x33, 0x33, 0xcc, 0xcc]],
  [10, [0x0f, 0x0f, 0x0f, 0x0f, 0xf0, 0xf0, 0xf0, 0xf0]],
  [11, [0xcc, 0x33, 0x00, 0x00, 0xcc, 0x33, 0x00, 0x00]],
  [12, [0x11, 0x11, 0x22, 0x22, 0x11, 0x11, 0x22, 0x22]],
]);

/** A brush as sampled: the colour at (x, y), or -1 to leave the pixel alone. */
export type Sampler = (x: number, y: number) => number;

/** Fills spans with a sampler, clipped to the surface. */
export function fillSpans(s: Surface, spans: Iterable<Span>, sampler: Sampler | null): void {
  if (!sampler) return;
  for (const [y, x0, x1] of spans) {
    if (y < 0 || y >= s.height) continue;
    const a = Math.max(x0, 0),
      b = Math.min(x1, s.width);
    for (let x = a; x < b; x++) {
      const c = sampler(x, y);
      if (c >= 0) s.px[y * s.width + x] = c;
    }
  }
}

// --------------------------------------------------------------------------
// Cosmetic pens
// --------------------------------------------------------------------------

/**
 * The pixels of a cosmetic line from (x0, y0) to (x1, y1), end point left
 * out, as flat [x, y, x, y, ...]. One pixel per step of the major axis; a tie
 * in the minor axis rounds towards the start point. `from` and `to` limit it
 * to the steps [from, to).
 */
export function linePixels(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  out: number[] = [],
  from = 0,
  to = Number.POSITIVE_INFINITY,
): number[] {
  const dx = x1 - x0,
    dy = y1 - y0,
    adx = Math.abs(dx),
    ady = Math.abs(dy);
  const sx = Math.sign(dx),
    sy = Math.sign(dy);
  const first = Math.max(from, 0);
  if (adx >= ady) {
    for (let k = first; k < Math.min(adx, to); k++) {
      out.push(x0 + sx * k, y0 + sy * Math.floor((2 * k * ady + adx - 1) / (2 * adx)));
    }
  } else {
    for (let k = first; k < Math.min(ady, to); k++) {
      out.push(x0 + sx * Math.floor((2 * k * adx + ady - 1) / (2 * ady)), y0 + sy * k);
    }
  }
  return out;
}

/** The steps [from, to) that land in [0, size), for an axis that starts at
 * `start` and moves by `step` (1 or -1). `from` can be negative. */
export function stepsInside(start: number, step: number, size: number): [number, number] {
  return step > 0 ? [-start, size - start] : [start - size + 1, start + 1];
}

/** Dash patterns of cosmetic pens, in pixels on and off. */
export const DASHES: ReadonlyMap<number, readonly number[]> = new Map([
  [1, [18, 6]], // PS_DASH
  [2, [3, 3]], // PS_DOT
  [3, [9, 6, 3, 6]], // PS_DASHDOT
  [4, [9, 3, 3, 3, 3, 3]], // PS_DASHDOTDOT
]);

/** Dash patterns of geometric pens, in pen widths on and off. Windows
 * documents none, so these are the lengths Wine draws. */
export const GEOMETRIC_DASHES: ReadonlyMap<number, readonly number[]> = new Map([
  [1, [3, 1]], // PS_DASH
  [2, [1, 1]], // PS_DOT
  [3, [3, 1, 1, 1]], // PS_DASHDOT
  [4, [3, 1, 1, 1, 1, 1]], // PS_DASHDOTDOT
]);

/** What a styled pen does in its gaps: nothing (transparent background
 * mode), or paint the background colour (opaque). */
export interface PenBackground {
  readonly opaque: boolean;
  readonly colour: Colorref;
}

/** Draws a one-pixel polyline, closed if `closed`. `dash` is the pattern in
 * pixels on and off, or undefined for a solid pen. It continues across
 * segments. */
export function cosmeticPolyline(
  s: Surface,
  pts: readonly Point[],
  closed: boolean,
  colour: Colorref,
  dash: readonly number[] | undefined,
  bk: PenBackground,
): void {
  const total = dash ? dash.reduce((a, v) => a + v, 0) : 0;
  let pos = 0;
  const n = pts.length;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = pts[i]!,
      b = pts[(i + 1) % n]!;
    // Walk only the steps that can land on the surface. The pattern still
    // counts every step.
    const dx = b[0] - a[0],
      dy = b[1] - a[1];
    const steps = Math.max(Math.abs(dx), Math.abs(dy));
    const [from, to] =
      Math.abs(dx) >= Math.abs(dy)
        ? stepsInside(a[0], Math.sign(dx), s.width)
        : stepsInside(a[1], Math.sign(dy), s.height);
    const start = Math.max(from, 0);
    const p = linePixels(a[0], a[1], b[0], b[1], [], start, to);
    for (let k = 0; k < p.length; k += 2) {
      let on = true;
      if (dash) {
        let q = (pos + start + k / 2) % total,
          j = 0;
        while (q >= dash[j]!) q -= dash[j++]!;
        on = j % 2 === 0;
      }
      if (on) s.set(p[k]!, p[k + 1]!, colour);
      else if (bk.opaque) s.set(p[k]!, p[k + 1]!, bk.colour);
    }
    pos += steps;
  }
}

// --------------------------------------------------------------------------
// Polygons
// --------------------------------------------------------------------------

interface Edge {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly dir: number;
}

/**
 * Spans of the inside of one or more polygons (points may be fractional).
 * Pixel (x, y) is inside when the point (x + ox, y + oy) is; edges are
 * half-open so that shared edges are filled once. Only the rows [top, bottom)
 * are worked out.
 */
export function polygonSpans(
  polys: readonly (readonly Point[])[],
  mode: "alternate" | "winding",
  ox = 0,
  oy = 0,
  top = -Infinity,
  bottom = Infinity,
): Span[] {
  let ymin = Infinity,
    ymax = -Infinity;
  const edges: Edge[] = [];
  for (const pts of polys) {
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i]!,
        b = pts[(i + 1) % pts.length]!;
      if (a[1] === b[1]) continue;
      const dir = b[1] > a[1] ? 1 : -1;
      const upper = dir > 0 ? a : b,
        lower = dir > 0 ? b : a;
      edges.push({ x0: upper[0], y0: upper[1], x1: lower[0], y1: lower[1], dir });
      ymin = Math.min(ymin, upper[1]);
      ymax = Math.max(ymax, lower[1]);
    }
  }
  const spans: Span[] = [];
  if (!edges.length) return spans;
  const xs: [number, number][] = [];
  for (let y = Math.max(Math.ceil(ymin - oy), top); y + oy < ymax && y < bottom; y++) {
    const sy = y + oy;
    xs.length = 0;
    for (const e of edges) {
      if (sy >= e.y0 && sy < e.y1) {
        xs.push([e.x0 + ((e.x1 - e.x0) * (sy - e.y0)) / (e.y1 - e.y0), e.dir]);
      }
    }
    xs.sort((p, q) => p[0] - q[0]);
    if (mode === "winding") {
      let w = 0;
      for (let i = 0; i < xs.length - 1; i++) {
        w += xs[i]![1];
        if (w !== 0) pushSpan(spans, y, xs[i]![0] - ox, xs[i + 1]![0] - ox);
      }
    } else {
      for (let i = 0; i + 1 < xs.length; i += 2) {
        pushSpan(spans, y, xs[i]![0] - ox, xs[i + 1]![0] - ox);
      }
    }
  }
  return spans;
}

function pushSpan(spans: Span[], y: number, xa: number, xb: number): void {
  const a = Math.ceil(xa - 1e-9) + 0,
    b = Math.ceil(xb - 1e-9) + 0; // + 0: no -0
  if (b > a) spans.push([y, a, b]);
}

/** A set of pixels the size of a surface, for wide pens (a union of shapes). */
export class Mask {
  readonly width: number;
  readonly height: number;
  readonly m: Uint8Array;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.m = new Uint8Array(width * height);
  }

  addSpans(spans: Iterable<Span>): void {
    for (const [y, x0, x1] of spans) {
      if (y < 0 || y >= this.height) continue;
      const end = Math.min(x1, this.width);
      for (let x = Math.max(x0, 0); x < end; x++) this.m[y * this.width + x] = 1;
    }
  }

  addPolygon(pts: readonly Point[]): void {
    this.addSpans(polygonSpans([pts], "winding", 0, 0, 0, this.height));
  }

  paint(s: Surface, c: Colorref): void {
    for (let i = 0; i < this.m.length; i++) if (this.m[i]) s.px[i] = c;
  }
}

function circlePolygon(cx: number, cy: number, r: number, n = 64): Point[] {
  const pts: Point[] = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return pts;
}

function unit(x: number, y: number): [number, number] {
  const l = Math.hypot(x, y) || 1;
  return [x / l, y / l];
}

export type Cap = "round" | "square" | "flat";
export type Join = "round" | "bevel" | "miter";

/**
 * A geometric (wide) pen's stroke of a polyline, added to a mask: one
 * rectangle per segment, plus caps and joins.
 *
 * This approximates what GDI draws. It fills the exact geometric outline by
 * pixel centres, where GDI's round caps for small widths are smaller than a
 * circle and its even widths sit half a pixel off.
 */
export function wideStroke(
  mask: Mask,
  pts: readonly Point[],
  closed: boolean,
  width: number,
  cap: Cap,
  join: Join,
): void {
  const hw = width / 2;
  const n = pts.length;
  if (n === 0) return;
  const segs: [Point, Point][] = [];
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const a = pts[i]!,
      b = pts[(i + 1) % n]!;
    if (a[0] !== b[0] || a[1] !== b[1]) segs.push([a, b]);
  }
  const p0 = pts[0]!;
  if (!segs.length) {
    if (cap === "round") mask.addPolygon(circlePolygon(p0[0], p0[1], hw));
    else if (cap === "square") {
      mask.addPolygon([
        [p0[0] - hw, p0[1] - hw],
        [p0[0] + hw, p0[1] - hw],
        [p0[0] + hw, p0[1] + hw],
        [p0[0] - hw, p0[1] + hw],
      ]);
    }
    return;
  }
  segs.forEach(([a, b], i) => {
    const [ux, uy] = unit(b[0] - a[0], b[1] - a[1]);
    const nx = -uy * hw,
      ny = ux * hw;
    let ex0 = 0,
      ex1 = 0;
    if (!closed && cap === "square") {
      if (i === 0) ex0 = hw;
      if (i === segs.length - 1) ex1 = hw;
    }
    const A: Point = [a[0] - ux * ex0, a[1] - uy * ex0],
      B: Point = [b[0] + ux * ex1, b[1] + uy * ex1];
    mask.addPolygon([
      [A[0] + nx, A[1] + ny],
      [B[0] + nx, B[1] + ny],
      [B[0] - nx, B[1] - ny],
      [A[0] - nx, A[1] - ny],
    ]);
  });
  if (!closed && cap === "round") {
    mask.addPolygon(circlePolygon(segs[0]![0][0], segs[0]![0][1], hw));
    const last = segs[segs.length - 1]![1];
    mask.addPolygon(circlePolygon(last[0], last[1], hw));
  }
  const joins: [[Point, Point], [Point, Point]][] = [];
  for (let i = 0; i < segs.length - 1; i++) joins.push([segs[i]!, segs[i + 1]!]);
  if (closed && segs.length > 1) joins.push([segs[segs.length - 1]!, segs[0]!]);
  for (const [s1, s2] of joins) {
    const p = s1[1];
    if (join === "round") {
      mask.addPolygon(circlePolygon(p[0], p[1], hw));
      continue;
    }
    const d1 = unit(s1[1][0] - s1[0][0], s1[1][1] - s1[0][1]);
    const d2 = unit(s2[1][0] - s2[0][0], s2[1][1] - s2[0][1]);
    const cross = d1[0] * d2[1] - d1[1] * d2[0];
    if (Math.abs(cross) < 1e-12) continue;
    const side = cross > 0 ? -1 : 1; // the outer side of the turn
    const P1: Point = [p[0] - d1[1] * hw * side, p[1] + d1[0] * hw * side];
    const P2: Point = [p[0] - d2[1] * hw * side, p[1] + d2[0] * hw * side];
    if (join === "bevel") {
      mask.addPolygon([p, P1, P2]);
      continue;
    }
    // miter: where the two offset edges meet, unless beyond GDI's default limit of 10
    const t = ((P2[0] - P1[0]) * d2[1] - (P2[1] - P1[1]) * d2[0]) / cross;
    const M: Point = [P1[0] + d1[0] * t, P1[1] + d1[1] * t];
    if (Math.hypot(M[0] - p[0], M[1] - p[1]) > 10 * hw) mask.addPolygon([p, P1, P2]);
    else mask.addPolygon([p, P1, M, P2]);
  }
}

/**
 * Adds a dashed geometric pen's stroke of a polyline to a mask. `pattern` is
 * in pen widths on and off (GEOMETRIC_DASHES).
 *
 * The pattern is measured along the line and continues across vertices. Each
 * dash is stroked as its own line, with the pen's cap at both ends and its
 * join at each vertex inside the dash. Round and square caps reach half a
 * width past each end, so with them a dash is laid one width shorter and a
 * gap one width longer. On a closed figure, a dash that ends the outline
 * joins the dash that began it.
 *
 * This approximates GDI as wideStroke does. Dashes are cut at their exact
 * length, where Windows cuts at whole pixels. Stretches too far from the mask
 * to mark it are skipped a whole pattern at a time.
 */
export function dashedWideStroke(
  mask: Mask,
  pts: readonly Point[],
  closed: boolean,
  width: number,
  cap: Cap,
  join: Join,
  pattern: readonly number[],
): void {
  const n = pts.length;
  const segs: [Point, Point][] = [];
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const a = pts[i]!,
      b = pts[(i + 1) % n]!;
    if (a[0] !== b[0] || a[1] !== b[1]) segs.push([a, b]);
  }
  if (!segs.length) {
    wideStroke(mask, pts, closed, width, cap, join);
    return;
  }
  const hw = width / 2;
  const lengths = pattern.map((v, i) => {
    if (cap === "flat") return v * width;
    return i % 2 === 0 ? (v - 1) * width : (v + 1) * width;
  });

  /** Strokes one dash along `dash`. (ux, uy) is the line's direction where
   * the dash ends. */
  const emit = (dash: readonly Point[], ux: number, uy: number): void => {
    const p = dash[0]!;
    if (dash.some((q) => q[0] !== p[0] || q[1] !== p[1])) {
      wideStroke(mask, dash, false, width, cap, join);
    } else if (cap === "round") {
      mask.addPolygon(circlePolygon(p[0], p[1], hw));
    } else if (cap === "square") {
      const ax = ux * hw,
        ay = uy * hw;
      mask.addPolygon([
        [p[0] - ax + ay, p[1] - ay - ax],
        [p[0] + ax + ay, p[1] + ay - ax],
        [p[0] + ax - ay, p[1] + ay + ax],
        [p[0] - ax - ay, p[1] - ay + ax],
      ]);
    }
  };

  let element = 0; // index into the pattern; even entries are dashes
  let left = lengths[0]!; // length of that entry still to come
  let dash: Point[] | null = [segs[0]![0]]; // the dash in progress
  // On a closed figure, the first dash waits for the last one, which may
  // join it.
  let first: { dash: Point[]; ux: number; uy: number } | null = null;
  let began = true; // the dash in progress is the first
  let ux = 0,
    uy = 0;
  const period = lengths.reduce((sum, v) => sum + v, 0);
  // A stroke reaches no further from its line than a miter's tip.
  const reach = 5 * width + 2;
  for (const [a, b] of segs) {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    ux = (b[0] - a[0]) / length;
    uy = (b[1] - a[1]) / length;
    // The part [enters, leaves] of this segment within reach of the mask.
    let enters = 0,
      leaves = length;
    for (const [from, u, size] of [
      [a[0], ux, mask.width],
      [a[1], uy, mask.height],
    ] as const) {
      if (u === 0) {
        if (from < -reach || from > size + reach) leaves = -1;
        continue;
      }
      const t1 = (-reach - from) / u,
        t2 = (size + reach - from) / u;
      enters = Math.max(enters, Math.min(t1, t2));
      leaves = Math.min(leaves, Math.max(t1, t2));
    }
    if (enters > leaves) enters = leaves = length; // never within reach
    let at = 0;
    while (left <= length - at) {
      at += left;
      const p: Point = at >= length ? b : [a[0] + ux * at, a[1] + uy * at];
      if (dash) {
        dash.push(p);
        if (closed && began) first = { dash, ux, uy };
        else emit(dash, ux, uy);
        dash = null;
      } else dash = [p];
      began = false;
      element = (element + 1) % lengths.length;
      left = lengths[element]!;
      // While out of reach, skip whole patterns up to where the line comes
      // within reach or the segment ends.
      const next = at < enters ? enters : at > leaves ? length : at;
      const patterns = Math.floor((next - at) / period);
      if (patterns > 0) {
        at += patterns * period;
        if (dash) dash = [[a[0] + ux * at, a[1] + uy * at]];
      }
    }
    left -= length - at;
    if (dash) dash.push(b);
  }
  if (dash && first) emit([...dash, ...first.dash.slice(1)], first.ux, first.uy);
  else {
    if (first) emit(first.dash, first.ux, first.uy);
    if (dash) emit(dash, ux, uy);
  }
}

// --------------------------------------------------------------------------
// Ellipses and curves
// --------------------------------------------------------------------------

/**
 * First-quadrant outline points of an ellipse whose bounding box is
 * width x height pixels (outline inclusive), relative to the box's top-left:
 * an integer midpoint walk in the style of Alois Zingl's published
 * rasterising algorithm.
 *
 * This approximates the outline GDI draws, which can differ from it by single
 * pixels at some steps between runs.
 */
export function ellipseQuadrant(width: number, height: number): Point[] {
  const a = width - 1,
    b = height - 1;
  const asq = 8 * a * a,
    bsq = 8 * b * b;
  let dx = 4 * b * b * (1 - a),
    dy = 4 * a * a * (1 + (b % 2));
  let err = dx + dy + a * a * (b % 2);
  let x = a,
    y = Math.floor(height / 2);
  const pts: Point[] = [];
  while (x >= Math.floor(width / 2)) {
    const e2 = 2 * err;
    pts.push([x, y]);
    if (e2 >= dx) {
      x--;
      dx += bsq;
      err += dx;
    }
    if (e2 <= dy) {
      y++;
      dy += asq;
      err += dy;
    }
  }
  return pts;
}

/**
 * Cubic Bezier runs flattened into integer points (every third point after
 * the first ends a run).
 *
 * This approximates GDI, which flattens a curve differently.
 */
export function bezierPoints(pts: readonly Point[]): Point[] {
  const out: Point[] = [[pts[0]![0], pts[0]![1]]];
  for (let i = 0; i + 3 < pts.length; i += 3) {
    const p0 = pts[i]!,
      p1 = pts[i + 1]!,
      p2 = pts[i + 2]!,
      p3 = pts[i + 3]!;
    const len =
      Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) +
      Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) +
      Math.hypot(p3[0] - p2[0], p3[1] - p2[1]);
    const n = Math.max(2, Math.ceil(len / 2));
    for (let k = 1; k <= n; k++) {
      const t = k / n,
        u = 1 - t;
      const x =
        u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0];
      const y =
        u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1];
      const q: Point = [Math.round(x), Math.round(y)];
      const last = out[out.length - 1]!;
      if (last[0] !== q[0] || last[1] !== q[1]) out.push(q);
    }
  }
  return out;
}

// --------------------------------------------------------------------------
// Flood fill
// --------------------------------------------------------------------------

/**
 * The 4-connected region FloodFill fills: with `surface` false, every pixel
 * that is not `colour` (FLOODFILLBORDER); with `surface` true, every pixel
 * that is `colour` (FLOODFILLSURFACE). Null if the start pixel is outside the
 * surface or not part of the region.
 */
export function floodSpans(
  s: Surface,
  x: number,
  y: number,
  colour: Colorref,
  surface: boolean,
): Span[] | null {
  const w = s.width,
    h = s.height;
  if (!s.inside(x, y)) return null;
  const inside = (i: number): boolean => ((s.px[i]! & 0xffffff) === colour) === surface;
  if (!inside(y * w + x)) return null;
  const seen = new Uint8Array(w * h);
  const stack = [y * w + x];
  seen[y * w + x] = 1;
  while (stack.length) {
    const i = stack.pop()!;
    const px = i % w,
      py = (i - px) / w;
    const visit = (nx: number, ny: number): void => {
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) return;
      const j = ny * w + nx;
      if (!seen[j] && inside(j)) {
        seen[j] = 1;
        stack.push(j);
      }
    };
    visit(px + 1, py);
    visit(px - 1, py);
    visit(px, py + 1);
    visit(px, py - 1);
  }
  const spans: Span[] = [];
  for (let yy = 0; yy < h; yy++) {
    let xx = 0;
    while (xx < w) {
      if (seen[yy * w + xx]) {
        const a = xx;
        while (xx < w && seen[yy * w + xx]) xx++;
        spans.push([yy, a, xx]);
      } else xx++;
    }
  }
  return spans;
}
