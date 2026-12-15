// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { asksCompletion, byteCaret, completionEdit, type LineState } from "./tabcomplete.ts";
import { encodeText } from "./text.ts";

const tab = { key: "Tab", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
const line = (value: string, caret = value.length, from = caret, masked = false): LineState => ({
  value,
  selectionStart: from,
  selectionEnd: caret,
  masked,
});

test("Tab asks only with a word before the caret; otherwise the browser moves the focus", () => {
  assert.equal(asksCompletion(tab, line("kill gob")), true);
  assert.equal(asksCompletion(tab, line("say (he")), true);
  // nothing to complete: the focus moves on
  assert.equal(asksCompletion(tab, line("")), false);
  assert.equal(asksCompletion(tab, line("kill ")), false);
  assert.equal(asksCompletion(tab, line("look.")), false);
  assert.equal(asksCompletion(tab, line("kill", 0)), false);
  assert.equal(asksCompletion(tab, line("kill gob", 8, 5)), false, "a selection");
  // Shift+Tab, and Tab with a modifier, are always the browser's
  assert.equal(asksCompletion({ ...tab, shiftKey: true }, line("kill gob")), false);
  assert.equal(asksCompletion({ ...tab, ctrlKey: true }, line("kill gob")), false);
  assert.equal(asksCompletion({ ...tab, altKey: true }, line("kill gob")), false);
  assert.equal(asksCompletion({ ...tab, metaKey: true }, line("kill gob")), false);
  // masked for a password: never asked, so the line never goes to the engine for it
  assert.equal(asksCompletion(tab, line("hunter", 6, 6, true)), false);
  assert.equal(asksCompletion({ ...tab, key: "a" }, line("kill gob")), false);
});

test("the caret goes to the engine as a byte offset in the world's encoding", () => {
  assert.equal(byteCaret("café x", 4, "utf-8"), 5);
  assert.equal(byteCaret("café x", 4, "windows-1252"), 4);
});

test("the answer replaces the word, or is dropped when the line changed meanwhile", () => {
  const asked = line("kill gob now", 8);
  const answer = { line: encodeText("kill Goblin now", "utf-8"), caret: 11 };
  assert.deepEqual(completionEdit(asked, asked, answer, "utf-8"), {
    start: 5,
    end: 8,
    text: "Goblin",
    caret: 11,
  });
  assert.equal(completionEdit(asked, line("kill gobx now", 9), answer, "utf-8"), null);
  assert.equal(completionEdit(asked, line("kill gob now", 7), answer, "utf-8"), null);
  assert.equal(completionEdit(asked, { ...asked, masked: true }, answer, "utf-8"), null);
  // characters beyond one byte: the caret counted back in characters
  const cafe = line("un ca");
  const done = { line: encodeText("un café ", "utf-8"), caret: 9 };
  assert.deepEqual(completionEdit(cafe, cafe, done, "utf-8"), {
    start: 3,
    end: 5,
    text: "café ",
    caret: 8,
  });
});
