// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The sizes of tables.ts's entity and colour tables, and the flags of two world options.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as T from "./tables.ts";

test("the tables have the sizes MUSHclient 5.07 has", () => {
  assert.equal(T.GLOBAL_ENTITIES.length, 101);
  assert.equal(T.COLOUR_NAMES.length, 148);
  assert.ok(T.ALPHA_OPTIONS.some((o) => o.name === "password" && (o.flags & 0x4) !== 0));
  assert.ok(T.ALPHA_OPTIONS.some((o) => o.name === "id" && (o.flags & 0x10) !== 0));
});
