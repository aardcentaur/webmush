// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Each drawing class on small cases checked by hand, and DrawEdge against
// the pixels Windows recorded.

import assert from "node:assert/strict";
import { test } from "node:test";
import { drawEdge } from "./edge.ts";
import { Gdi, newDeviceContext, type Pen } from "./gdi.ts";
import {
  colorref,
  ellipseQuadrant,
  floodSpans,
  linePixels,
  polygonSpans,
  Surface,
} from "./raster.ts";

/** A surface as rows of characters: "." background, "#" anything else. */
function picture(s: Surface, bg = 0): string[] {
  const rows: string[] = [];
  for (let y = 0; y < s.height; y++) {
    let r = "";
    for (let x = 0; x < s.width; x++) r += s.px[y * s.width + x] === bg ? "." : "#";
    rows.push(r);
  }
  return rows;
}

const pen = (over: Partial<Pen> = {}): Pen => ({
  colour: 0xffffff,
  style: 0,
  width: 1,
  geometric: false,
  cap: "round",
  join: "round",
  ...over,
});

test("colorref: plain, PALETTERGB, PALETTEINDEX, invalid", () => {
  assert.equal(colorref(0x123456), 0x123456);
  assert.equal(colorref(0x02123456), 0x123456);
  assert.equal(colorref(0x0100000d), 0x0000ff); // palette entry 13
  assert.equal(colorref(0x01ffffff), 0); // beyond the palette: black
  assert.equal(colorref(-1), 0);
});

test("lines: last pixel left out, ties towards the start", () => {
  assert.deepEqual(linePixels(0, 0, 4, 0), [0, 0, 1, 0, 2, 0, 3, 0]);
  assert.deepEqual(linePixels(0, 0, 4, 1), [0, 0, 1, 0, 2, 0, 3, 1]);
  assert.deepEqual(linePixels(4, 1, 0, 0), [4, 1, 3, 1, 2, 1, 1, 0]);
  assert.deepEqual(linePixels(2, 2, 2, 2), []);
});

test("cosmetic dotted pen runs 3 on, 3 off", () => {
  const s = new Surface(10, 1);
  new Gdi(s, { ...newDeviceContext(), bkOpaque: false }).stroke(
    [
      [0, 0],
      [10, 0],
    ],
    pen({ style: 2 }),
    false,
  );
  assert.deepEqual(picture(s), ["###...###."]);
});

test("rectangles: fill normalises, frame of zero width keeps its sides", () => {
  const s = new Surface(6, 4);
  const g = new Gdi(s, newDeviceContext());
  g.fillRect(4, 3, 1, 1, 1);
  assert.deepEqual(picture(s), ["......", ".###..", ".###..", "......"]);
  const t = new Surface(4, 4);
  new Gdi(t, newDeviceContext()).frameRect(1, 0, 1, 4, 1);
  assert.deepEqual(picture(t), ["....", "##..", "##..", "...."]);
});

test("polygon spans: a right triangle, both fill rules", () => {
  const tri = [
    [0, 0],
    [4, 0],
    [0, 4],
  ] as const;
  assert.deepEqual(polygonSpans([tri], "alternate"), [
    [0, 0, 4],
    [1, 0, 3],
    [2, 0, 2],
    [3, 0, 1],
  ]);
  assert.deepEqual(polygonSpans([tri], "winding"), polygonSpans([tri], "alternate"));
});

test("ellipse: a 5x5 circle's quadrant and outline", () => {
  assert.deepEqual(ellipseQuadrant(5, 5), [
    [4, 2],
    [4, 3],
    [3, 4],
    [2, 4],
  ]);
  const s = new Surface(5, 5);
  new Gdi(s, newDeviceContext()).shape("ellipse", [0, 0, 5, 5], pen(), { kind: "null" }, []);
  assert.deepEqual(picture(s), [".###.", "#...#", "#...#", "#...#", ".###."]);
});

test("rectangle with a solid brush: outline and inside", () => {
  const s = new Surface(5, 4);
  new Gdi(s, newDeviceContext()).shape(
    "rectangle",
    [0, 0, 5, 4],
    pen({ colour: 2 }),
    {
      kind: "solid",
      colour: 3,
    },
    [],
  );
  assert.deepEqual([...s.px], [2, 2, 2, 2, 2, 2, 3, 3, 3, 2, 2, 3, 3, 3, 2, 2, 2, 2, 2, 2]);
});

