// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Each drawing class on small cases checked by hand, and DrawEdge against
// the pixels Windows draws.

import assert from "node:assert/strict";
import { test } from "node:test";
import { drawEdge } from "./edge.ts";
import { Gdi, newDeviceContext, type Pen } from "./gdi.ts";
import {
  colorref,
  dashedWideStroke,
  ellipseQuadrant,
  floodSpans,
  GEOMETRIC_DASHES,
  linePixels,
  Mask,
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

test("colorref: plain, PALETTERGB, PALETTEINDEX, DIBINDEX, invalid", () => {
  assert.equal(colorref(0x123456), 0x123456);
  assert.equal(colorref(0x02123456), 0x123456);
  assert.equal(colorref(0x0100000d), 0x0000ff); // palette entry 13
  assert.equal(colorref(0x01ffffff), 0); // beyond the palette: black
  assert.equal(colorref(0x10ffffff), 0);
  assert.equal(colorref(0x80000000), 0);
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

/** What a geometric pen draws through `pts`, with flat caps and miter joins
 * unless `over` says otherwise. The background is opaque blue, which a
 * geometric pen must not paint. */
function stroked(
  width: number,
  height: number,
  pts: [number, number][],
  over: Partial<Pen>,
  closed = false,
): string[] {
  const s = new Surface(width, height);
  new Gdi(s, { ...newDeviceContext(), bkOpaque: true, bkColour: 0xff0000 }).stroke(
    pts,
    pen({ geometric: true, cap: "flat", join: "miter", ...over }),
    closed,
  );
  return s.px.includes(0xff0000) ? ["background painted"] : picture(s);
}

test("a one-pixel geometric pen draws dashes of 3, dots of 1 and gaps of 1", () => {
  const line = (style: number, cap: Pen["cap"] = "flat") =>
    stroked(
      26,
      1,
      [
        [1, 0],
        [25, 0],
      ],
      { style, cap },
    )[0];
  assert.equal(line(1), ".###.###.###.###.###.###..");
  assert.equal(line(2), ".#.#.#.#.#.#.#.#.#.#.#.#..");
  assert.equal(line(3), ".###.#.###.#.###.#.###.#..");
  assert.equal(line(4), ".###.#.#.###.#.#.###.#.#..");
  // the end cap makes no difference at this width
  assert.equal(line(2, "round"), line(2));
  assert.equal(line(1, "square"), line(1));
  // a diagonal counts one pixel per step
  assert.deepEqual(
    stroked(
      8,
      8,
      [
        [1, 1],
        [7, 7],
      ],
      { style: 2 },
    ),
    [
      "........",
      ".#......",
      "........",
      "...#....",
      "........",
      ".....#..",
      "........",
      "........",
    ],
  );
});

test("a wide geometric pen draws dashes of three widths, dots and gaps of one", () => {
  const line = (style: number, width: number) =>
    stroked(
      36,
      5,
      [
        [1, 2],
        [35, 2],
      ],
      { style, width },
    );
  assert.deepEqual(line(1, 2), [
    "....................................",
    ".######..######..######..######..##.",
    ".######..######..######..######..##.",
    "....................................",
    "....................................",
  ]);
  assert.deepEqual(line(2, 2)[1], ".##..##..##..##..##..##..##..##..##.");
  assert.deepEqual(line(3, 2)[1], ".######..##..######..##..######..##.");
  assert.deepEqual(line(4, 2)[1], ".######..##..##..######..##..##..##.");
  assert.deepEqual(line(1, 3), [
    "....................................",
    ".#########...#########...#########..",
    ".#########...#########...#########..",
    ".#########...#########...#########..",
    "....................................",
  ]);
  // drawn from the right, the pattern starts at the right
  assert.deepEqual(
    stroked(
      20,
      4,
      [
        [18, 2],
        [2, 2],
      ],
      { style: 1, width: 2 },
    ),
    [
      "....................",
      "....######..######..",
      "....######..######..",
      "....................",
    ],
  );
});

test("square and round caps go on every dash, and the pattern keeps its length", () => {
  const line = (style: number, cap: Pen["cap"]) =>
    stroked(
      34,
      7,
      [
        [1, 3],
        [33, 3],
      ],
      { style, width: 4, cap },
    );
  // a dot is a square of the pen's width, one every two widths
  assert.deepEqual(line(2, "square"), [
    "..................................",
    "###....####....####....####....###",
    "###....####....####....####....###",
    "###....####....####....####....###",
    "###....####....####....####....###",
    "..................................",
    "..................................",
  ]);
  // or a circle
  assert.deepEqual(line(2, "round"), [
    "..................................",
    "..................................",
    "###.....###.....###.....###.....##",
    "###....####....####....####....###",
    "###.....###.....###.....###.....##",
    "..................................",
    "..................................",
  ]);
  // with its caps a dash is 12 long, and a gap 4
  assert.equal(line(1, "square")[2], "###########....############....###");
  assert.equal(line(1, "flat")[2], ".############....############.....");
});

test("the pattern continues round a corner", () => {
  // 6 along and 9 down, so a dash ends at the corner and the gap goes round it
  assert.deepEqual(
    stroked(
      10,
      12,
      [
        [1, 2],
        [7, 2],
        [7, 11],
      ],
      { style: 1, width: 2 },
    ),
    [
      "..........",
      ".######...",
      ".######...",
      "..........",
      "......##..",
      "......##..",
      "......##..",
      "......##..",
      "......##..",
      "......##..",
      "..........",
      "..........",
    ],
  );
  assert.deepEqual(
    stroked(
      10,
      12,
      [
        [1, 2],
        [7, 2],
        [7, 11],
      ],
      { style: 2, width: 2 },
    ),
    [
      "..........",
      ".##..##...",
      ".##..##...",
      "..........",
      "......##..",
      "......##..",
      "..........",
      "..........",
      "......##..",
      "......##..",
      "..........",
      "..........",
    ],
  );
});

test("on a closed figure the dash that ends the outline joins the one that began it", () => {
  // the 7 by 7 outline is 28 long and ends 4 into a dash, which joins the
  // first dash at the start corner
  const square: [number, number][] = [
    [3, 3],
    [10, 3],
    [10, 10],
    [3, 10],
  ];
  assert.deepEqual(stroked(13, 13, square, { style: 1, width: 2 }, true), [
    ".............",
    ".............",
    "..#######....",
    "..#######....",
    "..##.....##..",
    "..##.....##..",
    "..##.....##..",
    ".........##..",
    ".........##..",
    "..######.##..",
    "..######.....",
    ".............",
    ".............",
  ]);
  // an outline one dash long is drawn open at its start corner
  const small: [number, number][] = [
    [3, 3],
    [6, 3],
    [6, 6],
    [3, 6],
  ];
  assert.deepEqual(stroked(10, 9, small, { style: 1, width: 4 }, true), [
    "..........",
    "...#####..",
    "...#####..",
    ".#######..",
    ".#######..",
    ".#######..",
    ".#######..",
    ".#######..",
    "..........",
  ]);
});

test("a dashed line far longer than the surface keeps its pattern where it shows", () => {
  const far = 2147483647;
  const row = (width: number, style: number, x0: number, x1: number) =>
    stroked(
      24,
      3,
      [
        [x0, 1],
        [x1, 1],
      ],
      { style, width },
    )[1]!;
  // column x is x + far along the line
  const expected = (period: number, on: number, from: number) =>
    Array.from({ length: 24 }, (_, x) =>
      (((x - from) % period) + period) % period < on ? "#" : ".",
    ).join("");
  assert.equal(row(2, 1, -far, far), expected(8, 6, -far));
  assert.equal(row(1, 1, -far, far), expected(4, 3, -far));
  assert.equal(row(1, 2, -far, far), expected(2, 1, -far));
  // drawn from the right, pixel x is step far - x
  const leftwards = (period: number, on: number) =>
    Array.from({ length: 24 }, (_, x) => ((far - x) % period < on ? "#" : ".")).join("");
  assert.equal(row(1, 1, far, -far), leftwards(4, 3));
  // a cosmetic pen too
  const s = new Surface(24, 1);
  new Gdi(s, { ...newDeviceContext(), bkOpaque: false }).stroke(
    [
      [-far, 0],
      [far, 0],
    ],
    pen({ style: 2 }),
    false,
  );
  assert.equal(picture(s)[0], expected(6, 3, -far));
});

test("skipping the part that cannot show changes no pixel", () => {
  let seed = 7;
  const next = (n: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
  const caps = ["round", "square", "flat"] as const;
  const joins = ["round", "bevel", "miter"] as const;
  for (let i = 0; i < 150; i++) {
    const count = 2 + next(3);
    const pts: [number, number][] = [];
    for (let k = 0; k < count; k++) {
      // every other point is opposite the one before, so the line crosses
      // the small mask
      const before = pts[k - 1];
      if (k % 2 === 1 && before) pts.push([next(24) - before[0], next(24) - before[1]]);
      else pts.push([next(900) - 450, next(900) - 450]);
    }
    const width = 2 + next(4);
    const style = 1 + next(4);
    const closed = next(3) === 0;
    const cap = caps[next(3)]!,
      join = joins[next(3)]!;
    // the large mask holds every point, with the origin at (500, 500)
    const small = new Mask(24, 24);
    dashedWideStroke(small, pts, closed, width, cap, join, GEOMETRIC_DASHES.get(style)!);
    const large = new Mask(1000, 1000);
    dashedWideStroke(
      large,
      pts.map(([x, y]) => [x + 500, y + 500] as [number, number]),
      closed,
      width,
      cap,
      join,
      GEOMETRIC_DASHES.get(style)!,
    );
    for (let y = 0; y < 24; y++) {
      for (let x = 0; x < 24; x++) {
        assert.equal(small.m[y * 24 + x], large.m[(y + 500) * 1000 + x + 500], `case ${i}`);
      }
    }
  }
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

test("ellipse: a corner size of zero or less gives no points", () => {
  for (const [ew, eh] of [
    [0, 0],
    [0, 3],
    [3, 0],
    [-1, 3],
    [3, -1],
  ] as const) {
    assert.deepEqual(Gdi.roundRectPoints(0, 0, 8, 8, ew, eh), [], `${ew} x ${eh}`);
  }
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
