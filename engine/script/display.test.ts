// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The world functions that answer from the page's facts or stand in for
// Windows' display: GetInfo's output view and Windows version selectors,
// GetSystemMetrics, GetSysColor, GetDeviceCaps, the output's background and
// foreground images, and the Aardwolf build's BufferedRepaint.

import assert from "node:assert/strict";
import { test } from "node:test";
import { encodePng } from "../miniwin/images.ts";
import type { OutputImages } from "./functions/output-images.ts";
import { outputImages, watchOutputImages } from "./functions/output-images.ts";
import type { PageFacts } from "./session.ts";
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

test("BufferedRepaint accepts anything and returns nothing", async () => {
  const w = await testWorld();
  assert.deepEqual(w.lua(null, `return select ("#", BufferedRepaint (1, "x", {}))`), [0]);
  assert.deepEqual(w.lua(null, `return select ("#", BufferedRepaint ())`), [0]);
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

test("SetBackgroundImage and SetForegroundImage: MUSHclient's checks and codes", async () => {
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
    assert.equal(call(fn, `"a.bm", 0`), 30046, `${fn}: too short`);
    assert.equal(call(fn, `"images\\\\back.gif", 0`), 30046, `${fn}: not .png or .bmp`);
    assert.equal(call(fn, `"images\\\\gone.png", 0`), 30051, `${fn}: no such PNG`);
    assert.equal(call(fn, `"images\\\\gone.bmp", 0`), 30051, `${fn}: no such bitmap`);
    assert.equal(call(fn, `"images\\\\notpng.png", 0`), 30067, `${fn}: not a PNG`);
    assert.equal(call(fn, `"images\\\\notbmp.bmp", 0`), 30013, `${fn}: not a bitmap`);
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
  assert.equal(kept.foreground.image?.format, "bmp");
  // a failed call has already removed the old image; the mode stays as it was
  assert.equal(call("SetBackgroundImage", `"images\\\\gone.png", 5`), 30051);
  assert.deepEqual(w.lua(null, `return GetInfo (79), GetInfo (270)`), ["", 12]);
  assert.equal(outputImages(w.session).background.image, null);
});

test("the page is told of every change to the output's images", async () => {
  const { w } = await worldWithPage(PAGE, { "b.png": PNG });
  const seen: OutputImages[] = [];
  const stop = watchOutputImages(w.session, (images) => seen.push(images));
  w.lua(null, `SetBackgroundImage ("b.png", 1)`);
  w.lua(null, `SetBackgroundImage ("", 1)`);
  stop();
  w.lua(null, `SetBackgroundImage ("b.png", 2)`);
  // each call removes the old image first, then sets the new one when there is one
  assert.deepEqual(
    seen.map((s) => [s.background.image?.path ?? null, s.background.mode]),
    [
      [null, 0],
      ["b.png", 1],
      [null, 1],
    ],
  );
});
