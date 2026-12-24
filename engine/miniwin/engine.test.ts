// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The engine's Window* methods on small cases: return codes, MUSHclient's
// coordinate rules, hotspots, images, text placement, the "changed"
// notification and the pixel read-out.

import assert from "node:assert/strict";
import { test } from "node:test";
import { E, Miniwindows } from "./engine.ts";
import { BoxGlyphSource, OutlineGlyphSource } from "./glyphs.ts";
import { loadVmHost } from "../vm-host/host.ts";
import { bitmapFromImage, encodeBmp, encodePng } from "./images.ts";
import { fontFilesOf, fs } from "./node-support.test.ts";

const host = await loadVmHost();

test("windows: create, errors, info, delete", () => {
  const m = new Miniwindows({ now: () => 1234, currentPlugin: () => "abc" });
  assert.equal(m.WindowCreate("", 0, 0, 5, 5, 12, 0, 0), E.eNoNameSpecified);
  assert.equal(m.WindowCreate("w", 0, 0, -1, 5, 12, 0, 0), E.eBadParameter);
  assert.equal(m.WindowCreate("w", 3, 4, 10, 8, 12, 0, 0x0000ff), E.eOK);
  assert.deepEqual(
    [1, 2, 3, 4, 5, 7, 9, 21, 23].map((i) => m.WindowInfo("w", i)),
    [3, 4, 10, 8, false, 12, 255, 1234, "abc"],
  );
  assert.equal(m.WindowInfo("w", 99), null);
  assert.equal(m.WindowInfo("nope", 1), null);
  assert.equal(m.WindowGetPixel("w", 0, 0), 0x0000ff);
  assert.equal(m.WindowGetPixel("w", 10, 0), -1);
  assert.equal(m.WindowGetPixel("nope", 0, 0), -2);
  assert.equal(m.WindowRectOp("nope", 2, 0, 0, 1, 1, 0), E.eNoSuchWindow);
  assert.equal(m.WindowRectOp("w", 9, 0, 0, 1, 1, 0), E.eUnknownOption);
  assert.equal(m.WindowDelete("w"), E.eOK);
  assert.equal(m.WindowDelete("w"), E.eNoSuchWindow);
});

test("a right or bottom of zero or less counts from the edge", () => {
  const m = new Miniwindows();
  m.WindowCreate("w", 0, 0, 6, 4, 12, 0, 0);
  m.WindowRectOp("w", 2, 1, 1, -1, 0, 0xffffff);
  const s = m.surface("w")!;
  assert.equal(s.get(4, 3), 0xffffff);
  assert.equal(s.get(5, 3), 0);
});

/** Every function that takes a color number, and the color it draws. */
const PAINTERS: [string, (m: Miniwindows, color: number) => void][] = [
  ["create", (m, c) => m.WindowCreate("w", 0, 0, 12, 12, 12, 0, c)],
  ["resize", (m, c) => (m.WindowResize("w", 2, 2, 0), m.WindowResize("w", 12, 12, c))],
  ["set pixel", (m, c) => m.WindowSetPixel("w", 5, 5, c)],
  ["fill", (m, c) => m.WindowRectOp("w", 2, 0, 0, 12, 12, c)],
  ["frame", (m, c) => m.WindowRectOp("w", 1, 5, 5, 12, 12, c)],
  ["3D frame", (m, c) => m.WindowRectOp("w", 4, 5, 5, 12, 12, c, c)],
  ["flood fill", (m, c) => m.WindowRectOp("w", 7, 5, 5, 0, 0, 0x604020, c)],
  ["line", (m, c) => m.WindowLine("w", 0, 5, 12, 5, c, 0, 1)],
  ["brush", (m, c) => m.WindowCircleOp("w", 2, 0, 0, 12, 12, 0, 5, 1, c, 0)],
  ["polygon", (m, c) => m.WindowPolygon("w", "0,0,12,0,12,12,0,12", 0, 5, 1, c, 0, true)],
];

/** The pixel at 5, 5 after a painter has drawn with a color number. */
function painted(paint: (m: Miniwindows, color: number) => void, color: number): number {
  const m = new Miniwindows();
  m.WindowCreate("w", 0, 0, 12, 12, 12, 0, 0x604020);
  paint(m, color);
  return m.WindowGetPixel("w", 5, 5);
}

