// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The world functions that answer from the page's facts or stand in for
// Windows' display: GetInfo's output view and Windows version selectors,
// GetSystemMetrics, GetSysColor, GetDeviceCaps, the output's background and
// foreground images, and BufferedRepaint.

import assert from "node:assert/strict";
import { test } from "node:test";
import { bitmapFromImage, encodePng } from "../miniwin/images.ts";
import { changeDir } from "../storage/registry.ts";
import type { OutputImages } from "./functions/output-images.ts";
import { outputImages, watchOutputImages } from "./functions/output-images.ts";
import type { PageFacts } from "./session.ts";
import { WORLD_SIGNATURES } from "./world-table.ts";
import { testWorld } from "./world-testing.test.ts";

const binary = (b: Uint8Array): string => String.fromCharCode(...b);

/** A world whose page reports `facts` (changed by the test through the returned box). */
async function worldWithPage(facts: PageFacts | null, files: Record<string, string> = {}) {
  const box = { facts };
  const w = await testWorld({
    files,
    setup: {
      sessionRegistries: (parts) => {
        parts.providePage(() => box.facts);
        return [];
      },
    },
  });
  return { w, box };
}

const PAGE: PageFacts = {
  output: { width: 1013.6, height: 640 },
  devicePixelRatio: 1.5,
  screen: { width: 2560, height: 1440 },
  scrollTop: 3200,
};

test("GetInfo 280 and 281 are the output area's height and width; 296 its scroll position", async () => {
  const { w, box } = await worldWithPage(PAGE);
  assert.deepEqual(
    w.lua(null, `return GetInfo (280), GetInfo (281), GetInfo (296)`),
    [640, 1013, 3200],
  );
  // a page that does not report its scroll position: 296 is not answered
  box.facts = { output: { width: 800, height: 600 }, devicePixelRatio: 1 };
  assert.deepEqual(w.lua(null, `return GetInfo (280), GetInfo (281)`), [600, 800]);
  assert.throws(
    () => w.lua(null, `return GetInfo (296)`),
    /selector 296 of GetInfo is not implemented in WebMUSH yet/,
  );
});

test("without the page's facts the output view's selectors are not answered", async () => {
  const w = await testWorld();
  for (const n of [280, 281, 296]) {
    assert.throws(
      () => w.lua(null, `return GetInfo (${n})`),
      new RegExp(`selector ${n} of GetInfo is not implemented in WebMUSH yet`),
    );
  }
});

test("GetInfo 265 to 268: the Windows version the Aardwolf build was told on Windows 10", async () => {
  const w = await testWorld();
  assert.deepEqual(
    w.lua(null, `return GetInfo (265), GetInfo (266), GetInfo (267), GetInfo (268)`),
    [6, 2, 9200, 2],
  );
});

test("GetSystemMetrics: the screen from the page's facts, 0 for anything else", async () => {
  const { w, box } = await worldWithPage(PAGE);
  assert.deepEqual(
    w.lua(
      null,
      `return GetSystemMetrics (0), GetSystemMetrics (1), GetSystemMetrics (2),
        GetSystemMetrics (-1), GetSystemMetrics (9999)`,
    ),
    [2560, 1440, 0, 0, 0],
  );
  box.facts = { output: { width: 800, height: 600 }, devicePixelRatio: 1 };
  assert.deepEqual(w.lua(null, `return GetSystemMetrics (0), GetSystemMetrics (1)`), [0, 0]);
  const bare = await testWorld();
  assert.deepEqual(bare.lua(null, `return GetSystemMetrics (0)`), [0]);
  assert.throws(
    () => bare.lua(null, `return GetSystemMetrics ("x")`),
    /bad argument #1 to 'GetSystemMetrics' \(number expected, got string\)/,
  );
});

