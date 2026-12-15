// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The font list of the Output and Commands pages: fixed-pitch fonts only,
// from the engine and the browser, the world's own always in it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { browserMonospace, fontChoices, MONOSPACE_CANDIDATES } from "./fontlist.ts";

test("the engine's fixed-pitch families, the browser's, and the world's font, once each, sorted without regard to case", () => {
  const engine = [
    { name: "Dina", fixedPitch: true },
    { name: "Tahoma", fixedPitch: false },
    { name: "lucida console", fixedPitch: true },
  ];
  assert.deepEqual(fontChoices(engine, ["Lucida Console", "Courier New", "Menlo"], "FixedSys"), [
    "Courier New",
    "Dina",
    "FixedSys",
    "lucida console",
    "Menlo",
  ]);
  // The world's font is kept as the world spells it, even when a source has it otherwise.
  assert.deepEqual(fontChoices(engine, [], "DINA"), ["DINA", "lucida console"]);
  // A proportional world font is still offered, so the list shows what the world holds.
  assert.deepEqual(fontChoices(engine, [], "Tahoma"), ["Dina", "lucida console", "Tahoma"]);
  assert.deepEqual(fontChoices([], [], "  "), []);
});

test("a browser font is offered only when it is there and fixed pitch, by measuring", () => {
  // A stand-in browser: "Mono A" is fixed pitch, "Sans B" proportional, others missing.
  const measure = (font: string, text: string): number => {
    const fixed = font.includes('"Mono A"');
    const sans = font.includes('"Sans B"');
    const fallback = font.endsWith("serif") && !font.includes("sans") ? 1.1 : 1;
    if (fixed) return text.length * 40;
    if (sans) return [...text].reduce((n, c) => n + (c === "i" || c === "l" ? 15 : 60), 0);
    return text.length * 30 * fallback;
  };
  assert.equal(browserMonospace("Mono A", measure), true);
  assert.equal(browserMonospace("Sans B", measure), false);
  assert.equal(browserMonospace("Missing", measure), false);
  assert.ok(MONOSPACE_CANDIDATES.includes("Courier New"));
});
