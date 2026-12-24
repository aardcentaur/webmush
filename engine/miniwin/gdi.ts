// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The GDI calls MUSHclient's miniwindow.cpp makes, done in software on a
// window's pixels (raster.ts), with the device context state that carries
// over from one call to the next. DrawEdge is in edge.ts.

import type { Bitmap } from "./images.ts";
import { textureColour } from "./pixelops.ts";
import {
  bezierPoints,
  type Cap,
  type Colorref,
  cosmeticPolyline,
  DASHES,
  dashedWideStroke,
  ellipseQuadrant,
  fillSpans,
  floodSpans,
  GEOMETRIC_DASHES,
  HATCH_ROWS,
  type Join,
  Mask,
  PATTERN_ROWS,
  type Point,
  polygonSpans,
  type Sampler,
  type Span,
  stepsInside,
  type Surface,
  wideStroke,
} from "./raster.ts";

/** The device context state that drawing calls leave behind and later calls
 * see. WindowCreate, WindowResize and RectOp 4 set the background colour.
 * CircleOp and Polygon set the background mode and colours from the brush.
 * ImageOp sets them even when it then rejects the pen. */
export interface DeviceContext {
  textColour: Colorref;
  bkColour: Colorref;
  bkOpaque: boolean;
}

export function newDeviceContext(): DeviceContext {
  return { textColour: 0x000000, bkColour: 0xffffff, bkOpaque: true };
}

export interface Pen {
  readonly colour: Colorref;
  /** PS_SOLID 0 .. PS_INSIDEFRAME 6 */
  readonly style: number;
  readonly width: number;
  /** a geometric pen (ExtCreatePen, or a width above 1) */
  readonly geometric: boolean;
  readonly cap: Cap;
  readonly join: Join;
}

export type Brush =
  | { readonly kind: "solid"; readonly colour: Colorref }
  | { readonly kind: "null" }
  | { readonly kind: "hatch"; readonly style: number; readonly colour: Colorref }
  | { readonly kind: "pattern"; readonly style: number }
  | { readonly kind: "bitmap"; readonly bitmap: Bitmap };

export type ShapeKind = "ellipse" | "rectangle" | "roundrect" | "chord" | "pie";

const order = (l: number, t: number, r: number, b: number): [number, number, number, number] => [
  Math.min(l, r),
  Math.min(t, b),
  Math.max(l, r),
  Math.max(t, b),
];

/** The colour of a bitmap's pixel as a blit draws it: a one-bit image draws
 * 0 bits in the text colour and 1 bits in the background colour. */
export function bitmapColour(bm: Bitmap, x: number, y: number, dc: DeviceContext): Colorref {
  if (bm.bits) return bm.bits[y * bm.width + x] ? dc.bkColour : dc.textColour;
  return bm.rgb[y * bm.width + x]!;
}

/** The color that a transparent copy of `bm` leaves out. MUSHclient asks for
 * the top-left pixel's color when it copies the image to a one-bit mask.
 * Windows copies a one-bit image to the mask as it is, so white is left out of
 * it whatever its top-left pixel is. */
function transparentColor(bm: Bitmap): Colorref {
  return bm.bits ? 0xffffff : bm.rgb[0]!;
}

/** Drawing on one window's pixels with its device context. */
export class Gdi {
  readonly s: Surface;
  readonly dc: DeviceContext;

  constructor(s: Surface, dc: DeviceContext) {
    this.s = s;
    this.dc = dc;
  }

  // ------------------------------------------------------------ rectangles

  /** MFC CDC::FillSolidRect: SetBkColor, then an opaque ExtTextOut. */
  fillSolidRect(x: number, y: number, cx: number, cy: number, c: Colorref): void {
    this.dc.bkColour = c;
    const [l, t, r, b] = order(x, y, x + cx, y + cy);
    this.s.fill(l, t, r, b, c);
  }

  /** FillRect normalises an inverted rectangle. */
  fillRect(l: number, t: number, r: number, b: number, c: Colorref): void {
    const [L, T, R, B] = order(l, t, r, b);
    this.s.fill(L, T, R, B, c);
  }