test("a color number's top byte chooses the palette or the low three bytes", () => {
  const cases: [number, number][] = [
    [0x00123456, 0x123456],
    [0x02123456, 0x123456],
    [0x04123456, 0x123456],
    [0x10123456, 0x123456],
    // An odd top byte picks a palette entry, black past the last one.
    [0x01000009, 0xf0caa6],
    [0x03000009, 0xf0caa6],
    [0x7f000009, 0xf0caa6],
    [0x03000013, 0xffffff],
    [0x03000014, 0],
    [0x7f123456, 0],
    [0x10ffffff, 0],
    [-1, 0],
    [-2, 0],
  ];
  for (const [name, paint] of PAINTERS) {
    for (const [color, want] of cases) {
      assert.equal(painted(paint, color), want, `${name} with ${color}`);
    }
  }
});

test("a color number outside the 32-bit range is black", () => {
  const texture = (m: Miniwindows, c: number) => m.WindowGradient("w", 4, 0, 12, 12, c, 0, 3);
  const gradient = (m: Miniwindows, c: number) => m.WindowGradient("w", 0, 0, 12, 12, c, c, 1);
  // The texture's pixel at 5, 5 multiplies the color by 7.
  assert.equal(painted(texture, 0x01), 7);
  for (const [name, paint] of [
    ...PAINTERS,
    ["texture", texture] as const,
    ["gradient", gradient] as const,
  ]) {
    assert.equal(painted(paint, 255.7), name === "texture" ? 0xf9 : 0xff, `${name} with 255.7`);
    for (const color of [2 ** 31 + 255, 2 ** 32 - 1, 2 ** 32 + 255, 2 ** 32 + 0xff00, 1e15]) {
      assert.equal(painted(paint, color), 0, `${name} with ${color}`);
    }
  }
});

test("a number outside the 32-bit range is the lowest 32-bit number", () => {
  const m = new Miniwindows();
  m.WindowCreate("w", 0, 0, 12, 12, 12, 0, 0);
  for (const n of [2 ** 32 + 5, 2 ** 31, -(2 ** 31) - 1, 1e15, Infinity, Number.NaN]) {
    assert.equal(m.WindowPosition("w", n, 7.9, 12, 0), E.eOK);
    assert.equal(m.WindowInfo("w", 1), -(2 ** 31), `left ${n}`);
    assert.equal(m.WindowInfo("w", 2), 7);
    assert.equal(m.WindowCreate("v", 0, 0, n, 12, 12, 0, 0), E.eBadParameter, `width ${n}`);
  }
  // A 16-bit argument takes the low 16 bits, which are 0.
  assert.equal(m.WindowRectOp("w", 2 ** 32 + 2, 0, 0, 12, 12, 0xffffff), E.eUnknownOption);
  assert.equal(m.WindowGetPixel("w", 5, 5), 0);
});

test("WindowGradient takes the low three bytes of a color number", () => {
  for (const mode of [1, 2]) {
    for (const top of [0x00, 0x01, 0x02, 0x03, 0x04, 0x10, 0x7f]) {
      for (const low of [0x000009, 0x123456, 0xffffff]) {
        const color = top * 0x1000000 + low;
        const paint = (m: Miniwindows) => m.WindowGradient("w", 0, 0, 12, 12, color, color, mode);
        assert.equal(painted(paint, color), low, `mode ${mode} with ${color}`);
      }
    }
  }
});

test("only the brush color -1 leaves a hatch's gaps alone", () => {
  // Hatch 2 is horizontal lines, and pixel 5, 5 is between two of them.
  const hatch = (m: Miniwindows, c: number) =>
    m.WindowCircleOp("w", 2, 0, 0, 12, 12, 0xffffff, 5, 1, c, 2);
  assert.equal(painted(hatch, -1), 0x604020);
  assert.equal(painted(hatch, 2 ** 32 - 1), 0);
});

test("DrawEdge's arguments are checked as MUSHclient checks them", () => {
  const m = new Miniwindows();
  m.WindowCreate("w", 0, 0, 6, 4, 12, 0, 0);
  assert.equal(m.WindowRectOp("w", 5, 0, 0, 6, 4, 7, 15), E.eBadParameter);
  assert.equal(m.WindowRectOp("w", 5, 0, 0, 6, 4, 5, 0x20), E.eBadParameter);
  assert.equal(m.WindowRectOp("w", 5, 0, 0, 6, 4, 5, 0x80f), E.eOK);
});

