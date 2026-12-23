// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { registerFontFiles, removeFontFiles } from "./dom-fontfiles.ts";

test("font files given to the browser are removed together, and the page's other fonts stay", () => {
  class FakeFace {
    readonly family: string;
    constructor(family: string) {
      this.family = family;
    }
    load(): Promise<this> {
      return Promise.resolve(this);
    }
  }
  const own = new FakeFace("Page Font");
  const fonts = new Set([own]);
  Object.assign(globalThis, { FontFace: FakeFace, document: { fonts } });
  const file = { weight: "400", data: new Uint8Array(1), path: "m.ttf" } as const;
  const none = (): void => undefined;
  registerFontFiles([{ ...file, family: "Courier New" }], none, none);
  registerFontFiles([{ ...file, family: "Consolas" }], none, none);
  assert.deepEqual(
    [...fonts].map((f) => f.family),
    ["Page Font", "Courier New", "Consolas"],
  );
  removeFontFiles();
  assert.deepEqual([...fonts], [own]);
});
