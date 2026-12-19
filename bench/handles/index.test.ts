// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the measurement page links the client's icon", () => {
  const page = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  assert.ok(page.includes('<link rel="icon" href="../../ui/icon.svg" type="image/svg+xml">'));
});
