// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The output in the world's font: MUSHclient's column count, the size in
// pixels from points, the padding, a font the browser lacks told apart by
// measuring (and one that arrives late measuring differently once loaded),
// the one log line, and the page's view following the engine's effect.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import {
  cssFamily,
  fontAvailable,
  fontPixels,
  missingFontLine,
  outputColumns,
  outputFontFrom,
  outputStyle,
} from "./outputfont.ts";
import { pageStateFrom } from "./startup.ts";
import { asciiBytes } from "./text.ts";

const effect = (name: string, points = 10, pixelOffset = 1, weight = 0, lineSpacing = 0) => ({
  effect: "outputFont" as const,
  name: asciiBytes(name),
  points,
  weight,
  pixelOffset,
  lineSpacing,
});

test("columns as MUSHclient counts them: a 643 pixel rectangle, an offset of 1, 8 pixel characters", () => {
  assert.equal(outputColumns(643, 1, 8), 80);
  assert.equal(outputColumns(643, 1, 7.8), 82, "a browser's Courier New is a little narrower");
  assert.equal(outputColumns(643, 0, 8.43), 76);
  assert.equal(outputColumns(643, 1, 0), 0);
  const page = pageStateFrom({
    width: 800,
    height: 400,
    textWidth: 643,
    pixelOffset: 1,
    fontFamily: "Courier New",
    fontSize: 13,
    charWidth: 8,
    lineHeight: 15,
    focused: true,
    dark: true,
    devicePixelRatio: 1,
  });
  assert.equal(page.output.columns, 80);
});

test("the style: the world's font first, the size from points, its offset on the left, none on the right", () => {
  const f = outputFontFrom(effect("Courier New", 10, 1));
  const st = outputStyle(f, "monospace");
  assert.deepEqual(st, {
    family: '"Courier New", monospace',
    sizePx: 13,
    weight: "normal",
    paddingLeft: 1,
    paddingRight: 0,
    lineHeight: null,
  });
  assert.equal(fontPixels(9), 12);
  assert.equal(fontPixels(0), 13, "no size: 10 points, as MUSHclient");
  assert.equal(outputStyle(outputFontFrom(effect("X", 10, 3, 700, 18)), "m")?.weight, "700");
  assert.equal(outputStyle(outputFontFrom(effect("X", 10, 3, 700, 18)), "m")?.lineHeight, 18);
  assert.equal(outputStyle(outputFontFrom(effect("")), "monospace"), null, "no font named");
  assert.equal(outputStyle(null, "monospace"), null, "no world open");
  assert.equal(cssFamily('Odd "Name"'), '"Odd \\"Name\\""');
});

/** A browser's measuring: fonts it has measure by their own width, others as the fallback. */
function browser(has: Set<string>) {
  return (font: string, text: string): number => {
    const named = /"([^"]+)"/.exec(font)?.[1];
    const generic = font.endsWith("serif") ? 11 : 10;
    const per = named !== undefined && has.has(named) ? 9 : generic;
    return per * text.length;
  };
}

test("a font the browser lacks measures as its fallback; one that arrives late measures as itself", () => {
  const has = new Set<string>(["Courier New"]);
  assert.equal(fontAvailable("Courier New", browser(has)), true);
  assert.equal(fontAvailable("FixedSys", browser(has)), false);
  has.add("FixedSys"); // a font the page loaded later: measured again, it is there
  assert.equal(fontAvailable("FixedSys", browser(has)), true);
  assert.equal(
    missingFontLine(outputFontFrom(effect("FixedSys", 9))),
    'the world asks for the output font "FixedSys" at 9 points; this browser does not have ' +
      "it, so the output uses the page's own monospace font at that size",
  );
});

test("the page keeps the world's font from the engine and forgets it when the world closes", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  const V = PROTOCOL_VERSION;
  core.receive({ version: V, kind: "effect", effect: effect("Courier New", 10, 1) });
  assert.deepEqual(core.view.outputFont, {
    name: "Courier New",
    points: 10,
    weight: 0,
    pixelOffset: 1,
    lineSpacing: 0,
  });
  assert.ok(env.parts.includes("font"));
  core.onStatus(
    { state: "open", file: asciiBytes("w.mcl"), name: asciiBytes("W"), encoding: "windows-1252" },
    { state: "disconnected" },
    0,
  );
  core.onStatus({ state: "none" }, { state: "disconnected" }, 0);
  assert.equal(core.view.outputFont, null);
});