test("hatch brush: horizontal line on row 3, background transparent", () => {
  const s = new Surface(8, 8);
  const g = new Gdi(s, { ...newDeviceContext(), bkOpaque: false });
  g.polygon(
    [
      [0, 0],
      [8, 0],
      [8, 8],
      [0, 8],
    ],
    pen({ style: 5 }),
    {
      kind: "hatch",
      style: 2,
      colour: 1,
    },
    "alternate",
  );
  assert.deepEqual(picture(s)[3], "########");
  assert.deepEqual(picture(s)[2], "........");
});

test("flood fill: border and surface", () => {
  const s = new Surface(3, 3);
  s.set(1, 0, 5);
  s.set(1, 1, 5);
  s.set(1, 2, 5);
  assert.equal(floodSpans(s, 0, 0, 5, false)!.length, 3); // left column only
  assert.equal(floodSpans(s, 1, 0, 5, true)!.length, 3);
  assert.equal(floodSpans(s, 1, 0, 5, false), null);
});

test("gradient: 16.16 steps, truncated", () => {
  const s = new Surface(4, 1);
  new Gdi(s, newDeviceContext()).gradient(0, 0, 4, 1, 0x000000, 0x0000ff, 1);
  assert.deepEqual([...s.px], [0, 63, 127, 191]);
});

test("wide pen: a 3-pixel horizontal line with flat caps", () => {
  const s = new Surface(6, 5);
  new Gdi(s, newDeviceContext()).stroke(
    [
      [1, 2],
      [5, 2],
    ],
    pen({ width: 3, geometric: true, cap: "flat" }),
    false,
  );
  assert.deepEqual(picture(s), ["......", ".####.", ".####.", ".####.", "......"]);
});

// ---------------------------------------------------------------- DrawEdge

const L = 0xe3e3e3,
  H = 0xffffff,
  S = 0xa0a0a0,
  D = 0x696969,
  F = 0xf0f0f0;

function edgePixels(w: number, h: number, edge: number, flags: number): number[][] {
  const s = new Surface(w, h);
  drawEdge(s, 0, 0, w, h, edge, flags);
  return Array.from({ length: h }, (_, y) => [...s.px.subarray(y * w, y * w + w)]);
}

test("DrawEdge raised, BF_RECT: outer light/dark shadow, inner highlight/shadow", () => {
  assert.deepEqual(edgePixels(5, 5, 5, 0xf), [
    [L, L, L, L, D],
    [L, H, H, S, D],
    [L, H, 0, S, D],
    [L, S, S, S, D],
    [D, D, D, D, D],
  ]);
});

test("DrawEdge sunken, BF_LEFT|BF_TOP only: lines run to the far corner", () => {
  assert.deepEqual(edgePixels(4, 3, 10, 0x3), [
    [S, S, S, S],
    [S, D, D, D],
    [S, D, 0, 0],
  ]);
});

test("DrawEdge BF_MIDDLE fills with the face colour; BF_FLAT and BF_MONO rings", () => {
  assert.equal(edgePixels(5, 5, 5, 0x80f)[2]![2], F);
  assert.deepEqual(edgePixels(4, 4, 5, 0x400f)[1], [S, F, F, S]);
  assert.deepEqual(edgePixels(4, 4, 5, 0x800f)[1], [0x646464, H, H, 0x646464]);
});

test("DrawEdge BF_SOFT trades the top-left colours", () => {
  assert.deepEqual(edgePixels(4, 4, 5, 0x100f)[1], [H, L, S, D]);
});

test("DrawEdge diagonals: end top-left and end bottom-right", () => {
  assert.deepEqual(edgePixels(3, 3, 5, 0x13), [
    [L, H, 0],
    [0, L, H],
    [0, 0, L],
  ]);
  assert.deepEqual(edgePixels(3, 3, 5, 0x1c), [
    [D, 0, 0],
    [S, D, 0],
    [0, S, D],
  ]);
});
