// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The stand-in's colours: MUSHclient's defaults, a change, the refusals,
// and its plain adjustments.

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_BOLD, DEFAULT_CUSTOM_TEXT, DEFAULT_NORMAL } from "../colourpages.ts";
import { changedColours, defaultColours, standInAdjust } from "./stand-in-colours.ts";

const text = (b: Uint8Array | undefined): string => new TextDecoder().decode(b);

test("MUSHclient's defaults, the same as the pages' own", () => {
  const c = defaultColours();
  assert.deepEqual(c.normal, DEFAULT_NORMAL);
  assert.deepEqual(c.bold, DEFAULT_BOLD);
  assert.deepEqual(c.customText, DEFAULT_CUSTOM_TEXT);
  assert.deepEqual(c.customBack, new Array(16).fill(0));
  assert.equal(text(c.customNames[15]), "Custom16");
});

test("a change, and the refusals that change nothing", () => {
  const c = defaultColours();
  const set = changedColours(
    c,
    [{ table: "bold", which: 2, rgb: 0x123456 }],
    [{ which: 3, name: new TextEncoder().encode("Shout") }],
  );
  assert.ok("ok" in set);
  assert.equal(set.ok.bold[1], 0x123456);
  assert.equal(text(set.ok.customNames[2]), "Shout");
  assert.equal(c.bold[1], 0x0000ff, "the old colours are not changed in place");
  for (const [colours, names] of [
    [[{ table: "normal", which: 9, rgb: 0 }], []],
    [[{ table: "customBack", which: 1, rgb: 0x1000000 }], []],
    [[], [{ which: 1, name: new Uint8Array() }]],
    [[], [{ which: 1, name: new Uint8Array(31) }]],
  ] as const) {
    assert.ok("problem" in changedColours(c, colours, names));
  }
});

test("the stand-in's adjustments: invert exact, the rest a small step", () => {
  assert.equal(standInAdjust(0x000000, "invert"), 0xffffff);
  assert.equal(standInAdjust(0x123456, "invert"), 0xedcba9);
  assert.equal(standInAdjust(0x000000, "lighter"), 0x050505);
  assert.equal(standInAdjust(0x000000, "darker"), 0x000000);
  assert.equal(standInAdjust(0x808080, "moreColour"), 0x808080, "a grey has no colour to add");
});
