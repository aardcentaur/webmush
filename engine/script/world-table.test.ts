// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Sanity checks on the signature table (engine/script/world-table.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { WORLD_IN_MODULE, WORLD_SIGNATURES } from "./world-table.ts";

test("480 functions bound (443 world, 37 utils), 11 more in C, every name once", () => {
  assert.equal(WORLD_SIGNATURES.length, 480);
  assert.equal(WORLD_IN_MODULE.length, 11);
  const keys = WORLD_SIGNATURES.map((s) => `${s.table}.${s.name}`);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(WORLD_SIGNATURES.filter((s) => s.table === "world").length, 443);
  assert.equal(WORLD_SIGNATURES.filter((s) => s.table === "utils").length, 37);
});
