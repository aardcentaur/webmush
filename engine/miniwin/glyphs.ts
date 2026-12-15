// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Glyph sources: where a character's shape comes from. The
// engine places every character itself, from the font tables; a glyph
// source only draws one character into a small coverage buffer.
//
// Two are here:
//  - OutlineGlyphSource: the test stand-in. It fills the TrueType outline
//    from the font file, smoothed from 4 x 4 samples per pixel, without
//    hinting: the right size and place, not Windows' (ClearType) shape, nor
//    exactly a browser's. Pure TypeScript,
//    so it runs in Node; the compatibility adapter and the tests use it.
//  - BoxGlyphSource: a solid box per character, for tests that need no file.
// The browser's source, which draws with OffscreenCanvas, is in
// canvas-glyphs.ts.

import type { GlyphFont, GlyphImage, GlyphSource } from "../api/miniwin.ts";
import { FontFile } from "./fontfile.ts";
import { type Point, polygonSpans } from "./raster.ts";

/** Fills a glyph's TrueType outline (nonzero winding), smoothed. */
export class OutlineGlyphSource implements GlyphSource {
  readonly #files = new WeakMap<Uint8Array, Map<number, FontFile>>();

  #file(font: GlyphFont): FontFile | null {
    if (!font.file) return null;
    let byFace = this.#files.get(font.file);
    if (!byFace) {
      byFace = new Map();
      this.#files.set(font.file, byFace);
    }
    let f = byFace.get(font.faceIndex);
    if (!f) {
      f = new FontFile(font.file, font.faceIndex);
      byFace.set(font.faceIndex, f);
    }
    return f;
  }

  draw(font: GlyphFont, unit: number): GlyphImage | null {
    const file = this.#file(font);
    if (!file) return null;
    const outline = file.outline(file.glyphFor(unit));
    if (!outline || !outline.contours.length) return null;
    const s = font.ppem / file.unitsPerEm;
    // synthetic italic: a shear about the baseline (GDI's slant is not
    // modelled exactly)
    const shear = font.syntheticItalic ? 0.2 : 0;
    const polys: Point[][] = outline.contours
      .map((c) => flatten(c))
      .map((pts) => pts.map(([x, y]) => [x * s + y * s * shear, font.ascent - y * s] as const));
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const p of polys) {
      for (const [x, y] of p) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
    }
    const left = Math.floor(x0),
      top = Math.floor(y0);
    const extra = font.syntheticBold ? 1 : 0;
    const width = Math.ceil(x1) - left + 1 + extra,
      height = Math.ceil(y1) - top + 1;
    // coverage from 4 x 4 samples per pixel (smoothed, as a browser draws;
    // a stroke thinner than a pixel still shows)
    const N = 4;
    const fine = polys.map((p) => p.map(([x, y]) => [(x - left) * N, (y - top) * N] as const));
    const counts = new Uint16Array(width * height);
    for (const [y, a, b] of polygonSpans(fine, "winding", 0.5, 0.5)) {
      const row = Math.floor(y / N);
      if (row < 0 || row >= height) continue;
      for (let x = a; x < b + extra * N; x++) {
        const col = Math.floor(x / N);
        if (col >= 0 && col < width) counts[row * width + col]!++;
      }
    }
    const alpha = new Uint8Array(width * height);
    for (let i = 0; i < alpha.length; i++) {
      alpha[i] = Math.min(255, Math.round((counts[i]! * 255) / (N * N)));
    }
    return { left, top, width, height, alpha };
  }
}

/** A TrueType contour (quadratic B-spline) as line segments. */
function flatten(c: readonly { x: number; y: number; on: boolean }[]): [number, number][] {
  const n = c.length;
  if (n === 0) return [];
  // start at an on-curve point, or the midpoint of the first two off-curve points
  let startIdx = c.findIndex((p) => p.on);
  let start: { x: number; y: number };
  if (startIdx < 0) {
    start = { x: (c[0]!.x + c[1 % n]!.x) / 2, y: (c[0]!.y + c[1 % n]!.y) / 2 };
    startIdx = 0;
  } else start = c[startIdx]!;
  const out: [number, number][] = [[start.x, start.y]];
  let prev = start;
  let ctrl: { x: number; y: number } | null = null;
  const quad = (
    p0: { x: number; y: number },
    p1: { x: number; y: number },
    p2: { x: number; y: number },
  ): void => {
    for (let k = 1; k <= 8; k++) {
      const t = k / 8,
        u = 1 - t;
      out.push([
        u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
        u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
      ]);
    }
  };
  // the points after the start, then the start again to close the contour;
  // when every point is off the curve the start lies between c[0] and c[1],
  // so c[0] is the last control point
  const allOff = !c.some((p) => p.on);
  const seq = [];
  for (let k = 1; k < n; k++) seq.push(c[(startIdx + k) % n]!);
  if (allOff) seq.push(c[0]!);
  seq.push({ ...start, on: true });
  for (const p of seq) {
    const pt = p;
    if (!p.on) {
      if (ctrl) {
        const mid = { x: (ctrl.x + p.x) / 2, y: (ctrl.y + p.y) / 2 };
        quad(prev, ctrl, mid);
        prev = mid;
      }
      ctrl = p;
      continue;
    }
    if (ctrl) quad(prev, ctrl, pt);
    else out.push([pt.x, pt.y]);
    prev = pt;
    ctrl = null;
  }
  return out;
}

/** A solid box for every character: the advance's width is not known here,
 * so the box is half an em wide and the ascent high. For tests only. */
export class BoxGlyphSource implements GlyphSource {
  draw(font: GlyphFont, unit: number): GlyphImage | null {
    if (unit === 0x20) return null;
    const width = Math.max(1, Math.round(font.ppem / 2) - 1),
      height = Math.max(1, font.ascent);
    return { left: 0, top: 0, width, height, alpha: new Uint8Array(width * height).fill(255) };
  }
}