test("pens, brushes and points are validated", () => {
  const m = new Miniwindows();
  m.WindowCreate("w", 0, 0, 20, 20, 12, 0, 0);
  // a dashed pen wider than 1 needs a cap or join flag
  assert.equal(m.WindowLine("w", 0, 0, 5, 5, 0xff, 1, 2), E.ePenStyleNotValid);
  assert.equal(m.WindowLine("w", 0, 0, 5, 5, 0xff, 4, 3), E.ePenStyleNotValid);
  assert.equal(m.WindowLine("w", 0, 0, 5, 5, 0xff, 0x201, 2), E.eOK);
  assert.equal(m.WindowLine("w", 0, 0, 5, 5, 0xff, 0x102, 5), E.eOK);
  assert.equal(m.WindowLine("w", 0, 0, 5, 5, 0xff, 0x1003, 2), E.eOK);
  assert.equal(m.WindowLine("w", 0, 0, 5, 5, 0xff, 0x2204, 9), E.eOK);
  assert.equal(m.WindowLine("w", 0, 0, 5, 5, 0xff, 0x301, 2), E.ePenStyleNotValid);
  assert.equal(m.WindowLine("w", 0, 0, 5, 5, 0xff, 0x3001, 2), E.ePenStyleNotValid);
  assert.equal(m.WindowLine("w", 0, 0, 5, 5, 0xff, 0x207, 2), E.ePenStyleNotValid);
  assert.equal(m.WindowArc("w", 0, 0, 9, 9, 0, 5, 9, 5, 0xff, 0x202, 2), E.eOK);
  assert.equal(m.WindowBezier("w", "0,0,1,5,5,9,9,9", 0xff, 0x202, 2), E.eOK);
  assert.equal(m.WindowCircleOp("w", 2, 1, 1, 9, 9, 0xff, 0x202, 2, 0, 1), E.eOK);
  assert.equal(m.WindowPolygon("w", "1,1,9,1,9,9", 0xff, 0x202, 2, 0, 1, true), E.eOK);
  assert.equal(m.WindowPolygon("w", "1,1,9,1,9,9", 0xff, 2, 2, 0, 1, true), E.ePenStyleNotValid);
  assert.equal(m.WindowCircleOp("w", 1, 0, 0, 5, 5, 0xff, 0, 1, 0, 13), E.eBrushStyleNotValid);
  assert.equal(m.WindowPolygon("w", "1,2,3", 0xff, 0, 1, 0, 1), E.eInvalidNumberOfPoints);
  assert.equal(m.WindowPolygon("w", "1,2,x,4", 0xff, 0, 1, 0, 1), E.eInvalidPoint);
  assert.equal(m.WindowPolygon("w", " 1, 2 , 5,2, 5,5 ", 0xff, 0, 1, 0, 1, true), E.eOK);
  assert.equal(m.WindowBezier("w", "0,0,1,1,2,2", 0xff, 0, 1), E.eInvalidNumberOfPoints);
});

