// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The World panel's tree: its rows in MUSHclient's order, which open and
// which cannot, the keys of the ARIA tree pattern, and the changed mark.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  groupKey,
  groupOfPage,
  openFor,
  OPTIONS_PAGE_NAME,
  pageKey,
  rowLabel,
  rowMark,
  stopRow,
  treeKey,
  treeRows,
} from "./configtree.ts";

const NONE: ReadonlySet<string> = new Set();

test("the rows: MUSHclient's groups and pages in its order, then Plugins and the options page", () => {
  const rows = treeRows(NONE);
  assert.deepEqual(
    rows.map((r) => `${"  ".repeat(r.level - 1)}${r.name}`),
    [
      "General",
      "  IP address",
      "  Connecting",
      "  Logging",
      "  Timers",
      "  Info",
      "  Notes",
      "Appearance",
      "  Output",
      "  MXP / Pueblo",
      "  ANSI Colour",
      "  Custom Colour",
      "  Triggers",
      "Input",
      "  Commands",
      "  Aliases",
      "  Keypad",
      "  Macros",
      "  Auto Say",
      "  Paste",
      "  Send",
      "Scripting",
      "  Scripts",
      "  Variables",
      "Plugins",
      OPTIONS_PAGE_NAME,
    ],
  );
  // Chat and Printing are left out altogether.
  assert.ok(!rows.some((r) => r.name === "Chat" || r.name === "Printing"));
});

test("each row's state: pages that open, pages not built (disabled, with a reason), groups", () => {
  const rows = treeRows(NONE);
  const by = (name: string) => rows.find((r) => r.name === name)!;
  // Every page in the tree is built now: none is disabled.
  assert.deepEqual(
    rows.filter((r) => r.disabled).map((r) => r.name),
    [],
  );
  assert.equal(by("ANSI Colour").page, "ansiColour");
  assert.equal(by("ANSI Colour").command, "ConfigureColours");
  assert.equal(by("Custom Colour").page, "customColour");
  assert.equal(by("Custom Colour").command, "ConfigureCustomColours");
  assert.equal(by("Output").page, "output");
  assert.equal(by("Info").page, "info");
  assert.equal(by("Info").disabled, false);
  assert.equal(by("Info").command, "Info");
  assert.equal(by("Keypad").page, "keypad");
  assert.equal(by("Keypad").disabled, false);
  assert.equal(by("Keypad").command, "ConfigureKeypad");
  assert.equal(by("Output").command, "ConfigureOutput");
  assert.equal(by("Triggers").page, "trigger");
  assert.equal(by("Macros").page, "macro");
  assert.equal(by("Plugins").page, "plugins");
  assert.equal(by(OPTIONS_PAGE_NAME).page, "options");
  assert.equal(by("General").kind, "group");
  assert.equal(by("General").expanded, true);
  assert.equal(by("IP address").parent, groupKey("General"));
  assert.deepEqual([by("General").setSize, by("General").position], [6, 1]);
  assert.deepEqual([by("Plugins").setSize, by("Plugins").position], [6, 5]);
  assert.deepEqual([by("Notes").setSize, by("Notes").position], [6, 6]);
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length, "keys are unique");
});

test("a closed group hides its pages; showing a page opens its group", () => {
  const closed = new Set([groupKey("Input")]);
  const rows = treeRows(closed);
  assert.ok(!rows.some((r) => r.name === "Commands"));
  assert.equal(rows.find((r) => r.name === "Input")?.expanded, false);
  assert.equal(groupOfPage("commands"), groupKey("Input"));
  assert.equal(groupOfPage("plugins"), null);
  assert.ok(!openFor(closed, "commands").has(groupKey("Input")));
  assert.ok(openFor(closed, "plugins").has(groupKey("Input")));
});

test("the keys: Up, Down, Home, End, Right, Left, Enter and Space", () => {
  const rows = treeRows(NONE);
  const k = (from: string | null, key: string) => treeKey(rows, from, key);
  const general = groupKey("General");
  assert.deepEqual(k(null, "ArrowDown"), { focus: general, action: "move" });
  assert.deepEqual(k(general, "ArrowDown"), { focus: pageKey("general"), action: "move" });
  assert.deepEqual(k(general, "ArrowUp"), { focus: general, action: "move" }, "stays at the top");
  assert.deepEqual(k(pageKey("connecting"), "Home"), { focus: general, action: "move" });
  assert.deepEqual(k(general, "End"), { focus: pageKey("options"), action: "move" });
  assert.deepEqual(k(pageKey("options"), "ArrowDown"), {
    focus: pageKey("options"),
    action: "move",
  });
  // Right moves into an open group; Left goes back up, then closes it.
  assert.deepEqual(k(general, "ArrowRight"), { focus: pageKey("general"), action: "move" });
  assert.deepEqual(k(pageKey("general"), "ArrowLeft"), { focus: general, action: "move" });
  assert.deepEqual(k(general, "ArrowLeft"), { focus: general, action: "toggle" });
  const closed = treeRows(new Set([general]));
  assert.deepEqual(treeKey(closed, general, "ArrowRight"), { focus: general, action: "toggle" });
  // Enter and Space open a page or a group; a page not built does nothing.
  assert.deepEqual(k(pageKey("output"), "Enter"), { focus: pageKey("output"), action: "open" });
  assert.deepEqual(k(pageKey("output"), " "), { focus: pageKey("output"), action: "open" });
  assert.deepEqual(k(general, "Enter"), { focus: general, action: "toggle" });
  assert.deepEqual(k(pageKey("ansiColour"), "Enter"), {
    focus: pageKey("ansiColour"),
    action: "open",
  });
  // A page not built does nothing on Enter but still takes the focus.
  const soon = treeKey(
    [{ ...rows[0]!, key: "soon:x", kind: "page", page: null, disabled: true, expanded: null }],
    "soon:x",
    "Enter",
  );
  assert.deepEqual(soon, { focus: "soon:x", action: "move" });
  assert.deepEqual(k(pageKey("logging"), "ArrowDown"), { focus: pageKey("timer"), action: "move" });
  assert.deepEqual(k(pageKey("timer"), "ArrowDown"), { focus: pageKey("info"), action: "move" });
  assert.deepEqual(k(pageKey("mxp"), "ArrowDown"), {
    focus: pageKey("ansiColour"),
    action: "move",
  });
  assert.equal(k(general, "a"), null);
});

test("one Tab stop: the page shown, else the first row; the changed mark and name", () => {
  const rows = treeRows(NONE);
  assert.equal(stopRow(rows, pageKey("output")), pageKey("output"));
  assert.equal(stopRow(rows, "page:nowhere"), groupKey("General"));
  assert.equal(
    stopRow(treeRows(new Set([groupKey("Appearance")])), pageKey("output")),
    groupKey("General"),
  );
  const output = rows.find((r) => r.page === "output")!;
  assert.equal(rowLabel(output, true), "Output, changed");
  assert.equal(rowLabel(output, false), "Output");
  assert.equal(rowMark(true), " *");
  assert.equal(rowMark(false), "");
});