test("GetDeviceCaps: fixed display facts, the screen from the page's facts, 0 otherwise", async () => {
  const { w } = await worldWithPage(PAGE);
  // as recorded on Windows for a 3840 by 2160 screen at 150 per cent
  assert.deepEqual(
    w.lua(
      null,
      `local t = {}
       for _, i in ipairs {2, 8, 10, 12, 14, 24, 88, 90, 117, 118, 4, 999} do
         t [#t + 1] = GetDeviceCaps (i)
       end
       return unpack (t)`,
    ),
    [1, 2560, 1440, 32, 1, -1, 96, 96, 2160, 3840, 0, 0],
  );
  const bare = await testWorld();
  assert.deepEqual(bare.lua(null, `return GetDeviceCaps (8), GetDeviceCaps (88)`), [0, 96]);
});

test("GetSysColor: Windows' default scheme, 0 out of range", async () => {
  const w = await testWorld();
  assert.deepEqual(
    w.lua(
      null,
      `return GetSysColor (5), GetSysColor (8), GetSysColor (13), GetSysColor (15),
        GetSysColor (25), GetSysColor (31), GetSysColor (-1)`,
    ),
    [0xffffff, 0, 0xd77800, 0xf0f0f0, 0, 0, 0],
  );
});

/** One line of Lua that calls `call` and gives its error or how many values it returned. */
const outcome = (call: string): string =>
  `(function () local r local ok, e = pcall (function () r = select ("#", ${call}) end) if ok then return r end return e end) ()`;

test("BufferedRepaint takes an optional number, 0.1 by default, and returns nothing", async () => {
  const w = await testWorld();
  const calls = [
    "BufferedRepaint ()",
    "BufferedRepaint (nil)",
    "BufferedRepaint (0)",
    "BufferedRepaint (2.5)",
    'BufferedRepaint ("0.25")',
    "world.BufferedRepaint (1)",
  ];
  assert.deepEqual(w.lua(null, `return ${calls.map(outcome).join(", ")}`), [0, 0, 0, 0, 0, 0]);
  const signature = WORLD_SIGNATURES.find((g) => g.name === "BufferedRepaint");
  assert.deepEqual(signature?.args, [{ kind: "optional number", default: 0.1 }]);
});

test("BufferedRepaint refuses what is not a finite nonnegative number", async () => {
  const w = await testWorld();
  const range =
    "bad argument #1 to 'BufferedRepaint' (min_interval must be a finite nonnegative number)";
  const type = (got: string) =>
    `bad argument #1 to 'BufferedRepaint' (number expected, got ${got})`;
  const calls = [
    "BufferedRepaint (-1)",
    'BufferedRepaint ("-2")',
    "BufferedRepaint (0/0)",
    "BufferedRepaint (math.huge)",
    "BufferedRepaint (-math.huge)",
    'BufferedRepaint ("x")',
    "BufferedRepaint (true)",
    "BufferedRepaint ({})",
  ];
  assert.deepEqual(
    w.lua(null, `return ${calls.map(outcome).join(", ")}`),
    [range, range, range, range, range, type("string"), type("boolean"), type("table")].map(
      (m) => `test:1: ${m}`,
    ),
  );
});

const PNG = binary(encodePng(2, 1, new Uint32Array([0x0000ff, 0x00ff00])));
// a 1 by 1, 24-bit bottom-up bitmap file
const BMP = binary(
  new Uint8Array([
    0x42,
    0x4d,
    58,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    54,
    0,
    0,
    0, // file header
    40,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    1,
    0,
    24,
    0,
    0,
    0,
    0,
    0,
    4,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0, // information header
    0,
    0,
    255,
    0, // one red pixel and padding
  ]),
);

// A 2 by 1, 32-bit TGA, top row first. It holds a red pixel, then a half-transparent blue one.
const TGA = binary(
  Uint8Array.from([
    ...[0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 1, 0, 32, 40],
    ...[0, 0, 255, 255, 255, 0, 0, 128],
  ]),
);

