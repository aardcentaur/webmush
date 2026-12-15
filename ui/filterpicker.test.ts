// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The filter picker's list: what a filter keeps, the order, the choice
// selected at first, and the answers.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { FilterAsk } from "../protocol/ask.ts";
import { filterKeeps, trimFilter } from "../protocol/filter.ts";
import { filterChanged, filterChoice, listed, selectedAtFirst } from "./filterpicker.ts";
import { asciiBytes } from "./text.ts";

const b = asciiBytes;

const ask = (o: Partial<FilterAsk> = {}): FilterAsk => ({
  type: "filter",
  title: b("Filter"),
  filter: b(""),
  choices: [
    { key: b("s"), value: b("Sword") },
    { key: 2, value: b("axe") },
    { key: b("d"), value: b("Dagger") },
    { key: b("l"), value: b("Longsword") },
    { key: b("e"), value: b("") },
  ],
  noSort: false,
  shown: null,
  round: 0,
  ...o,
});

test("the filter is trimmed of C white space at both ends only", () => {
  assert.deepEqual(trimFilter(b(" \t sw o\r\n")), b("sw o"));
  assert.deepEqual(trimFilter(b("   ")), b(""));
});

test("a filter keeps text holding it, ASCII letters in either case, bytes above 127 as they are", () => {
  assert.ok(filterKeeps(b("Longsword"), b("SWORD")));
  assert.ok(filterKeeps(b("anything"), b("")));
  assert.ok(!filterKeeps(b("axe"), b("axes")));
  assert.ok(!filterKeeps(new Uint8Array([0xe9]), new Uint8Array([0xc9])), "é is not É");
});

test("without the script's own filter the page narrows and sorts the list", () => {
  assert.deepEqual(listed(ask(), "", "windows-1252"), [4, 1, 2, 3, 0]);
  assert.deepEqual(listed(ask(), "  SWORD ", "windows-1252"), [3, 0]);
  assert.deepEqual(listed(ask({ noSort: true }), "sword", "windows-1252"), [0, 3]);
});

test("with the script's own filter the page lists what the engine said, whatever is typed", () => {
  assert.deepEqual(listed(ask({ shown: [2, 1] }), "zzz", "windows-1252"), [1, 2]);
  assert.deepEqual(listed(ask({ shown: [2, 1], noSort: true }), "", "windows-1252"), [2, 1]);
  assert.deepEqual(listed(ask({ shown: [9, 0] }), "", "windows-1252"), [0], "unknown indexes go");
});

test("the only choice listed, or one whose text is the trimmed filter, starts selected", () => {
  const r = ask();
  assert.equal(selectedAtFirst(r, [3], "x", "windows-1252"), 3);
  assert.equal(selectedAtFirst(r, [3, 0], " Sword ", "windows-1252"), 0);
  assert.equal(selectedAtFirst(r, [3, 0], "sword", "windows-1252"), null, "exact means case too");
  assert.equal(selectedAtFirst(r, [], "", "windows-1252"), null);
});

test("the answers: an index, or the filter box's text in the world's encoding", () => {
  assert.deepEqual(filterChoice(2), { status: "answered", value: 2 });
  assert.deepEqual(filterChanged("é", "windows-1252"), {
    status: "answered",
    value: new Uint8Array([0xe9]),
  });
});
