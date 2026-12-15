// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The replay's options: the telnet options the plugins agree to, given once
// or several times.

import assert from "node:assert/strict";
import { test } from "node:test";
import { agreeList, parseArgs } from "./replay.mjs";

test("--agree: the default, one list, several flags, spaces, none, and refusals", () => {
  assert.deepEqual(parseArgs([]).setup.agree, [201]);
  assert.deepEqual(parseArgs(["--agree", "102"]).setup.agree, [102]);
  assert.deepEqual(parseArgs(["--agree", "201,102"]).setup.agree, [201, 102]);
  assert.deepEqual(parseArgs(["--agree", "201", "--agree", "102,24"]).setup.agree, [201, 102, 24]);
  assert.deepEqual(parseArgs(["--agree", "201 102", "--agree", "201"]).setup.agree, [201, 102]);
  assert.deepEqual(parseArgs(["--agree", "none"]).setup.agree, []);
  assert.deepEqual(parseArgs(["--agree", "102", "a.jsonl"]).files, ["a.jsonl"]);
  assert.throws(() => agreeList("gmcp"), /gmcp is not a telnet option/);
  assert.throws(() => agreeList("300"), /300 is not a telnet option/);
  assert.throws(() => parseArgs(["--agree"]), /needs a list/);
  assert.throws(() => agreeList(","), /needs a list/);
});
