// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The item editors' fields without the DOM: an item's attributes become
// the controls MUSHclient's dialogs show (packed style conditions
// unpacked), the player's edits become only the attributes that changed,
// and MUSHclient's dialog checks refuse what it refuses.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeTest,
  editorValues,
  ITEM_FIELDS,
  itemChanges,
  newItemValues,
  patternErrorText,
  patternFields,
} from "./items.ts";
import { asciiBytes, decodeBytes } from "./text.ts";

const t = asciiBytes;

test("every kind's fields have MUSHclient's labels and no key twice", () => {
  for (const [type, fields] of Object.entries(ITEM_FIELDS)) {
    const keys = fields.map((f) => f.key);
    assert.equal(new Set(keys).size, keys.length, type);
    for (const f of fields) assert.ok(f.label !== "" && f.section !== "", `${type}.${f.key}`);
  }
  const labels = ITEM_FIELDS.trigger.map((f) => f.label);
  for (const l of ["Trigger:", "Send:", "Send to:", "Sequence:", "Keep evaluating", "Label:"]) {
    assert.ok(labels.includes(l), l);
  }
});

test("a trigger's packed style conditions and styles are shown as separate controls", () => {
  // Match text colour red (1), back colour blue (4), must be bold, must not be italic;
  // make bold and underline.
  const match_style = 0x0080 | (1 << 4) | 0x0800 | (4 << 8) | 0x1000 | 0x0001 | 0x4000;
  const v = editorValues(
    "trigger",
    { match: t("You see *"), match_style, new_style: 0x0001 | 0x0002, sequence: 50, enabled: 1 },
    "windows-1252",
  );
  assert.equal(v["match"], "You see *");
  assert.equal(v["match_text_colour"], 2);
  assert.equal(v["match_back_colour"], 5);
  assert.equal(v["match_bold"], "on");
  assert.equal(v["match_italic"], "off");
  assert.equal(v["match_inverse"], "any");
  assert.equal(v["make_bold"], true);
  assert.equal(v["make_underline"], true);
  assert.equal(v["make_italic"], false);
  assert.equal(v["enabled"], true);
  assert.equal(v["sequence"], "50");
  // Packed again, as MUSHclient's dialog packs them.
  const r = itemChanges("trigger", v, null, "windows-1252");
  assert.ok("fields" in r);
  assert.equal(r.fields["match_style"], match_style);
  assert.equal(r.fields["new_style"], 3);
});

test("a new item sends every field with MUSHclient's defaults and no empty label", () => {
  const v = newItemValues("alias", "utf-8");
  v["match"] = "gt *";
  v["send"] = "say %1";
  const r = itemChanges("alias", v, null, "utf-8");
  assert.ok("fields" in r);
  assert.equal(decodeBytes(r.fields["match"] as Uint8Array, "utf-8"), "gt *");
  assert.equal(r.fields["sequence"], 100);
  assert.equal(r.fields["enabled"], true);
  assert.equal(r.fields["send_to"], 0);
  assert.equal("name" in r.fields, false);
  v["name"] = " greet ";
  const named = itemChanges("alias", v, null, "utf-8");
  assert.ok("fields" in named);
  assert.equal(decodeBytes(named.fields["name"] as Uint8Array, "utf-8"), "greet");
});

test("a change sends only what changed, the label too, and a packed field only when its controls changed", () => {
  // Bits the dialog does not show (a colour without its match flag) must survive an unrelated edit.
  const item = {
    name: t("hp"),
    match: t("hp *"),
    match_style: 3 << 4,
    sequence: 100,
    enabled: true,
  };
  const before = editorValues("trigger", item, "windows-1252");
  const after = { ...before, send: "drink", sequence: " 100 ", name: "other" };
  const r = itemChanges("trigger", after, before, "windows-1252");
  assert.ok("fields" in r);
  assert.deepEqual(Object.keys(r.fields), ["send", "name"]);
  // A label may be cleared after the item was added.
  const cleared = itemChanges("trigger", { ...before, name: "" }, before, "windows-1252");
  assert.ok("fields" in cleared);
  assert.deepEqual(cleared.fields, { name: t("") });
  // A variable's name stays as it was made.
  const v = editorValues("variable", { name: t("hp"), contents: t("1") }, "windows-1252");
  const vr = itemChanges("variable", { ...v, name: "mp", contents: "2" }, v, "windows-1252");
  assert.ok("fields" in vr);
  assert.deepEqual(Object.keys(vr.fields), ["contents"]);
  const styled = itemChanges("trigger", { ...before, make_italic: true }, before, "windows-1252");
  assert.ok("fields" in styled);
  assert.deepEqual(styled.fields, { new_style: 4 });
  const nothing = itemChanges("trigger", { ...before }, before, "windows-1252");
  assert.deepEqual(nothing, { fields: {} });
});