test("SetBackgroundImage and SetForegroundImage answer with the codes of Fiendish's MUSHclient", async () => {
  const { w } = await worldWithPage(PAGE, {
    "images\\back.png": PNG,
    "images\\fore.bmp": BMP,
    "images\\notpng.png": "not a png at all",
    "images\\notbmp.bmp": "XX not a bitmap at all, but long enough",
  });
  const call = (fn: string, args: string) => w.lua(null, `return ${fn} (${args})`)[0];
  for (const fn of ["SetBackgroundImage", "SetForegroundImage"]) {
    assert.equal(call(fn, `"images\\\\back.png", 14`), 30046, `${fn}: mode above 13`);
    assert.equal(call(fn, `"images\\\\back.png", -1`), 30046, `${fn}: mode below 0`);
    assert.equal(call(fn, `"a.bm", 0`), 30051, `${fn}: a short name with no file`);
    assert.equal(call(fn, `"x", 0`), 30051, `${fn}: a one-character name with no file`);
    assert.equal(call(fn, `"images\\\\back.gif", 0`), 30051, `${fn}: no such GIF`);
    assert.equal(call(fn, `"images\\\\gone.png", 0`), 30051, `${fn}: no such PNG`);
    assert.equal(call(fn, `"images\\\\gone.bmp", 0`), 30051, `${fn}: no such bitmap`);
    assert.equal(call(fn, `"images", 0`), 30013, `${fn}: a folder`);
    assert.equal(call(fn, `"images\\\\notpng.png", 0`), 30067, `${fn}: not a PNG`);
    assert.equal(call(fn, `"images\\\\notbmp.bmp", 0`), 30067, `${fn}: not a bitmap`);
    assert.equal(call(fn, `"  ", 3`), 0, `${fn}: blank removes`);
  }
  assert.equal(call("SetBackgroundImage", `"images\\\\back.png", 12`), 0);
  assert.equal(call("SetForegroundImage", `"images\\\\FORE.BMP", 13`), 0);
  assert.deepEqual(w.lua(null, `return GetInfo (78), GetInfo (79), GetInfo (269), GetInfo (270)`), [
    "images\\FORE.BMP",
    "images\\back.png",
    13,
    12,
  ]);
  const kept = outputImages(w.session);
  assert.equal(kept.background.image?.format, "png");
  assert.equal(binary(kept.background.image?.data ?? new Uint8Array()), PNG);
  // The bitmap's one red pixel, written as a PNG.
  assert.equal(kept.foreground.image?.format, "png");
  assert.equal(
    binary(kept.foreground.image?.data ?? new Uint8Array()),
    binary(encodePng(1, 1, new Uint32Array([0x0000ff]))),
  );
  // A failed call keeps the old image, its name and the mode.
  assert.equal(call("SetBackgroundImage", `"images\\\\gone.png", 5`), 30051);
  assert.equal(call("SetBackgroundImage", `"images\\\\notpng.png", 6`), 30067);
  assert.deepEqual(w.lua(null, `return GetInfo (79), GetInfo (270)`), ["images\\back.png", 12]);
  assert.equal(outputImages(w.session).background, kept.background);
  // A blank name removes the image and its name and keeps the mode.
  assert.equal(call("SetBackgroundImage", `"", 4`), 0);
  assert.deepEqual(w.lua(null, `return GetInfo (79), GetInfo (270)`), ["", 12]);
  assert.equal(outputImages(w.session).background.image, null);
});

test("SetBackgroundImage reads a file by its first bytes, whatever its name", async () => {
  const { w } = await worldWithPage(PAGE, { "png.gif": PNG, "pic.tga": TGA, "bmp.png": BMP });
  const call = (args: string) => w.lua(null, `return SetBackgroundImage (${args})`)[0];
  const sent = () => outputImages(w.session).background.image;
  assert.equal(call(`"png.gif", 1`), 0);
  assert.equal(sent()?.format, "png");
  assert.equal(binary(sent()?.data ?? new Uint8Array()), PNG);
  assert.equal(call(`"bmp.png", 1`), 0);
  assert.equal(
    binary(sent()?.data ?? new Uint8Array()),
    binary(encodePng(1, 1, new Uint32Array([0x0000ff]))),
  );
  // A TGA is sent as a PNG of its red and blue pixels, without alpha.
  assert.equal(call(`"pic.tga", 2`), 0);
  assert.equal(sent()?.path, "pic.tga");
  assert.equal(sent()?.format, "png");
  const back = w.host()!.decodeImage(sent()!.data, false);
  assert.ok(back.ok);
  assert.deepEqual([back.width, back.height, back.depth], [2, 1, 24]);
  assert.deepEqual([...bitmapFromImage(back).rgb], [0x0000ff, 0xff0000]);
});