test("a shape whose box is empty draws nothing and succeeds", () => {
  const BG = 0x203040;
  const m = new Miniwindows();
  m.WindowCreate("w", 0, 0, 20, 20, 12, 0, BG);
  m.WindowCreate("s", 0, 0, 8, 8, 12, 0, 0xffffff);
  m.WindowImageFromWindow("w", "i", "s");
  const circle = (action: number, width: number, height: number, style: number, pen: number) =>
    m.WindowCircleOp("w", action, 5, 5, 5 + width, 5 + height, 0xff, style, pen, 0xff00, 0);
  const image = (width: number, height: number, style: number, pen: number) =>
    m.WindowImageOp("w", 1, 5, 5, 5 + width, 5 + height, 0xff, style, pen, 0, "i");
  const cases: [string, () => number][] = [
    // With no pen the filled figure is one pixel smaller.
    ["ellipse 1x2 with no pen", () => circle(1, 1, 2, 5, 1)],
    ["ellipse 1x6 with no pen", () => circle(1, 1, 6, 5, 1)],
    ["ellipse 2x1 with no pen", () => circle(1, 2, 1, 5, 1)],
    ["ellipse 5x1 with no pen", () => circle(1, 5, 1, 5, 1)],
    // An inside-frame pen is wider than the box.
    ["ellipse 3x3, pen 5", () => circle(1, 3, 3, 6, 5)],
    ["ellipse 1x4, pen 2", () => circle(1, 1, 4, 6, 2)],
    ["ellipse 3x1, pen 3", () => circle(1, 3, 1, 6, 3)],
    ["ellipse 3x3, pen 5 with a square cap", () => circle(1, 3, 3, 0x106, 5)],
    ["chord 1x4, pen 2", () => circle(4, 1, 4, 6, 2)],
    ["chord 3x3, pen 5", () => circle(4, 3, 3, 6, 5)],
    ["chord 6x2, pen 5", () => circle(4, 6, 2, 6, 5)],
    ["pie 1x4, pen 2", () => circle(5, 1, 4, 6, 2)],
    ["pie 3x3, pen 4", () => circle(5, 3, 3, 6, 4)],
    ["pie 3x3, pen 5", () => circle(5, 3, 3, 6, 5)],
    ["pie 6x2, pen 5", () => circle(5, 6, 2, 6, 5)],
    ["image ellipse 3x3, pen 5", () => image(3, 3, 6, 5)],
    ["image ellipse 1x4, pen 2", () => image(1, 4, 6, 2)],
  ];
  const before = m.pixels("w")!.rgba.slice();
  for (const [name, draw] of cases) {
    assert.equal(draw(), E.eOK, name);
    assert.deepEqual(m.pixels("w")!.rgba, before, name);
  }
});

test("hotspots: add, info, move, plugin check, delete", () => {
  let plugin = "p1";
  const m = new Miniwindows({ currentPlugin: () => plugin });
  m.WindowCreate("w", 0, 0, 64, 48, 12, 0, 0);
  assert.equal(
    m.WindowAddHotspot("w", "a", 10, 10, -10, -10, "", "", "", "", "", "tip", 1, 0),
    E.eOK,
  );
  assert.deepEqual(
    [1, 2, 3, 4, 10, 11].map((i) => m.WindowHotspotInfo("w", "a", i)),
    [10, 10, 54, 38, "tip", 1],
  );
  assert.equal(m.WindowAddHotspot("w", "b", 0, 0, 1, 1, "bad name!"), E.eInvalidObjectLabel);
  plugin = "p2";
  assert.equal(m.WindowAddHotspot("w", "b", 0, 0, 1, 1), E.eHotspotPluginChanged);
  assert.deepEqual(m.WindowHotspotList("w"), ["a"]);
  assert.equal(m.WindowMoveHotspot("w", "zz", 0, 0, 1, 1), E.eHotspotNotInstalled);
  assert.equal(m.WindowDeleteHotspot("w", "a"), E.eOK);
  assert.equal(m.WindowHotspotList("w"), null);
  assert.equal(m.state("w")!.hotspots.length, 0);
});

test("changed: one notice per change, with its kind", () => {
  const m = new Miniwindows();
  const seen: string[] = [];
  const off = m.onChanged((n, k) => seen.push(`${n}:${k}`));
  m.WindowCreate("w", 0, 0, 2, 2, 12, 0, 0);
  m.WindowSetPixel("w", 0, 0, 0xff);
  m.WindowShow("w", true);
  m.WindowDelete("w");
  off();
  m.WindowCreate("x", 0, 0, 2, 2, 12, 0, 0);
  assert.deepEqual(seen, ["w:created", "w:pixels", "w:pixels", "w:shown", "w:deleted"]);
});

test("pixels(): RGBA bytes, red first", () => {
  const m = new Miniwindows();
  m.WindowCreate("w", 0, 0, 1, 1, 12, 0, 0x0000ff);
  assert.deepEqual([...m.pixels("w")!.rgba], [255, 0, 0, 255]);
});

