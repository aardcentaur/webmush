// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Find in the scrollback; the text a copy gives; scroll lock; the page's timings.

import assert from "node:assert/strict";
import { test } from "node:test";
import { copyText } from "./copy.ts";
import { findIn, findPattern } from "./find.ts";
import { ScrollLock } from "./scrolllock.ts";
import { Stats } from "./stats.ts";

const lines = [
  { id: 10, text: "You see a goblin." },
  { id: 11, text: "The goblin hits you. The goblin misses you." },
  { id: 12, text: "Exits: north" },
];

const pattern = (text: string, extra = {}) => {
  const p = findPattern({ text, matchCase: false, regex: false, up: true, ...extra });
  assert.ok(p instanceof RegExp, String(p));
  return p;
};

test("searching up starts at the newest line and walks to older matches, then runs out", () => {
  const p = pattern("goblin");
  const first = findIn(lines, p, true, null);
  assert.deepEqual(first, { id: 11, start: 25, end: 31 });
  const second = findIn(lines, p, true, first);
  assert.deepEqual(second, { id: 11, start: 4, end: 10 });
  const third = findIn(lines, p, true, second);
  assert.deepEqual(third, { id: 10, start: 10, end: 16 });
  assert.equal(findIn(lines, p, true, third), null);
});

test("searching down starts at the oldest line", () => {
  const p = pattern("goblin");
  const first = findIn(lines, p, false, null);
  assert.deepEqual(first, { id: 10, start: 10, end: 16 });
  assert.deepEqual(findIn(lines, p, false, first), { id: 11, start: 4, end: 10 });
});

test("case is ignored unless asked; special characters are plain text unless a regular expression", () => {
  assert.equal(findIn(lines, pattern("EXITS"), true, null)?.id, 12);
  assert.equal(findIn(lines, pattern("EXITS", { matchCase: true }), true, null), null);
  assert.equal(findIn(lines, pattern("goblin."), true, null)?.id, 10);
  assert.deepEqual(findIn(lines, pattern("^exits: (\\w+)$", { regex: true }), true, null), {
    id: 12,
    start: 0,
    end: 12,
  });
});

test("an empty query or a broken expression is a sentence, not a search", () => {
  assert.equal(
    findPattern({ text: "", matchCase: false, regex: false, up: true }),
    "Type something to find.",
  );
  const bad = findPattern({ text: "(", matchCase: false, regex: true, up: true });
  assert.ok(typeof bad === "string" && bad.startsWith("That is not a regular expression"));
});

test("a pattern that can match nothing does not loop", () => {
  const p = pattern("q*", { regex: true });
  assert.equal(findIn(lines, p, true, null), null);
});

test("copy: line endings only after lines that really ended, none after the last", () => {
  assert.equal(
    copyText([
      { text: "lin", ended: true },
      { text: "a long line the engine ", ended: false },
      { text: "wrapped", ended: true },
      { text: "pro", ended: true },
    ]),
    "lin\na long line the engine wrapped\npro",
  );
  assert.equal(copyText([{ text: "one", ended: true }]), "one");
  assert.equal(copyText([]), "");
});

test("scroll lock: following until scrolled up, counting lines below, following again at the bottom", () => {
  const lock = new ScrollLock();
  lock.added(5);
  assert.deepEqual([lock.following, lock.unseen], [true, 0]);
  lock.scrolled(false);
  lock.added(3);
  lock.added(4);
  assert.deepEqual([lock.following, lock.unseen], [false, 7]);
  lock.scrolled(false);
  assert.equal(lock.unseen, 7);
  lock.scrolled(true);
  assert.deepEqual([lock.following, lock.unseen], [true, 0]);
  lock.scrolled(false);
  lock.added(1);
  lock.bottom();
  assert.deepEqual([lock.following, lock.unseen], [true, 0]);
});

test("stats keep the latest samples and summarise them", () => {
  const s = new Stats(4);
  for (const ms of [9, 1, 2, 3, 4]) s.note("frame", ms, 10);
  const sum = s.summary("frame");
  assert.deepEqual(sum, { count: 4, items: 40, median: 3, p90: 4, max: 4 });
  assert.equal(s.summary("none").count, 0);
});
