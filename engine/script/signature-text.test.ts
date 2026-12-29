// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The one-line notation for a signature (signature-text.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSignature } from "./signature-text.ts";

test("arguments: letters, flags, optional ones and their defaults", () => {
  assert.deepStrictEqual(parseSignature("utils.callbackslist()"), {
    table: "utils",
    name: "callbackslist",
    args: [],
    order: [],
    variadic: null,
  });
  assert.deepStrictEqual(parseSignature('utils.appendtonotepad(s!, sN, b?=false, s!?="a, b)")'), {
    table: "utils",
    name: "appendtonotepad",
    args: [
      { kind: "string", stock: true },
      { kind: "string", name: true },
      { kind: "optional boolean", default: false },
      { kind: "optional string", stock: true, default: "a, b)" },
    ],
    order: [1, 2, 3, 4],
    variadic: null,
  });
  assert.deepStrictEqual(parseSignature("utils.utf8sub(sW!, n!i, n!i?=-1, n?=0.1, n?)").args, [
    { kind: "string", whole: true, stock: true },
    { kind: "number", stock: true, integer: true },
    { kind: "optional number", stock: true, integer: true, default: -1 },
    { kind: "optional number", default: 0.1 },
    { kind: "optional number" },
  ]);
});

test("order: left to right, right to left, a list, and arguments no check reads", () => {
  assert.deepStrictEqual(parseSignature("world.SetVariable(s, s) <").order, [2, 1]);
  assert.deepStrictEqual(parseSignature("world.ArrayImport(s, a, a) @1,3,2").order, [1, 3, 2]);
  const choose = parseSignature("utils.filepicker(s!, _, b?=false, _)");
  assert.deepStrictEqual(choose.args[1], { kind: "any" });
  assert.deepStrictEqual(choose.order, [1, 3]);
  assert.deepStrictEqual(parseSignature("world.SetOption(s, a) <").order, [2, 1]);
});

test("further arguments: joined, each, in groups and passed through", () => {
  const note = parseSignature("world.Note(concat)");
  assert.deepStrictEqual(note.variadic, { kind: "concat", from: 1, separator: "" });
  assert.deepStrictEqual(note.order, ["variadic"]);

  const append = parseSignature("world.AppendToNotepad(s, concat) <");
  assert.deepStrictEqual(append.variadic, { kind: "concat", from: 2, separator: "" });
  assert.deepStrictEqual(append.order, ["variadic", 1]);
  assert.deepStrictEqual(parseSignature("world.X(s, concat) @v,1").order, ["variadic", 1]);

  const ansi = parseSignature("world.ANSI(each n)");
  assert.deepStrictEqual(ansi.variadic, { kind: "repeat", from: 1, each: { kind: "number" } });

  const colour = parseSignature('world.ColourNote(groups(s?="", s?="", s)<)');
  assert.deepStrictEqual(colour.variadic, {
    kind: "groups",
    from: 1,
    group: [
      { kind: "optional string", default: "" },
      { kind: "optional string", default: "" },
      { kind: "string" },
    ],
    order: [3, 2, 1],
  });
  assert.deepStrictEqual(colour.order, ["variadic"]);
  assert.deepStrictEqual(parseSignature("world.X(groups(s, n))").variadic, {
    kind: "groups",
    from: 1,
    group: [{ kind: "string" }, { kind: "number" }],
    order: [1, 2],
  });

  // What is passed through is not checked, so it is not in the order.
  const call = parseSignature("world.CallPlugin(sN, s, _, rest@3)");
  assert.deepStrictEqual(call.variadic, { kind: "pass-through", from: 3 });
  assert.deepStrictEqual(call.order, [1, 2]);
  assert.deepStrictEqual(parseSignature("host.thread_new(sW, rest)").variadic, {
    kind: "pass-through",
    from: 2,
  });
});

test("a line that is not a signature is refused with the line in the message", () => {
  for (const line of [
    "",
    "Note(s)",
    "nowhere.Note(s)",
    "world.Note(s",
    "world.Note(x)",
    "world.Note(s,s)",
    "world.Note(s) >",
    "world.Note(s) @",
    "world.Note(concat, s)",
    "world.Note(_?)",
    "world.Note(s) extra",
  ]) {
    assert.throws(
      () => parseSignature(line),
      (e: Error) => e.message.includes(`signature "${line}"`),
      line,
    );
  }
});