test("images: BMP round trip, mono rows top-down, missing files", () => {
  const px = Uint32Array.from([0x0000ff, 0x00ff00, 0xff0000, 0xffffff]);
  const bmp = encodeBmp(2, 2, px);
  const back = host.decodeImage(bmp, false);
  assert.ok(back.ok);
  assert.deepEqual([...bitmapFromImage(back).rgb], [...px]);
  const files = new Map<string, Uint8Array>([["a.bmp", bmp]]);
  const m = new Miniwindows({
    files: { read: (p) => files.get(p) ?? null, write: () => 0 },
    decodeImage: (image, swapAlpha) => host.decodeImage(image, swapAlpha),
  });
  m.WindowCreate("w", 0, 0, 4, 4, 12, 0, 0);
  assert.equal(m.WindowLoadImage("w", "i", "a.bmp"), E.eOK);
  assert.equal(m.WindowLoadImage("w", "j", "none.png"), E.eFileNotFound);
  // A load that fails keeps the old image.
  assert.equal(m.WindowLoadImage("w", "i", "none.png"), E.eFileNotFound);
  assert.equal(m.WindowLoadImageMemory("w", "i", new Uint8Array(4)), E.eUnableToLoadImage);
  assert.equal(m.WindowDrawImage("w", "i", 1, 1, 0, 0, 1), E.eOK);
  assert.equal(m.WindowGetPixel("w", 2, 2), 0xffffff);
  assert.equal(m.WindowCreateImage("w", "m", 0, 0, 0, 0, 0, 0, 0, 0x80), E.eOK);
  m.WindowDrawImage("w", "m", 0, 0, 0, 0, 1);
  // Row8 (0x80) is the top row: its left bit is a 1, drawn in the background colour
  assert.deepEqual(m.WindowImageList("w"), ["i", "m"]);
  assert.equal(m.WindowImageInfo("w", "m", 4), 2);
  // An empty name deletes the image.
  assert.equal(m.WindowLoadImage("w", "i", ""), E.eOK);
  assert.deepEqual(m.WindowImageList("w"), ["m"]);
});

test("PNG writer: a valid signature and IHDR", () => {
  const png = encodePng(3, 2, new Uint32Array(6));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(String.fromCharCode(...png.subarray(12, 16)), "IHDR");
});

test("text without any font file: return values and placement by advance", () => {
  const m = new Miniwindows({ glyphs: new BoxGlyphSource() });
  m.WindowCreate("w", 0, 0, 64, 20, 12, 0, 0);
  assert.equal(m.WindowText("w", "f", "abc", 0, 0, 0, 0, 0xffffff), -2);
  assert.equal(m.WindowFont("w", "f", "Nothing", 10), E.eOK);
  assert.equal(m.WindowTextWidth("w", "f", "abcd"), 4 * 7); // built-in: half-em advances
  assert.equal(m.WindowTextWidth("w", "f", "aÿb", true), -3);
  assert.equal(m.WindowText("w", "f", "abcd", 50, 0, 0, 0, 0xffffff), 14); // clipped: 64 - 50
  assert.equal(m.WindowText("w", "f", "", 0, 0, 0, 0, 0xffffff), 0);
  assert.equal(m.WindowText("nope", "f", "x", 0, 0, 0, 0, 0), -1);
  assert.equal(m.WindowGetPixel("w", 63, 5), 0); // nothing drawn past the clip
  assert.equal(m.WindowGetPixel("w", 50, 5), 0xffffff);
  assert.deepEqual(m.WindowFontList("w"), ["f"]);
  assert.equal(m.WindowFont("w", "f", "", 0), E.eOK); // deletes
  assert.equal(m.WindowFontList("w"), null);
});

const courier = fontFilesOf("Courier New");
test("text with Courier New: widths and ink inside the cell", {
  skip: courier.length ? false : "Courier New is not installed here",
}, () => {
  const m = new Miniwindows({
    fonts: courier.map((p) => fs.readFileSync(p)),
    glyphs: new OutlineGlyphSource(),
  });
  m.WindowCreate("w", 0, 0, 160, 48, 12, 0, 0);
  m.WindowFont("w", "f", "Courier New", 10);
  assert.equal(m.WindowText("w", "f", "Hello, World!", 2, 2, 0, 0, 0xffffff), 104);
  assert.equal(m.WindowFontInfo("w", "f", 1), 16);
  assert.equal(m.WindowFontInfo("w", "f", 21), "Courier New");
  const s = m.surface("w")!;
  let ink = 0,
    outside = 0;
  for (let y = 0; y < s.height; y++) {
    for (let x = 0; x < s.width; x++) {
      if (!s.px[y * s.width + x]) continue;
      ink++;
      if (x < 2 || x >= 2 + 104 || y < 2 || y >= 2 + 16) outside++;
    }
  }
  assert.ok(ink > 100, `ink ${ink}`);
  assert.equal(outside, 0);
});