  /** FrameRect: four PatBlts; one with no extent draws nothing, so a
   * zero-width rectangle still draws its two side strips and an inverted one
   * draws nothing. */
  frameRect(l: number, t: number, r: number, b: number, c: Colorref): void {
    const pb = (x: number, y: number, w: number, h: number): void => {
      if (w > 0 && h > 0) this.s.fill(x, y, x + w, y + h, c);
    };
    pb(l, t, r - l, 1);
    pb(l, b - 1, r - l, 1);
    pb(l, t + 1, 1, b - t - 2);
    pb(r - 1, t + 1, 1, b - t - 2);
  }

  invertRect(l: number, t: number, r: number, b: number): void {
    const [L, T, R, B] = order(l, t, r, b);
    const s = this.s;
    for (let y = Math.max(T, 0); y < Math.min(B, s.height); y++) {
      for (let x = Math.max(L, 0); x < Math.min(R, s.width); x++) {
        s.px[y * s.width + x]! ^= 0xffffff;
      }
    }
  }

  /** MFC CDC::Draw3dRect: four FillSolidRects (so it leaves the background
   * colour set to the bottom-right colour). */
  draw3dRect(
    l: number,
    t: number,
    r: number,
    b: number,
    topLeft: Colorref,
    bottomRight: Colorref,
  ): void {
    const cx = r - l,
      cy = b - t;
    this.fillSolidRect(l, t, cx - 1, 1, topLeft);
    this.fillSolidRect(l, t, 1, cy - 1, topLeft);
    this.fillSolidRect(l + cx, t, -1, cy, bottomRight);
    this.fillSolidRect(l, t + cy, cx, -1, bottomRight);
  }

  floodFill(x: number, y: number, colour: Colorref, fill: Colorref, surface: boolean): void {
    const spans = floodSpans(this.s, x, y, colour, surface);
    if (spans) fillSpans(this.s, spans, () => fill);
  }

  // ------------------------------------------------------------ brushes

  samplerFor(brush: Brush): Sampler | null {
    const dc = this.dc;
    switch (brush.kind) {
      case "null":
        return null;
      case "solid": {
        const c = brush.colour;
        return () => c;
      }
      case "hatch": {
        const rows = HATCH_ROWS.get(brush.style)!,
          fg = brush.colour;
        const bg = dc.bkColour,
          opaque = dc.bkOpaque;
        return (x, y) => ((rows[y & 7]! >> (7 - (x & 7))) & 1 ? fg : opaque ? bg : -1);
      }
      case "pattern": {
        // a pattern brush from a one-bit bitmap: 0 bits in the text colour,
        // 1 bits in the background colour
        const rows = PATTERN_ROWS.get(brush.style)!;
        const fg = dc.textColour,
          bg = dc.bkColour;
        return (x, y) => ((rows[y & 7]! >> (7 - (x & 7))) & 1 ? bg : fg);
      }
      case "bitmap": {
        const bm = brush.bitmap;
        const w = bm.width,
          h = bm.height;
        if (w <= 0 || h <= 0) return null;
        const fg = dc.textColour,
          bg = dc.bkColour;
        return (x, y) => {
          const xx = ((x % w) + w) % w,
            yy = ((y % h) + h) % h;
          if (bm.bits) return bm.bits[yy * w + xx] ? bg : fg;
          return bm.rgb[yy * w + xx]!;
        };
      }
    }
  }

  // ------------------------------------------------------------ pens

  /** Strokes a figure through integer points with a pen. */
  stroke(pts: readonly Point[], pen: Pen, closed: boolean): void {
    if (pen.style === 5) return; // PS_NULL
    if (!pen.geometric) {
      cosmeticPolyline(this.s, pts, closed, pen.colour, DASHES.get(pen.style), {
        opaque: this.dc.bkOpaque,
        colour: this.dc.bkColour,
      });
      return;
    }
    // A geometric pen's dashes scale with its width. Its gaps are never painted.
    const dashes = GEOMETRIC_DASHES.get(pen.style);
    if (dashes && pen.width <= 1) {
      cosmeticPolyline(this.s, pts, closed, pen.colour, dashes, { opaque: false, colour: 0 });
      return;
    }
    const m = new Mask(this.s.width, this.s.height);
    if (dashes) dashedWideStroke(m, pts, closed, pen.width, pen.cap, pen.join, dashes);
    else wideStroke(m, pts, closed, pen.width, pen.cap, pen.join);
    m.paint(this.s, pen.colour);
  }