test("a timer's choice of every or at is a flag, its seconds may have fractions", () => {
  const v = newItemValues("timer", "windows-1252");
  Object.assign(v, { at_time: 0, every_second: "2.5", send: "look" });
  const r = itemChanges("timer", v, null, "windows-1252");
  assert.ok("fields" in r);
  assert.equal(r.fields["at_time"], false);
  assert.equal(r.fields["every_second"], 2.5);
  const at = itemChanges("timer", { ...v, at_time: 1, at_hour: "23" }, null, "windows-1252");
  assert.ok("fields" in at && at.fields["at_time"] === true && at.fields["at_hour"] === 23);
});

test("what MUSHclient's dialogs refuse is refused before sending", () => {
  const trig = { ...newItemValues("trigger", "utf-8"), match: "x" };
  const problem = (type: Parameters<typeof itemChanges>[0], v: Record<string, unknown>) => {
    const r = itemChanges(type, v as never, null, "utf-8");
    return "problem" in r ? r.problem : null;
  };
  assert.match(problem("trigger", { ...trig, sequence: "10001" }) ?? "", /Sequence: .*0 to 10000/);
  assert.match(problem("trigger", { ...trig, sequence: "1.5" }) ?? "", /whole number/);
  assert.match(problem("trigger", { ...trig, match: "" }) ?? "", /cannot be empty/);
  assert.match(problem("trigger", { ...trig, name: "9lives" }) ?? "", /label must start/);
  assert.match(problem("trigger", { ...trig, send_to: 9 }) ?? "", /variable's name/);
  assert.match(problem("trigger", { ...trig, lines_to_match: "201" }) ?? "", /0 to 200/);
  const timer = { ...newItemValues("timer", "utf-8"), send: "x" };
  assert.match(problem("timer", timer) ?? "", /interval must be greater than zero/);
  assert.match(
    problem("timer", { ...timer, every_second: "5", offset_second: "5" }) ?? "",
    /offset must be less/,
  );
  assert.match(problem("timer", { ...timer, every_second: "5", send: "" }) ?? "", /blank/);
  assert.equal(problem("timer", { ...timer, every_second: "5" }), null);
  assert.match(problem("variable", { name: "", contents: "" }) ?? "", /name must start/);
});

test("a pattern test: the fields it sends, what it found in words, where PCRE stopped", () => {
  const fields = patternFields(
    "trigger",
    { match: "You see *", regexp: false, ignore_case: true, multi_line: false },
    "windows-1252",
  );
  assert.equal(decodeBytes(fields["match"] as Uint8Array, "windows-1252"), "You see *");
  assert.equal(fields["ignore_case"], true);
  assert.equal(fields["multi_line"], false);
  assert.equal("multi_line" in patternFields("alias", { match: "x" }, "utf-8"), false);
  assert.deepEqual(
    describeTest(
      {
        matched: true,
        wildcards: [asciiBytes("You see a cat"), asciiBytes("a cat")],
        named: [{ name: asciiBytes("what"), value: asciiBytes("a cat") }],
        problem: null,
      },
      "windows-1252",
    ),
    ["Matched.", "%1 = “a cat”", "%<what> = “a cat”"],
  );
  assert.deepEqual(
    describeTest({ matched: false, wildcards: [], named: [], problem: null }, "utf-8"),
    ["No match."],
  );
  assert.deepEqual(patternErrorText("missing )", 3, "a(b", true), [
    "The pattern does not compile: missing ) (at character 4).",
    "a(b",
    "   ^",
  ]);
});
