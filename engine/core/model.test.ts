// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The world model: options, item defaults and rules, plugin order, and the
// text conversions MUSHclient applies to match and send text.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ALIAS_DEFAULTS, TIMER_DEFAULTS, TRIGGER_DEFAULTS } from "./model.ts";
import { WorldOptionsStore } from "./options.ts";
import {
  convertToRegularExpression,
  evaluateSpeedwalk,
  fixSendText,
  fixupEscapeSequences,
  isValidLabel,
  matchState,
} from "./text.ts";
import { harness, header } from "./testing.test.ts";

test("options read with MUSHclient's defaults, booleans as 0 or 1, and are set within their ranges", () => {
  const o = new WorldOptionsStore("0123456789abcdef01234567");
  assert.equal(o.getNumber("wrap_column"), 80);
  assert.equal(o.getNumber("max_output_lines"), 5000);
  assert.equal(o.getNumber("enable_triggers"), 1);
  assert.equal(o.getNumber(" Display_My_Input "), 1, "names are trimmed and lower-cased");
  assert.equal(o.getNumber("no such option"), null);
  assert.equal(o.getAlpha("speed_walk_prefix"), "#");
  assert.equal(o.getAlpha("id"), "0123456789abcdef01234567");
  assert.equal(o.setNumber("wrap_column", 10), 30026);
  assert.equal(o.setNumber("wrap_column", 120), 0);
  assert.equal(o.getNumber("wrap_column"), 120);
  assert.equal(o.setNumber("nonsense", 1), 30025);
  assert.equal(o.setNumber("port", 23, true), 30032, "a plugin may not change the port");
  assert.equal(o.setAlpha("command_stack_character", ";;"), 30026);
  assert.equal(o.setAlpha("notes", "a\r\nb"), 0);
  assert.equal(o.getAlpha("notes"), "a\r\nb");
  assert.equal(o.setAlpha("name", "a\r\nb"), 0);
  assert.equal(o.getAlpha("name"), "ab", "single-line options lose line breaks");
});

test("a password is never held: it reads as empty and a plugin cannot read it at all", () => {
  const o = new WorldOptionsStore("");
  assert.equal(o.setAlpha("password", "secret"), 0);
  assert.equal(o.getAlpha("password"), "");
  assert.equal(o.getAlpha("password", true), null);
  assert.equal(JSON.stringify(o).includes("secret"), false);
});

test("items take MUSHclient's defaults", () => {
  assert.equal(TRIGGER_DEFAULTS.sequence, 100);
  assert.equal(TRIGGER_DEFAULTS.enabled, true);
  assert.equal(TRIGGER_DEFAULTS.send_to, 0);
  assert.equal(ALIAS_DEFAULTS.sequence, 100);
  assert.equal(TIMER_DEFAULTS.at_time, false);
  const h = harness({ start: false, connect: false });
  const added = h.core.model.triggers.add({ match: "x" });
  assert.equal(added.code, 0);
  assert.match(added.internalName, /^\*trigger\d{10}$/);
});

test("item rules: bad labels, duplicates, empty match text, bad patterns, labels filed lower-case", () => {
  const h = harness({ start: false, connect: false });
  const t = h.core.model.triggers;
  assert.equal(t.add({ name: "1bad", match: "x" }).code, 30008);
  assert.equal(t.add({ name: "Good", match: "x" }).internalName, "good");
  assert.equal(t.add({ name: "good", match: "y" }).code, 30006);
  assert.equal(t.add({ name: "good", match: "y" }, { replace: true }).code, 0);
  assert.equal(t.get("good")?.fields.match, "y");
  assert.equal(t.add({ name: "empty", match: "" }).code, 30007);
  assert.equal(t.add({ name: "broken", match: "(", regexp: true }).code, 30021);
  assert.equal(t.delete("nothing"), 30005);
  assert.equal(
    h.core.model.timers.add({ name: "zero" }).code,
    30022,
    "an interval timer needs an interval",
  );
});

