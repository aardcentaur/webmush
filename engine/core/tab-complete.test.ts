// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { tabComplete, type TabCompleteInput, wordBeforeCaret } from "./tab-complete.ts";

function complete(line: string, o: Partial<TabCompleteInput> = {}) {
  return tabComplete({
    line,
    caret: o.caret ?? line.length,
    defaults: "",
    lines: [],
    maxLines: 200,
    lowerCase: false,
    space: false,
    ...o,
  });
}

test("the word before the caret: back to a space or a delimiter", () => {
  assert.deepEqual(wordBeforeCaret("kill gob", 8, 8), { start: 5, end: 8 });
  assert.deepEqual(wordBeforeCaret("say (hel", 8, 8), { start: 5, end: 8 });
  assert.deepEqual(wordBeforeCaret("a-b", 3, 3), { start: 0, end: 3 });
  // nothing to complete: an empty line, the start, after a space or delimiter, a selection
  assert.equal(wordBeforeCaret("", 0, 0), null);
  assert.equal(wordBeforeCaret("kill", 0, 0), null);
  assert.equal(wordBeforeCaret("kill ", 5, 5), null);
  assert.equal(wordBeforeCaret("look.", 5, 5), null);
  assert.equal(wordBeforeCaret("kill gob", 5, 8), null);
});

test("the newest line first, a longer word starting with the one typed, any case", () => {
  const lines = ["A Goblin snarls.", "The goblet is here.", "A goblin warrior"];
  assert.deepEqual(complete("kill gob", { lines }), { line: "kill Goblin", caret: 11 });
  // equal length does not count: the next word that is longer
  assert.deepEqual(complete("kill goblin", { lines: ["goblin goblins"] }), {
    line: "kill goblins",
    caret: 12,
  });
  // the found word runs to a space or delimiter, not only letters and digits
  assert.deepEqual(complete("x ab", { lines: ["(abc-def), more"] }), {
    line: "x abc-def",
    caret: 9,
  });
  // words are found at a letter or digit only
  assert.equal(complete("x -ab", { lines: ["-abc"] }), null);
  // nothing found: no change
  assert.equal(complete("kill zzz", { lines }), null);
});

test("the default words come first; tab_completion_lines bounds the search", () => {
  const lines = ["newest has warrior", "older has wardrobe"];
  assert.deepEqual(complete("war", { lines, defaults: "wardance\nwarp" }), {
    line: "wardance",
    caret: 8,
  });
  assert.deepEqual(complete("ward", { lines }), { line: "wardrobe", caret: 8 });
  assert.equal(complete("ward", { lines, maxLines: 1 }), null);
});

test("lower case and a space after when asked, and a space whenever the caret was inside a word", () => {
  const lines = ["The Dragon sleeps."];
  assert.deepEqual(complete("dr", { lines, lowerCase: true }), { line: "dragon", caret: 6 });
  assert.deepEqual(complete("dr", { lines, space: true }), { line: "Dragon ", caret: 7 });
  // the caret inside "drxx": the word before it is completed and a space follows
  assert.deepEqual(complete("drxx", { lines, caret: 2 }), { line: "Dragon xx", caret: 7 });
  // the caret before a space: as the option says
  assert.deepEqual(complete("dr go", { lines, caret: 2 }), { line: "Dragon go", caret: 6 });
});

test("plugins may change the word before the space is added", () => {
  const seen: string[] = [];
  const done = complete("dr", {
    lines: ["Dragon"],
    space: true,
    plugins: (w) => {
      seen.push(w);
      return w.toUpperCase();
    },
  });
  assert.deepEqual(seen, ["Dragon"]);
  assert.deepEqual(done, { line: "DRAGON ", caret: 7 });
});

test("bytes above 127 are not letters: a word starts at a letter but runs through them", () => {
  assert.deepEqual(complete("caf", { lines: ["un caf\xc3\xa9 noir"] }), {
    line: "caf\xc3\xa9",
    caret: 5,
  });
});