test("a window with a side of 0 keeps a bitmap of at least one pixel", () => {
  const m = new Miniwindows();
  m.WindowCreate("w", 0, 0, 0, 0, 12, 0, 0xffffff);
  assert.deepEqual([m.WindowInfo("w", 3), m.WindowInfo("w", 4)], [0, 0]);
  assert.equal(m.WindowGetPixel("w", 0, 0), 0); // the background fills no area
  assert.equal(m.WindowSetPixel("w", 0, 0, 255), E.eOK);
  assert.equal(m.WindowGetPixel("w", 0, 0), 255);
  assert.equal(m.WindowGetPixel("w", 1, 0), -1);
  // what the page gets, and what an image of the window holds, has no pixels
  assert.deepEqual(m.pixels("w"), { width: 0, height: 0, rgba: new Uint8Array(0) });
  m.WindowImageFromWindow("w", "i", "w");
  assert.deepEqual([m.WindowImageInfo("w", "i", 2), m.WindowImageInfo("w", "i", 3)], [0, 0]);
  // a blend takes its size from the window, so it draws nothing
  m.WindowCreateImage("w", "b", 255, 255, 255, 255, 255, 255, 255, 255);
  assert.equal(m.WindowBlendImage("w", "b", 0, 0, 0, 0, 1), E.eOK);
  assert.equal(m.WindowGetPixel("w", 0, 0), 255);
  // the extra pixel is not part of the window, so a larger size does not keep it
  assert.equal(m.WindowResize("w", 2, 2, 7), E.eOK);
  assert.equal(m.WindowGetPixel("w", 0, 0), 7);
  // a smaller size keeps what still fits the bitmap
  m.WindowSetPixel("w", 0, 1, 9);
  assert.equal(m.WindowResize("w", 0, 2, 5), E.eOK);
  assert.deepEqual([m.WindowGetPixel("w", 0, 0), m.WindowGetPixel("w", 0, 1)], [7, 9]);
  assert.deepEqual(m.pixels("w"), { width: 0, height: 2, rgba: new Uint8Array(0) });
});

test("WindowWrite writes no file for a window with a side of 0", () => {
  const written: string[] = [];
  const m = new Miniwindows({
    files: { read: () => null, write: (p) => (written.push(p), 0) },
  });
  for (const [width, height] of [
    [0, 10],
    [10, 0],
    [0, 0],
  ] as const) {
    m.WindowCreate("w", 0, 0, width, height, 12, 0, 0);
    assert.equal(m.WindowWrite("w", "x.bmp"), E.eUnableToLoadImage);
    assert.equal(m.WindowWrite("w", "x.png"), E.eUnableToLoadImage);
    // The name is checked first.
    assert.equal(m.WindowWrite("w", ""), E.eNoNameSpecified);
    assert.equal(m.WindowWrite("w", "x.jpg"), E.eBadParameter);
  }
  assert.deepEqual(written, []);
  m.WindowCreate("w", 0, 0, 1, 1, 12, 0, 0);
  assert.equal(m.WindowWrite("w", "x.bmp"), E.eOK);
  assert.deepEqual(written, ["x.bmp"]);
});

test("WindowWrite and WindowLoadImage open the name as given, and WindowWrite passes on its code", () => {
  const read: string[] = [];
  const written: string[] = [];
  let code = 0;
  const m = new Miniwindows({
    files: {
      read: (p) => (read.push(p), null),
      write: (p) => (written.push(p), code),
    },
  });
  m.WindowCreate("w", 0, 0, 2, 2, 12, 0, 0);
  assert.equal(m.WindowWrite("w", " x.bmp"), E.eOK);
  assert.equal(m.WindowWrite("w", "x.png\t"), E.eOK);
  assert.deepEqual(written, [" x.bmp", "x.png\t"]);
  // the checks leave the white space out
  assert.equal(m.WindowWrite("w", "   "), E.eNoNameSpecified);
  assert.equal(m.WindowWrite("w", "  .bmp"), E.eBadParameter);
  code = 30013;
  assert.equal(m.WindowWrite("w", "x.bmp"), E.eCouldNotOpenFile);
  code = 30016;
  assert.equal(m.WindowWrite("w", "x.png"), E.eLogFileBadWrite);
  assert.equal(new Miniwindows().WindowWrite("w", "x.png"), E.eNoSuchWindow);

  assert.equal(m.WindowLoadImage("w", "i", " x.bmp "), E.eFileNotFound);
  assert.deepEqual(read, [" x.bmp "]);
  assert.equal(m.WindowLoadImage("w", "i", "  "), E.eOK); // an empty name
  assert.equal(read.length, 1);
});