test("SetBackgroundImage looks for a relative .bmp name in the install folder", async () => {
  const RED = binary(encodePng(1, 1, new Uint32Array([0x0000ff])));
  const BLUE_BMP = BMP.slice(0, 54) + "\xff\x00\x00\x00";
  const BLUE = binary(encodePng(1, 1, new Uint32Array([0xff0000])));
  const { w } = await worldWithPage(PAGE, {
    "pic.bmp": BMP,
    "worlds\\pic.bmp": BLUE_BMP,
    "other.bmp": PNG,
    "worlds\\other.bmp": BLUE_BMP,
    "text.bmp": "not an image",
    "worlds\\text.bmp": BLUE_BMP,
    "worlds\\png.bmp": PNG,
    "png.bmp": BMP,
    "worlds\\junk.bmp": "junk",
    "junk.bmp": BMP,
    "solo.bmp": BMP,
  });
  assert.ok(changeDir(w.storage, "worlds"));
  const call = (args: string) => w.lua(null, `return SetBackgroundImage (${args})`)[0];
  const sent = () => binary(outputImages(w.session).background.image?.data ?? new Uint8Array());
  // The bitmap in the install folder wins over the one in the current folder.
  assert.equal(call(`"pic.bmp", 1`), 0);
  assert.equal(sent(), RED);
  assert.equal(call(`"PIC.BMP  ", 1`), 0);
  assert.equal(sent(), RED);
  // A full path is not searched.
  assert.equal(call(`"C:\\\\MUSHclient\\\\worlds\\\\pic.bmp", 1`), 0);
  assert.equal(sent(), BLUE);
  assert.equal(call(`"\\\\MUSHclient\\\\worlds\\\\pic.bmp", 1`), 0);
  assert.equal(sent(), BLUE);
  // A file in the install folder that is not a bitmap is passed over.
  assert.equal(call(`"other.bmp", 1`), 0);
  assert.equal(sent(), BLUE);
  assert.equal(call(`"text.bmp", 1`), 0);
  assert.equal(sent(), BLUE);
  // A PNG in the current folder is not searched for.
  assert.equal(call(`"png.bmp", 1`), 0);
  assert.equal(sent(), PNG);
  // A file in the current folder that is not an image, or a missing one, gives way to the search.
  assert.equal(call(`"junk.bmp", 1`), 0);
  assert.equal(sent(), RED);
  assert.equal(call(`"solo.bmp", 1`), 0);
  assert.equal(sent(), RED);
  // When the search finds nothing, the name as given is read.
  assert.equal(call(`"..\\\\text.bmp", 1`), 30067);
  assert.equal(call(`"gone.bmp", 1`), 30051);
});

test("the page is told of every change to the output's images", async () => {
  const { w } = await worldWithPage(PAGE, { "b.png": PNG });
  const seen: OutputImages[] = [];
  const stop = watchOutputImages(w.session, (images) => seen.push(images));
  w.lua(null, `SetBackgroundImage ("b.png", 1)`);
  w.lua(null, `SetBackgroundImage ("gone.png", 3)`);
  w.lua(null, `SetBackgroundImage ("", 2)`);
  stop();
  w.lua(null, `SetBackgroundImage ("b.png", 2)`);
  // One event for each call that changed something.
  assert.deepEqual(
    seen.map((s) => [s.background.image?.path ?? null, s.background.mode]),
    [
      ["b.png", 1],
      [null, 1],
    ],
  );
});