test("a pattern that does not compile is refused with PCRE's message and offset", () => {
  const h = harness({ start: false, connect: false });
  const t = h.core.model.triggers;
  assert.deepEqual(t.add({ name: "broken", match: "a(b", regexp: true }), {
    code: 30021,
    internalName: "broken",
    pattern: { message: "missing )", offset: 3 },
  });
  const ok = t.add({ name: "fine", match: "x" });
  assert.equal(ok.pattern, undefined);
  const a = h.core.model.aliases;
  assert.deepEqual(a.add({ match: "[", regexp: true }).pattern, {
    message: "missing terminating ] for character class",
    offset: 1,
  });
  // a refusal for another reason carries no pattern failure
  assert.deepEqual(t.add({ name: "1bad", match: "(", regexp: true }), {
    code: 30008,
    internalName: "",
  });
  // editing: the item keeps its pattern and fields
  const edited = t.edit("fine", { match: "(?<", regexp: true, send: "never" });
  assert.equal(edited.code, 30021);
  assert.equal(edited.pattern?.offset, 3);
  assert.match(edited.pattern?.message ?? "", /group name|syntax error|unrecognized/);
  assert.equal(t.get("fine")?.fields.match, "x");
  assert.equal(t.get("fine")?.fields.send, "");
  // `update` (the scripts' way) gives the code alone
  assert.equal(t.update("fine", { match: "(", regexp: true }), 30021);
});

test("editing a label as MUSHclient's dialog does: given, changed, cleared, checked", () => {
  const h = harness({ start: false, connect: false });
  const t = h.core.model.triggers;
  const unnamed = t.add({ match: "one" }).internalName;
  t.add({ name: "Taken", match: "two" });
  // an item with no label gets one, and is filed under it
  assert.deepEqual(t.edit(unnamed, { name: "  First  ", send: "hi" }), {
    code: 0,
    internalName: "first",
  });
  assert.equal(t.get(unnamed), undefined);
  assert.equal(t.get("first")?.fields.name, "First");
  assert.equal(t.get("first")?.fields.send, "hi");
  assert.equal(t.get("first")?.internalName, "first");
  // only the case changes: the same name
  assert.deepEqual(t.edit("first", { name: "FIRST" }), { code: 0, internalName: "first" });
  assert.equal(t.get("first")?.fields.name, "FIRST");
  // another item's label, in any case, is refused; so is an invalid one
  assert.deepEqual(t.edit("first", { name: "taken" }), { code: 30006, internalName: "first" });
  assert.deepEqual(t.edit("first", { name: "no good" }), { code: 30008, internalName: "first" });
  assert.deepEqual(t.edit("first", { name: "*star" }), { code: 30008, internalName: "first" });
  assert.equal(t.get("first")?.fields.name, "FIRST");
  // changed
  assert.deepEqual(t.edit("first", { name: "second" }), { code: 0, internalName: "second" });
  assert.deepEqual(t.names(), ["second", "taken"]);
  // cleared: a made-up name
  const cleared = t.edit("second", { name: "" });
  assert.equal(cleared.code, 0);
  assert.match(cleared.internalName, /^\*trigger\d{10}$/);
  assert.equal(t.get(cleared.internalName)?.fields.name, "");
  // still unlabelled: the same name
  assert.deepEqual(t.edit(cleared.internalName, { name: " " }), {
    code: 0,
    internalName: cleared.internalName,
  });
  // a refused change of another field leaves the label as it was
  assert.equal(t.edit("taken", { name: "renamed", match: "" }).code, 30007);
  assert.equal(t.get("taken")?.fields.name, "Taken");
  assert.equal(t.edit("missing", { name: "x" }).code, 30005);
  // the scripts' update never changes a label
  assert.equal(t.update("taken", { name: "other" } as never), 0);
  assert.equal(t.get("taken")?.fields.name, "Taken");
  // aliases and timers alike
  const al = h.core.model.aliases;
  const an = al.add({ match: "go" }).internalName;
  assert.deepEqual(al.edit(an, { name: "go_alias" }), { code: 0, internalName: "go_alias" });
  assert.deepEqual(al.edit("go_alias", { name: "Go_Alias" }), {
    code: 0,
    internalName: "go_alias",
  });
  const tm = h.core.model.timers;
  const tn = tm.add({ every_second: 5 }).internalName;
  assert.match(tn, /^\*timer/);
  assert.deepEqual(tm.edit(tn, { name: "tick" }), { code: 0, internalName: "tick" });
  assert.match(tm.edit("tick", { name: "" }).internalName, /^\*timer/);
});

