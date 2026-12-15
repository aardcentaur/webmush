// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The info bar as the page draws it: each run's colour, face with the
// page's fallback after it, size and style; hidden until shown; line breaks
// left out; and the size reported to the engine, shown or hidden.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Effect } from "../protocol/session.ts";
import {
  INFO_BAR_FALLBACK,
  INFO_BAR_FAMILY,
  INFO_BAR_HEIGHT,
  INFO_BAR_TEXT_HEIGHT,
  infoBarSize,
  infoBarText,
  infoBarView,
} from "./infobar.ts";
import { pageStateFrom, samePageState } from "./startup.ts";

const b = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

type InfoBarEffect = Extract<Effect, { effect: "infoBar" }>;

const run = (text: string, colour: number, font = "", size = 0, style = 0) => ({
  text: b(text),
  colour,
  font: b(font),
  size,
  style,
});

test("before any effect the bar is hidden", () => {
  assert.equal(infoBarView(null, "windows-1252").visible, false);
});

test("runs: colour, the script's face then the fallback, size in points, style bits", () => {
  const e: InfoBarEffect = {
    effect: "infoBar",
    visible: true,
    background: 0x800000,
    runs: [
      run("Name ", 0x800080, "Arial", 12, 1),
      run("ggg", 0x006400, "Webdings", 10, 0),
      run(" plain", 0),
      run("all", 0x0000ff, 'Odd "Face"', 9, 2 | 4 | 8),
    ],
  };
  const v = infoBarView(e, "windows-1252");
  assert.equal(v.visible, true);
  assert.equal(v.background, "#000080");
  assert.deepEqual(v.spans[0], {
    text: "Name ",
    color: "#800080",
    fontFamily: `"Arial", ${INFO_BAR_FALLBACK}`,
    fontSize: "12pt",
    fontWeight: "bold",
    fontStyle: "normal",
    decoration: "none",
  });
  assert.equal(v.spans[1]!.fontFamily, `"Webdings", ${INFO_BAR_FALLBACK}`);
  assert.equal(v.spans[2]!.fontFamily, INFO_BAR_FAMILY, "no face: the bar's own font");
  assert.equal(v.spans[2]!.fontSize, "8pt", "no size: the bar's own size");
  assert.equal(v.spans[2]!.color, "#000000");
  assert.equal(v.spans[3]!.fontFamily, `"Odd \\"Face\\"", ${INFO_BAR_FALLBACK}`);
  assert.equal(v.spans[3]!.fontStyle, "italic");
  assert.equal(v.spans[3]!.fontWeight, "normal");
  assert.equal(v.spans[3]!.decoration, "underline line-through");
  assert.equal(infoBarText(v), "Name ggg plainall");
});

test("text in the world's encoding; line breaks not drawn; empty runs dropped", () => {
  const utf8 = new TextEncoder().encode("café\r\nnext");
  const e: InfoBarEffect = {
    effect: "infoBar",
    visible: true,
    background: 0xc0c0c0,
    runs: [{ text: utf8, colour: 0, font: b(""), size: 0, style: 0 }, run("\n", 0xff)],
  };
  const v = infoBarView(e, "utf-8");
  assert.deepEqual(
    v.spans.map((s) => s.text),
    ["cafénext"],
  );
  assert.equal(infoBarView(e, "windows-1252").spans[0]!.text, "cafÃ©next");
  assert.equal(infoBarView({ ...e, visible: false }, "utf-8").visible, false);
});

test("the size reported: MUSHclient's fixed heights, whatever the font, across the page", () => {
  assert.equal(INFO_BAR_HEIGHT, 21, "the bar's window");
  assert.equal(INFO_BAR_TEXT_HEIGHT, 20, "the rich-edit control inside it");
  assert.deepEqual(infoBarSize(1279.6), { width: 1280, height: 21 });
  // A 24-point run is drawn at its size and cut off; the bar does not grow.
  const big = infoBarView(
    {
      effect: "infoBar",
      visible: true,
      background: 0xc0c0c0,
      runs: [run("Big", 0xff0000, "Georgia", 24, 0)],
    },
    "windows-1252",
  );
  assert.equal(big.spans[0]!.fontSize, "24pt");
  assert.deepEqual(infoBarSize(1024), { width: 1024, height: INFO_BAR_HEIGHT });
});

test("the page state carries the bar's size, and a change of it is a change", () => {
  const measured = {
    width: 800,
    height: 600,
    fontFamily: "monospace",
    fontSize: 14,
    charWidth: 8,
    lineHeight: 17,
    focused: true,
    dark: true,
    devicePixelRatio: 1,
    frame: { width: 800, height: 630 },
  };
  const before = pageStateFrom({ ...measured, infoBar: { width: 800, height: 21 } });
  assert.deepEqual(before.infoBar, { width: 800, height: 21 });
  // The bar appears: the output loses its height, the bar's is reported.
  const after = pageStateFrom({
    ...measured,
    height: 579,
    frame: { width: 800, height: 609 },
    infoBar: { width: 800, height: 21.2 },
  });
  assert.equal(after.output.height, 579);
  assert.equal(samePageState(before, after), false);
  const taller = pageStateFrom({ ...measured, infoBar: { width: 800, height: 25 } });
  assert.equal(samePageState(before, taller), false, "the bar's height alone is a change");
  assert.equal(
    samePageState(before, pageStateFrom({ ...measured, infoBar: { width: 800, height: 21 } })),
    true,
  );
  assert.equal(pageStateFrom(measured).infoBar, undefined);
});
