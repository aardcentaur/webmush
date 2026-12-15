// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// WindowMenu's item string, read as CMiniWindow::Menu reads it, and each
// kind of answer turned into what MUSHclient returns.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MenuEntry } from "../../protocol/ask.ts";
import { MENU_ITEMS_MAX, menuResult, parseMenu } from "./menu.ts";

const show = (e: MenuEntry): string =>
  e.type === "item"
    ? `${e.checked ? "+" : ""}${e.disabled ? "^" : ""}${String.fromCharCode(...e.label)}`
    : e.type === "submenu"
      ? `>${String.fromCharCode(...e.label)}`
      : e.type === "end"
        ? "<"
        : "-";

test("items, separators, ticks, greyed items, sub-menus", () => {
  const m = parseMenu(" Look | - | +Tick | ^Grey | >More | Inner | < | ^+Both | | Last ")!;
  assert.equal(m.returnNumber, false);
  assert.deepEqual(m.align, { horizontal: "left", vertical: "top" });
  assert.deepEqual(m.entries.map(show), [
    "Look",
    "-",
    "+Tick",
    "^Grey",
    ">More",
    "Inner",
    "<",
    "+^Both",
    "-",
    "Last",
  ]);
  // greyed items are not numbered
  assert.deepEqual(m.labels, ["Look", "Tick", "Inner", "Last"]);
});

test("'!' returns the number; '~' sets the alignment", () => {
  const m = parseMenu("!~RBone|two")!;
  assert.equal(m.returnNumber, true);
  assert.deepEqual(m.align, { horizontal: "right", vertical: "bottom" });
  assert.deepEqual(m.labels, ["one", "two"]);
  assert.deepEqual(parseMenu("~cc|x")!.align, { horizontal: "centre", vertical: "centre" });
  // an unknown letter leaves that alignment; still two letters consumed
  assert.deepEqual(parseMenu("~xBy|z")!.align, { horizontal: "left", vertical: "bottom" });
  // too short for an alignment: taken as an item
  assert.deepEqual(parseMenu("~ab")!.labels, ["~ab"]);
});

test("a '<' at the top level is ignored; a trailing '|' adds a separator", () => {
  assert.deepEqual(parseMenu("<|a|")!.entries.map(show), ["a", "-"]);
});

test("no menu for an empty string or nothing after the prefixes", () => {
  assert.equal(parseMenu(""), null);
  assert.equal(parseMenu("!"), null);
  assert.equal(parseMenu("  "), null);
});

test("at most a hundred numbered items", () => {
  const m = parseMenu(Array.from({ length: 120 }, (_, i) => `i${i}`).join("|"))!;
  assert.equal(m.labels.length, MENU_ITEMS_MAX);
  assert.equal(m.entries.length, MENU_ITEMS_MAX);
});

test("answers: the label, the number with '!', empty for none or out of range", () => {
  const m = parseMenu("a|^b|c")!;
  assert.equal(menuResult(m, 1), "a");
  assert.equal(menuResult(m, 2), "c");
  assert.equal(menuResult(m, 3), "");
  assert.equal(menuResult(m, 0), "");
  assert.equal(menuResult(m, null), "");
  assert.equal(menuResult(parseMenu("!a|b")!, 2), "2");
});
