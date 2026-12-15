// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Bytes, characters and colours.

import assert from "node:assert/strict";
import { test } from "node:test";
import { cssToRgb, decodeBytes, encodeText, rgbToCss, UNMAPPABLE } from "./text.ts";

test("typed text is encoded in the world's encoding", () => {
  assert.deepEqual([...encodeText("café €", "windows-1252")], [0x63, 0x61, 0x66, 0xe9, 0x20, 0x80]);
  assert.deepEqual([...encodeText("café", "utf-8")], [0x63, 0x61, 0x66, 0xc3, 0xa9]);
  assert.deepEqual([...encodeText("✓", "windows-1252")], [UNMAPPABLE]);
});

test("every Windows-1252 byte survives decoding and encoding", () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.deepEqual(encodeText(decodeBytes(all, "windows-1252"), "windows-1252"), all);
});

test("colours: 0x00BBGGRR to #rrggbb and back", () => {
  assert.equal(rgbToCss(0x0000ff), "#ff0000");
  assert.equal(rgbToCss(0x00ff00), "#00ff00");
  assert.equal(rgbToCss(0xff0000), "#0000ff");
  assert.equal(rgbToCss(0x123456), "#563412");
  assert.equal(cssToRgb("#563412"), 0x123456);
  assert.equal(cssToRgb("nonsense"), 0);
});
