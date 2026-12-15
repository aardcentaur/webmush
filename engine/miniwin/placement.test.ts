// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Placement against values worked out by hand from MUSHclient's
// Calculate_MiniWindow_Rectangles and Blit_Bitmap (mushview.cpp): every
// position mode at several output sizes, the walls shared among centred
// windows, windows hidden for lack of room, absolute placement, the
// draw-underneath group, drawing order, and the text rectangle
// (GetTextRectangle).

import assert from "node:assert/strict";
import { test } from "node:test";
import { Miniwindows } from "./engine.ts";
import { type LayoutInput, layoutWindows, resolveTextRectangle } from "./placement.ts";

const R = (left: number, top: number, right: number, bottom: number) => ({
  left,
  top,
  right,
  bottom,
});

let n = 0;
function win(position: number, width: number, height: number, extra: Partial<LayoutInput> = {}) {
  return {
    name: extra.name ?? `w${n++}`,
    left: 0,
    top: 0,
    width,
    height,
    position,
    flags: 0,
    show: true,
    rect: R(0, 0, 0, 0),
    ...extra,
  };
}
const one = (w: LayoutInput, width: number, height: number) =>
  layoutWindows([w], { width, height }).get(w.name)!;

test("corners (4, 6, 8, 10) at three output sizes", () => {
  // case 4: CRect(0, 0, w, h); 6: (cr - w, 0); 8: (cr - w, cb - h); 10: (0, cb - h)
  for (const [cw, ch] of [
    [800, 600],
    [1024, 768],
    [300, 200],
  ] as const) {
    assert.deepEqual(one(win(4, 100, 50), cw, ch).rect, R(0, 0, 100, 50));
    assert.deepEqual(one(win(6, 100, 50), cw, ch).rect, R(cw - 100, 0, cw, 50));
    assert.deepEqual(one(win(8, 100, 50), cw, ch).rect, R(cw - 100, ch - 50, cw, ch));
    assert.deepEqual(one(win(10, 100, 50), cw, ch).rect, R(0, ch - 50, 100, ch));
  }
});

test("centre all (12): C division, truncated towards zero", () => {
  // (800 - 101) / 2 = 349, (600 - 51) / 2 = 274
  assert.deepEqual(one(win(12, 101, 51), 800, 600).rect, R(349, 274, 450, 325));
  // (1024 - 101) / 2 = 461, (768 - 51) / 2 = 358
  assert.deepEqual(one(win(12, 101, 51), 1024, 768).rect, R(461, 358, 562, 409));
  // larger than the area: (800 - 901) / 2 = -50 (not -51), (600 - 701) / 2 = -50
  assert.deepEqual(one(win(12, 901, 701), 800, 600).rect, R(-50, -50, 851, 651));
});

test("centred on a wall (5, 7, 9, 11), alone", () => {
  // gap = (room - size) / 2; top: (800 - 100) / 2 = 350
  assert.deepEqual(one(win(5, 100, 50), 800, 600).rect, R(350, 0, 450, 50));
  // right: (600 - 100) / 2 = 250, x = 800 - 50
  assert.deepEqual(one(win(7, 50, 100), 800, 600).rect, R(750, 250, 800, 350));
  // bottom: x 350, y 600 - 50
  assert.deepEqual(one(win(9, 100, 50), 800, 600).rect, R(350, 550, 450, 600));
  // left: (600 - 100) / 2 = 250
  assert.deepEqual(one(win(11, 50, 100), 800, 600).rect, R(0, 250, 50, 350));
  // at 1024 x 768: top (1024 - 100) / 2 = 462; left (768 - 100) / 2 = 334
  assert.deepEqual(one(win(5, 100, 50), 1024, 768).rect, R(462, 0, 562, 50));
  assert.deepEqual(one(win(11, 50, 100), 1024, 768).rect, R(0, 334, 50, 434));
});

test("a wall's room is what the corners leave; several windows share it", () => {
  const tl = win(4, 100, 30, { name: "tl" });
  const tr = win(6, 200, 30, { name: "tr" });
  const a = win(5, 100, 20, { name: "a" });
  const b = win(5, 60, 20, { name: "b" });
  const out = layoutWindows([a, b, tl, tr], { width: 800, height: 600 });
  // room = 600 - 100 = 500; widths 160; gap = 340 / 3 = 113
  assert.deepEqual(out.get("a")!.rect, R(213, 0, 313, 20));
  assert.deepEqual(out.get("b")!.rect, R(426, 0, 486, 20));
  // the right wall starts below the top-right window (its bottom, 30):
  // room = 600 - 30 = 570; gap = (570 - 100) / 2 = 235; y = 30 + 235
  const r = win(7, 40, 100, { name: "r" });
  const out2 = layoutWindows([r, tr], { width: 800, height: 600 });
  assert.deepEqual(out2.get("r")!.rect, R(760, 265, 800, 365));
});