test("WindowTransformImage refuses a matrix that cannot be inverted", () => {
  const m = drawing(20, 20);
  const draw = (mode: number, ...matrix: [number, number, number, number]): number =>
    m.WindowTransformImage("w", "i", 5, 5, mode, ...matrix);
  for (const mode of [1, 3]) {
    assert.equal(draw(mode, 0, 0, 0, 0), E.eBadParameter);
    assert.equal(draw(mode, 1, 0, 0, 0), E.eBadParameter);
    assert.equal(draw(mode, 0, 0, 0, 1), E.eBadParameter);
    assert.equal(draw(mode, 1, 1, 1, 1), E.eBadParameter);
    assert.equal(draw(mode, 2, 4, 1, 2), E.eBadParameter);
    // These numbers are 0 as floats.
    assert.equal(draw(mode, 1e-320, 0, 0, 1e-320), E.eBadParameter);
  }
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 20; x++) assert.equal(m.WindowGetPixel("w", x, y), 0x203040);
  }
  assert.equal(draw(1, 0.001, 0, 0, 0.001), E.eOK);
  assert.equal(draw(1, Infinity, 0, 0, 1), E.eOK);
  assert.equal(draw(1, NaN, 0, 0, 1), E.eOK);
  assert.equal(draw(1, 0, 1, 1, 0), E.eOK);
  assert.equal(m.WindowGetPixel("w", 6, 7), m.WindowGetPixel("s", 2, 1));
});

test("a transparent draw of a one-bit image leaves out white, whatever its top-left pixel is", () => {
  const draws: [string, (m: Miniwindows) => number][] = [
    ["draw", (m) => m.WindowDrawImage("w", "i", 0, 0, 0, 0, 3)],
    ["transform", (m) => m.WindowTransformImage("w", "i", 0, 0, 3, 1, 0, 0, 1)],
  ];
  for (const [name, draw] of draws) {
    // The last number is the top row. Its high bit is the top-left pixel.
    for (const [top, first, second] of [
      [0x80, 0x203040, 0x000000],
      [0x40, 0x000000, 0x203040],
    ] as const) {
      const m = new Miniwindows();
      m.WindowCreate("w", 0, 0, 8, 8, 12, 0, 0x203040);
      m.WindowCreateImage("w", "i", 0, 0, 0, 0, 0, 0, 0, top);
      assert.equal(draw(m), E.eOK, name);
      assert.equal(m.WindowGetPixel("w", 0, 0), first, name);
      assert.equal(m.WindowGetPixel("w", 1, 0), second, name);
    }
  }
});

/** A window of `width` x `height` with an image `i` to draw. */
function drawing(width: number, height: number): Miniwindows {
  const m = new Miniwindows();
  m.WindowCreate("w", 0, 0, width, height, 12, 0, 0x203040);
  m.WindowCreate("s", 0, 0, 9, 7, 12, 0, 0);
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 9; x++) m.WindowSetPixel("s", x, y, x * 25 + y * 9000 + x * y * 70000);
  }
  m.WindowImageFromWindow("w", "i", "s");
  return m;
}

test("WindowDrawImage refuses a rectangle wider or taller than an int holds", () => {
  const m = drawing(4, 4);
  const draw = (mode: number, l: number, r: number, sl: number, sr: number): number =>
    m.WindowDrawImage("w", "i", l, 0, r, 4, mode, sl, 0, sr, 0);
  for (const mode of [1, 2, 3]) {
    assert.equal(draw(mode, 0, 4, -2, 2147483645), E.eOK);
    assert.equal(draw(mode, 0, 4, -2, 2147483646), E.eBadParameter);
    assert.equal(m.WindowDrawImage("w", "i", 0, 0, 4, 4, mode, 0, -2, 0, 2147483646), 30046);
  }
  // mode 2 checks the rectangle it fills too; the other modes do not use its right edge
  assert.equal(draw(2, -2, 2147483645, 0, 0), E.eOK);
  assert.equal(draw(2, -2, 2147483646, 0, 0), E.eBadParameter);
  assert.equal(draw(1, -2, 2147483646, 0, 0), E.eOK);
  assert.equal(draw(2, 4, 0, 0, 0), E.eOK); // no width: nothing is drawn
});