test("plugins are listed by sequence, ties in load order; the world's id is the one given", () => {
  const h = harness({
    connect: false,
    worldId: "fedcba9876543210fedcba98",
    plugins: [
      { id: "b", sequence: 10 },
      { id: "a", sequence: 5 },
      { id: "c", sequence: 10 },
      { id: "d", sequence: -1 },
    ],
  });
  assert.deepEqual(
    h.core.model.plugins.map((p) => p.id),
    ["d", "a", "b", "c"],
  );
  assert.equal(h.core.model.worldId, "fedcba9876543210fedcba98");
  assert.equal(h.core.beginPlugin(header("a", "again")), 30031, "the same id twice is refused");
});

test("variables are byte strings, filed under lower-cased names", () => {
  const h = harness({ start: false, connect: false });
  h.core.model.variables.set("HP", "\xff\x00\x80");
  assert.equal(h.core.model.variables.get("hp"), "\xff\x00\x80");
  assert.deepEqual(h.core.model.variables.names(), ["hp"]);
});

test("match text becomes a regular expression as MUSHclient converts it", () => {
  assert.equal(convertToRegularExpression("You see *."), "^You see (.*?)\\.$");
  assert.equal(convertToRegularExpression("a\tb\nc [d]"), "^a\\x09b\\nc \\[d\\]$");
  assert.equal(convertToRegularExpression("caf\xe9"), "^caf\xe9$");
});

test("escape sequences in send text", () => {
  assert.equal(fixupEscapeSequences("a\\nb\\tc\\x41\\q\\\\"), "a\nb\tcAq\\");
  assert.equal(fixupEscapeSequences("cut\\x00here"), "cut");
  // A backslash with nothing after it is kept.
  assert.equal(fixupEscapeSequences("\\"), "\\");
  assert.equal(fixupEscapeSequences("say \\n\\"), "say \n\\");
  assert.equal(fixupEscapeSequences("a\\\0b"), "a\\");
});

test("send text expansion: wildcards, names, variables, %%, %N", () => {
  const h = harness({ start: false, connect: false });
  const added = h.core.model.triggers.add({ match: "^(?<who>\\w+) (\\d+)$", regexp: true });
  const regex = h.core.model.triggers.get(added.internalName)?.regex;
  assert.ok(regex !== null && regex !== undefined);
  const subject = "Bob 42";
  const offsets = new Int32Array([0, 6, 0, 3, 4, 6]);
  const state = matchState(regex, subject, offsets);
  const vars: Record<string, string> = { hp: "10" };
  const ctx = {
    sendTo: 0,
    match: state,
    lowerWildcards: false,
    expandVariables: true,
    expandWildcards: true,
    fixRegexps: false,
    isRegexp: false,
    throwErrors: false,
    name: "trig",
    variable: (n: string) => vars[n],
  };
  assert.equal(
    fixSendText("%1 %2 %<who> %0 %% %N @hp @@ @missing", ctx),
    "Bob 42 Bob Bob 42 % trig 10 @ ",
  );
  assert.equal(fixSendText('say "%1"', { ...ctx, sendTo: 12 }), 'say "Bob"');
  assert.throws(() => fixSendText("@missing", { ...ctx, throwErrors: true }));
});

test("labels and speedwalks", () => {
  assert.equal(isValidLabel("abc_1"), true);
  assert.equal(isValidLabel("a.b"), false);
  assert.equal(isValidLabel("a.b", true), true);
  assert.equal(
    evaluateSpeedwalk("3n {comment} 2(ne/sw) f cn", "x"),
    "north\r\nnorth\r\nnorth\r\nne\r\nne\r\nx\r\nclose north\r\n",
  );
  // MUSHclient's message for a bad direction itself starts with "*", so it comes back with two.
  assert.equal(evaluateSpeedwalk("q", "").slice(0, 2), "**");
  assert.equal(evaluateSpeedwalk("100n", ""), "*Speed walk counter exceeds 99");
  assert.equal(evaluateSpeedwalk("3", ""), "*Speed walk counter not followed by an action");
});