test("windows that do not fit are hidden for now, the last ones first", () => {
  const ws = ["a", "b", "c"].map((name) => win(9, 120, 20, { name }));
  const out = layoutWindows(ws, { width: 300, height: 200 });
  // 360 > 300: c goes (240 left); gap = (300 - 240) / 3 = 20
  assert.deepEqual(out.get("a")!.rect, R(20, 180, 140, 200));
  assert.deepEqual(out.get("b")!.rect, R(160, 180, 280, 200));
  assert.equal(out.get("c")!.tempHide, true);
  assert.equal(out.get("c")!.visible, false);
  // c keeps the rectangle it had (Calculate does not place it)
  assert.deepEqual(out.get("c")!.rect, R(0, 0, 0, 0));
  // wider: all three fit; gap = (400 - 360) / 4 = 10
  const wide = layoutWindows(ws, { width: 400, height: 200 });
  assert.deepEqual(wide.get("c")!.rect, R(270, 180, 390, 200));
  assert.equal(wide.get("c")!.tempHide, false);
});

test("stretch modes (0..3) are drawn at their own size at 0, 0; tile (13) fills from 0, 0", () => {
  for (const p of [0, 1, 2, 3]) {
    const r = one(win(p, 120, 80), 800, 600);
    assert.deepEqual(r.rect, R(0, 0, 120, 80));
    assert.deepEqual(r.placement, { left: 0, top: 0, width: 120, height: 80, fit: "none" });
  }
  const t = one(win(13, 32, 32), 800, 600);
  assert.deepEqual(t.rect, R(0, 0, 800, 600));
  assert.deepEqual(t.placement, { left: 0, top: 0, width: 800, height: 600, fit: "tile" });
});

test("absolute location wins over the position mode", () => {
  const r = one(win(12, 30, 40, { flags: 2, left: 10, top: 20 }), 800, 600);
  assert.deepEqual(r.rect, R(10, 20, 40, 60));
  assert.deepEqual(r.placement, { left: 10, top: 20, width: 30, height: 40, fit: "none" });
});

test("a window with no width is not drawn: it keeps Calculate's (left, top, width, height)", () => {
  assert.deepEqual(one(win(8, 0, 50), 800, 600).rect, R(800, 550, 0, 50));
});

test("the draw-underneath group is laid out apart from the rest", () => {
  const under = win(4, 300, 20, { name: "under", flags: 1 });
  const top = win(5, 100, 20, { name: "top" });
  const out = layoutWindows([under, top], { width: 800, height: 600 });
  // the top-left window underneath does not take room from the top wall above the text
  assert.deepEqual(out.get("top")!.rect, R(350, 0, 450, 20));
  // a centred underneath window without room: hidden while drawn, but the
  // flag reads false after the paint (cleared for the second group)
  const big = ["x", "y"].map((name) => win(5, 500, 20, { name, flags: 1 }));
  const o2 = layoutWindows(big, { width: 800, height: 600 });
  assert.equal(o2.get("y")!.visible, false);
  assert.equal(o2.get("y")!.tempHide, false);
});

test("hidden windows are not placed and keep their rectangle", () => {
  const w = win(12, 10, 10, { show: false, rect: R(1, 2, 3, 4) });
  assert.deepEqual(one(w, 800, 600).rect, R(1, 2, 3, 4));
  assert.equal(one(w, 800, 600).visible, false);
});

test("drawing order: z-order, then name in byte order", () => {
  const m = new Miniwindows();
  for (const name of ["b", "a", "z", "c", "B"]) m.WindowCreate(name, 0, 0, 1, 1, 12, 0, 0);
  m.WindowSetZOrder("z", -1);
  m.WindowSetZOrder("c", 5);
  assert.deepEqual(m.zOrder(), ["z", "B", "a", "b", "c"]);
});

test("WindowInfo 6 and 10..13 read the last layout", () => {
  const m = new Miniwindows();
  m.WindowCreate("w", 0, 0, 100, 50, 8, 0, 0);
  m.WindowShow("w", true);
  assert.deepEqual(
    [10, 11, 12, 13].map((i) => m.WindowInfo("w", i)),
    [0, 0, 0, 0],
  );
  m.layout({ width: 640, height: 480 });
  assert.deepEqual(
    [10, 11, 12, 13].map((i) => m.WindowInfo("w", i)),
    [540, 430, 640, 480],
  );
  assert.equal(m.WindowInfo("w", 6), false);
});

test("the text rectangle: none, edges counted from the right and bottom, at least 20 wide", () => {
  const t = {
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
  assert.deepEqual(resolveTextRectangle(t, { width: 800, height: 600 }), R(0, 0, 800, 600));
  const s = { ...t, left: 10, top: 20, right: -30, bottom: -40 };
  assert.deepEqual(resolveTextRectangle(s, { width: 800, height: 600 }), R(10, 20, 770, 560));
  assert.deepEqual(resolveTextRectangle(s, { width: 1024, height: 768 }), R(10, 20, 994, 728));
  // 40 - 30 = 10 < 10 + 20: kept at 30; 40 - 40 = 0 < 20 + 20: 40
  assert.deepEqual(resolveTextRectangle(s, { width: 40, height: 40 }), R(10, 20, 30, 40));
  const fixed = { ...t, left: 5, top: 5, right: 300, bottom: 200 };
  assert.deepEqual(resolveTextRectangle(fixed, { width: 800, height: 600 }), R(5, 5, 300, 200));
});
