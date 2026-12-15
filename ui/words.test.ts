// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The scroll-lock button's words and when it shows.

import assert from "node:assert/strict";
import { test } from "node:test";
import { describeUnseen, scrollNotice } from "./words.ts";

test("the button is hidden at zero new lines, shown at one, and the count's words are unchanged", () => {
  assert.equal(scrollNotice(false, 0), null);
  assert.equal(scrollNotice(false, 1), "1 new line below: go to the newest");
  assert.equal(scrollNotice(false, 26), "26 new lines below: go to the newest");
  assert.equal(scrollNotice(false, 1234), "1,234 new lines below: go to the newest");
  assert.equal(describeUnseen(2), "2 new lines below: go to the newest");
});

test("the button is hidden while the view follows the newest line", () => {
  assert.equal(scrollNotice(true, 0), null);
  assert.equal(scrollNotice(true, 5), null);
});