  #fillPolygon(pts: readonly Point[], mode: "alternate" | "winding", sampler: Sampler): void {
    fillSpans(this.s, polygonSpans([pts], mode, 0, 0, 0, this.s.height), sampler);
  }

  polygon(pts: readonly Point[], pen: Pen, brush: Brush, mode: "alternate" | "winding"): void {
    const sampler = this.samplerFor(brush);
    if (sampler) this.#fillPolygon(pts, mode, sampler);
    this.stroke(pts, pen, true);
  }

  bezier(pts: readonly Point[], pen: Pen): void {
    this.stroke(bezierPoints(pts), pen, false);
  }

  // ------------------------------------------------- ellipses, round rectangles, arcs

  /** Outline points of a round rectangle whose box is [l, r) x [t, b) with
   * corner ellipses ew x eh, counter-clockwise from the top-right corner. */
  static roundRectPoints(
    l: number,
    t: number,
    r: number,
    b: number,
    ew: number,
    eh: number,
  ): Point[] {
    if (ew <= 0 || eh <= 0) return [];
    const q = ellipseQuadrant(ew, eh);
    const right: Point[] = q.map(([x, y]) => [r - ew + x, t + eh - 1 - y]);
    // mirror left-right
    let end = 2 * right.length - 1;
    if (ew % 2 && ew === r - l) end--;
    const h: Point[] = new Array<Point>(end + 1);
    right.forEach((p, i) => {
      h[i] = p;
      h[end - i] = [l + r - 1 - p[0], p[1]];
    });
    // mirror top-bottom
    end = 2 * h.length - 1;
    if (eh % 2 && eh === b - t) end--;
    const v: Point[] = new Array<Point>(end + 1);
    h.forEach((p, i) => {
      v[i] = p;
      v[end - i] = [p[0], t + b - 1 - p[1]];
    });
    const out: Point[] = [];
    for (const p of v) {
      const last = out[out.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
    }
    while (
      out.length > 1 &&
      out[0]![0] === out[out.length - 1]![0] &&
      out[0]![1] === out[out.length - 1]![1]
    )
      out.pop();
    return out;
  }

  /** Spans from the leftmost to the rightmost point of each row. */
  static rowSpans(pts: readonly Point[]): Span[] {
    const rows = new Map<number, [number, number]>();
    for (const [x, y] of pts) {
      const r = rows.get(y);
      if (!r) rows.set(y, [x, x]);
      else {
        r[0] = Math.min(r[0], x);
        r[1] = Math.max(r[1], x);
      }
    }
    return [...rows].map(([y, [a, b]]) => [y, a, b + 1]);
  }

  /** Ellipse, Rectangle, RoundRect, Chord and Pie with the current pen and brush. */
  shape(
    kind: ShapeKind,
    rect: readonly [number, number, number, number],
    pen: Pen,
    brush: Brush,
    extra: readonly number[],
  ): void {
    let [l, t, r, b] = order(...rect);
    if (l === r || t === b) return;
    const pw = pen.style === 5 ? 0 : pen.width;
    if (pen.style === 6 && pw > 1) {
      // PS_INSIDEFRAME: the outline inside the box
      l += pw >> 1;
      t += pw >> 1;
      r -= (pw - 1) >> 1;
      b -= (pw - 1) >> 1;
    }
    const sampler = this.samplerFor(brush);
    const e0 = Math.abs(extra[0] ?? 0),
      e1 = Math.abs(extra[1] ?? 0);
    if (
      kind === "rectangle" ||
      (kind === "roundrect" && (Math.min(r - l, e0) <= 2 || Math.min(b - t, e1) <= 2))
    ) {
      // the path starts at (right-1, top) and goes left, and dash
      // patterns run on around the rectangle from there
      const R = r - 1,
        B = b - 1;
      this.stroke(
        [
          [R, t],
          [l, t],
          [l, B],
          [R, B],
        ],
        pen,
        true,
      );
      if (sampler) {
        const fl = l + ((pw + 1) >> 1),
          ft = t + ((pw + 1) >> 1),
          fr = R - (pw >> 1),
          fb = B - (pw >> 1);
        const spans: Span[] = [];
        for (let y = Math.max(ft, 0); y < Math.min(fb, this.s.height); y++) {
          if (fr > fl) spans.push([y, fl, fr]);
        }
        fillSpans(this.s, spans, sampler);
      }
      return;
    }
    let pts: Point[];
    if (kind === "ellipse") pts = Gdi.roundRectPoints(l, t, r, b, r - l, b - t);
    else if (kind === "roundrect") {
      pts = Gdi.roundRectPoints(l, t, r, b, Math.min(r - l, e0), Math.min(b - t, e1));
    } else {
      pts = this.arcPoints(
        [l, t, r, b],
        [extra[0] ?? 0, extra[1] ?? 0],
        [extra[2] ?? 0, extra[3] ?? 0],
      );
      if (kind === "pie" && pts.length > 0) {
        pts = pts.concat([[Math.floor((l + r - 1) / 2), Math.floor((t + b - 1) / 2)]]);
      }
    }
    if (sampler) {
      if (pen.style === 5 && (kind === "ellipse" || kind === "roundrect")) {
        // No outline: GDI fills the figure one pixel smaller on the right and
        // bottom, the smaller figure's outline included.
        // For an ellipse filled with a pattern brush this approximates GDI,
        // whose figure is narrower at the top and bottom rows.
        const small =
          kind === "ellipse"
            ? Gdi.roundRectPoints(l, t, r - 1, b - 1, r - 1 - l, b - 1 - t)
            : Gdi.roundRectPoints(
                l,
                t,
                r - 1,
                b - 1,
                Math.min(r - 1 - l, e0),
                Math.min(b - 1 - t, e1),
              );
        fillSpans(this.s, Gdi.rowSpans(small), sampler);
      } else this.#fillPolygon(pts, "alternate", sampler);
    }
    this.stroke(pts, pen, true);
  }

  /** Points of the elliptical arc counter-clockwise from the radial through
   * p1 to the radial through p2 (Arc, Chord and Pie). A box whose right or
   * bottom is not past its left or top has no points. */
  arcPoints(rect: readonly [number, number, number, number], p1: Point, p2: Point): Point[] {
    const [l, t, r, b] = rect;
    const all = Gdi.roundRectPoints(l, t, r, b, r - l, b - t);
    const cx = (l + r - 1) / 2,
      cy = (t + b - 1) / 2;
    const tau = 2 * Math.PI;
    const ang = (x: number, y: number): number => {
      const a = Math.atan2(-(y - cy), x - cx);
      return a < 0 ? a + tau : a;
    };
    const a1 = ang(p1[0], p1[1]),
      a2 = ang(p2[0], p2[1]);
    const withA = all.map((p) => [p, ang(p[0], p[1])] as const);
    let start = 0,
      best = Infinity;
    withA.forEach(([, a], i) => {
      const d = (a - a1 + tau) % tau;
      if (d < best) {
        best = d;
        start = i;
      }
    });
    const span = (a2 - a1 + tau) % tau || tau;
    const out: Point[] = [];
    for (let k = 0; k < withA.length; k++) {
      const [p, a] = withA[(start + k) % withA.length]!;
      if ((a - a1 + tau) % tau > span + 1e-9 && k > 0) break;
      out.push(p);
    }
    return out;
  }

  arc(rect: readonly [number, number, number, number], p1: Point, p2: Point, pen: Pen): void {
    const [l, t, r, b] = order(...rect);
    if (l === r || t === b) return;
    this.stroke(this.arcPoints([l, t, r, b], p1, p2), pen, false);
  }

  // ------------------------------------------------------------ gradients

  /**
   * GradientFill, horizontal (mode 1) or vertical (2): 16-bit channels
   * (colour << 8), a 16.16 fixed-point step floor(delta * 65536 / n), value
   * start + floor(i * step / 65536), then >> 8. This gives
   * GDI's pixels, where plain division gives some that differ. The channels
   * are the low three bytes of a color number, whatever its top byte.
   */
  gradient(
    l: number,
    t: number,
    r: number,
    b: number,
    start: number,
    end: number,
    mode: 1 | 2,
  ): void {
    const ch = (c: number, s: number): number => ((c >>> s) & 0xff) << 8;
    const s16 = [ch(start, 0), ch(start, 8), ch(start, 16)];
    const e16 = [ch(end, 0), ch(end, 8), ch(end, 16)];
    const n = mode === 1 ? r - l : b - t;
    const step = [0, 1, 2].map((k) => Math.floor(((e16[k]! - s16[k]!) * 65536) / n));
    const colour = (i: number): number => {
      let c = 0;
      for (let k = 0; k < 3; k++) {
        c |= ((s16[k]! + Math.floor((i * step[k]!) / 65536)) >> 8) << (8 * k);
      }
      return c;
    };
    const s = this.s;
    for (let y = Math.max(t, 0); y < Math.min(b, s.height); y++) {
      for (let x = Math.max(l, 0); x < Math.min(r, s.width); x++) {
        s.px[y * s.width + x] = colour(mode === 1 ? x - l : y - t);
      }
    }
  }

  /** Gradient mode 3 on [l, r) x [t, b). MakeTexture's rows count up from the
   * bottom. */
  texture(l: number, t: number, r: number, b: number, multiplier: number): void {
    const s = this.s;
    for (let y = Math.max(t, 0); y < Math.min(b, s.height); y++) {
      for (let x = Math.max(l, 0); x < Math.min(r, s.width); x++) {
        s.px[y * s.width + x] = textureColour(multiplier, x - l, b - 1 - y);
      }
    }
  }

  // ------------------------------------------------------------ blits

  /** BitBlt (SRCCOPY), or DrawImage mode 3's transparent copy: pixels of the
   * image's transparent color are left alone, and a one-bit image is drawn in
   * black and white. A 32-bit image's alpha is copied too. */
  bitblt(
    bm: Bitmap,
    x: number,
    y: number,
    w: number,
    h: number,
    sx: number,
    sy: number,
    transparent: boolean,
  ): void {
    const dc = transparent ? newDeviceContext() : this.dc;
    const key = transparent && bm.width > 0 && bm.height > 0 ? transparentColor(bm) : -1;
    // Only the pixels inside both the image and the window are walked.
    const top = Math.max(0, -y, -sy),
      bottom = Math.min(h, this.s.height - y, bm.height - sy);
    const left = Math.max(0, -x, -sx),
      right = Math.min(w, this.s.width - x, bm.width - sx);
    for (let j = top; j < bottom; j++) {
      const yy = sy + j;
      for (let i = left; i < right; i++) {
        const xx = sx + i;
        const c = bitmapColour(bm, xx, yy, dc);
        if (c === key) continue;
        this.s.set(x + i, y + j, c | ((bm.alpha?.[yy * bm.width + xx] ?? 0) << 24));
      }
    }
  }

  /**
   * StretchBlt in HALFTONE mode. Per axis: enlarging repeats source pixels
   * (each destination pixel's centre mapped back, ties rounded down);
   * shrinking in one axis while enlarging the other picks the nearest source
   * pixel (ties rounded up). Both give GDI's pixels.
   *
   * Shrinking in both axes averages the source pixels that each destination
   * pixel covers. This approximates Windows' HALFTONE filter, which is not a
   * box average.
   */
  stretchblt(
    bm: Bitmap,
    x: number,
    y: number,
    w: number,
    h: number,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
  ): void {
    if (w === 0 || h === 0) return;
    const aw = Math.abs(w),
      ah = Math.abs(h);
    const average = aw < sw && ah < sh;
    // The source pixels that destination pixel i of d is made from, counted
    // from the source rectangle's edge, with their weights. `start` is where
    // that edge is in the image and `size` is the image's extent. An average
    // leaves out the pixels outside the image.
    const axis = (
      d: number,
      s: number,
      i: number,
      start: number,
      size: number,
    ): [number, number][] => {
      if (d >= s) return [[Math.floor((2 * i * s + s - 1) / (2 * d)), 1]];
      if (!average) return [[Math.floor((2 * i * s + s) / (2 * d)), 1]];
      const a0 = (i * s) / d,
        a1 = ((i + 1) * s) / d,
        out: [number, number][] = [];
      const last = Math.min(Math.ceil(a1), size - start);
      for (let k = Math.max(Math.floor(a0), -start); k < last; k++) {
        const wgt = Math.min(k + 1, a1) - Math.max(k, a0);
        if (wgt > 0) out.push([k, wgt]);
      }
      return out;
    };
    const [top, bottom] = stepsInside(h > 0 ? y : y - 1, Math.sign(h), this.s.height);
    const [left, right] = stepsInside(w > 0 ? x : x - 1, Math.sign(w), this.s.width);
    for (let j = Math.max(top, 0); j < Math.min(bottom, ah); j++) {
      const dy = h > 0 ? y + j : y - 1 - j;
      const ys = axis(ah, sh, j, sy, bm.height);
      for (let i = Math.max(left, 0); i < Math.min(right, aw); i++) {
        const dx = w > 0 ? x + i : x - 1 - i;
        const xs = axis(aw, sw, i, sx, bm.width);
        let R = 0,
          G = 0,
          B = 0,
          A = 0;
        for (const [yy0, wy] of ys) {
          const yy = sy + yy0;
          if (yy < 0 || yy >= bm.height) continue;
          for (const [xx0, wx] of xs) {
            const xx = sx + xx0;
            if (xx < 0 || xx >= bm.width) continue;
            const c = bitmapColour(bm, xx, yy, this.dc),
              wgt = wx * wy;
            R += (c & 0xff) * wgt;
            G += ((c >>> 8) & 0xff) * wgt;
            B += ((c >>> 16) & 0xff) * wgt;
            A += wgt;
          }
        }
        if (A > 0) {
          this.s.set(
            dx,
            dy,
            Math.round(R / A) | (Math.round(G / A) << 8) | (Math.round(B / A) << 16),
          );
        }
      }
    }
  }

  /**
   * BitBlt under a world transform (WindowTransformImage): each destination
   * pixel's integer point is mapped back and floored, with a small bias
   * towards smaller source coordinates when the transform is not all
   * integers. This gives GDI's pixels, apart from an occasional pixel of a
   * rotated image. The matrix must have an inverse. A transparent copy is as
   * in `bitblt`.
   * m = [eM11, eM12, eM21, eM22, eDx, eDy]: x' = m0 x + m2 y + m4, y' = m1 x + m3 y + m5.
   */
  transformBlt(
    bm: Bitmap,
    m: readonly [number, number, number, number, number, number],
    transparent: boolean,
  ): void {
    const [a, b, c, d, e, f] = m;
    const det = a * d - b * c;
    const corners = [
      [0, 0],
      [bm.width, 0],
      [0, bm.height],
      [bm.width, bm.height],
    ].map(([x, y]) => [a * x! + c * y! + e, b * x! + d * y! + f]);
    const minX = Math.floor(Math.min(...corners.map((p) => p[0]!))),
      maxX = Math.ceil(Math.max(...corners.map((p) => p[0]!)));
    const minY = Math.floor(Math.min(...corners.map((p) => p[1]!))),
      maxY = Math.ceil(Math.max(...corners.map((p) => p[1]!)));
    const dc = transparent ? newDeviceContext() : this.dc;
    const key = transparent ? transparentColor(bm) : -1;
    const bias = m.every((v) => Number.isInteger(v)) ? 0 : -0.01;
    for (let y = Math.max(minY - 1, 0); y < Math.min(maxY + 1, this.s.height); y++) {
      for (let x = Math.max(minX - 1, 0); x < Math.min(maxX + 1, this.s.width); x++) {
        const px = x - e,
          py = y - f;
        const sx = Math.floor((d * px - c * py) / det + bias),
          sy = Math.floor((-b * px + a * py) / det + bias);
        if (sx < 0 || sy < 0 || sx >= bm.width || sy >= bm.height) continue;
        const color = bitmapColour(bm, sx, sy, dc);
        if (color !== key) this.s.set(x, y, color);
      }
    }
  }
}
