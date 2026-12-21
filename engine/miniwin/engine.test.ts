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
    files: { read: (p) => files.get(p) ?? null, write: () => true },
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