test("a partly visible drawing gives the same pixels as the whole one", () => {
  const W = 12,
    H = 10,
    OFF = 50;
  type Draw = (m: Miniwindows, dx: number, dy: number) => number;
  const small = [-7, -5, 8, 6] as const,
    large = [-20, -15, 30, 25] as const;
  const cases: [string, Draw][] = [];
  for (const [l, t, r, b] of [small, large]) {
    const image =
      (mode: number, ...source: number[]): Draw =>
      (m, dx, dy) =>
        m.WindowDrawImage("w", "i", l + dx, t + dy, r + dx, b + dy, mode, ...source);
    if (l === small[0]) {
      cases.push(
        ["copy", image(1)],
        ["copy past the image", image(1, -4, -3, 40, 40)],
        ["transparent copy", image(3, 1, 1)],
      );
    }
    cases.push(
      ["stretch", image(2)],
      ["shrink", image(2, -20, -15, 20, 15)],
      ["texture", (m, x, y) => m.WindowGradient("w", l + x, t + y, r + x, b + y, 0x30507, 0, 3)],
      [
        "polygon",
        (m, x, y) =>
          m.WindowPolygon(
            "w",
            `${l + x},${t + y},${r + x},${t + 3 + y},${l + 9 + x},${b + y}`,
            0xff,
            0,
            1,
            0xff00,
            0,
            true,
          ),
      ],
      [
        "rectangle",
        (m, x, y) => m.WindowCircleOp("w", 2, l + x, t + y, r + x, b + y, 0xff, 0, 3, 0xff00, 0),
      ],
      ["diagonal edge", (m, x, y) => m.WindowRectOp("w", 5, l + x, t + y, r + x, b + y, 5, 0x13)],
    );
  }
  for (const [name, draw] of cases) {
    const part = drawing(W, H),
      whole = drawing(W + 2 * OFF, H + 2 * OFF);
    assert.equal(draw(part, 0, 0), E.eOK, name);
    assert.equal(draw(whole, OFF, OFF), E.eOK, name);
    let changed = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const c = part.WindowGetPixel("w", x, y);
        assert.equal(c, whole.WindowGetPixel("w", x + OFF, y + OFF), `${name} at ${x}, ${y}`);
        if (c !== 0x203040) changed++;
      }
    }
    assert.ok(changed > 0, `${name} drew nothing`);
  }
});

test("a huge size is drawn at once", () => {
  const B = 1_000_000_000;
  const m = drawing(20, 10);
  const calls: [string, () => number][] = [
    ["copy", () => m.WindowDrawImage("w", "i", 0, 0, 0, 0, 1, 0, 0, 2 * B, 2 * B)],
    ["transparent copy", () => m.WindowDrawImage("w", "i", 0, 0, 0, 0, 3, 0, 0, 2 * B, 2 * B)],
    ["stretch", () => m.WindowDrawImage("w", "i", -B, -B, B, B, 2)],
    ["shrink", () => m.WindowDrawImage("w", "i", 0, 0, 5, 5, 2, 0, 0, 2 * B, 2 * B)],
    ["texture", () => m.WindowGradient("w", -B, -B, B, B, 0x10203, 0, 3)],
    ["gradient", () => m.WindowGradient("w", -B, -B, B, B, 0, 0xffffff, 1)],
    ["rectangle", () => m.WindowCircleOp("w", 2, -B, -B, B, B, 0xff, 0, 1, 0xff00, 0)],
    ["image rectangle", () => m.WindowImageOp("w", 2, -B, -B, B, B, 0xff, 0, 1, 0, "i")],
    [
      "polygon",
      () => m.WindowPolygon("w", `${-B},${-B},${B},${-B},0,${B}`, 0xff, 0, 1, 0xff00, 0, true),
    ],
    ["wide polygon", () => m.WindowPolygon("w", `${-B},${-B},${B},${-B},0,${B}`, 0xff, 0, 9, 1)],
    ["diagonal edge", () => m.WindowRectOp("w", 5, -B, -B, B, B, 5, 0x1f)],
  ];
  for (const [name, call] of calls) {
    const began = performance.now();
    assert.equal(call(), E.eOK, name);
    assert.ok(performance.now() - began < 1000, name);
  }
});
