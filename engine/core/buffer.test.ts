// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The output buffer scripts read back, and the line messages the page gets.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Line, LineKind } from "../../protocol/lines.ts";
import { OutputBuffer } from "./buffer.ts";
import type { Harness } from "./testing.test.ts";
import { bufferTexts, harness, PLAIN } from "./testing.test.ts";

const fromBytes = (bytes: Uint8Array): string => String.fromCharCode(...bytes);

test("a long line wraps, when the next byte would pass the wrap column, at its last space; the space starts the next piece", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("wrap_column", 20);
    },
  });
  h.mud("the quick brown fox jumps over the lazy dog\n");
  assert.deepEqual(bufferTexts(h.core).slice(-4), [
    "the quick brown fox",
    " jumps over the",
    " lazy dog",
    "",
  ]);
  // Scripts see three pieces; triggers saw one line, and the page gets one.
  const finished = h.output.batches
    .flat()
    .filter((c) => c.op === "finish" && c.line.kind === "mud");
  assert.equal(finished.length, 1);
});

test("without indented paragraphs the space stays on the first piece; with no space the line is cut at the column", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("wrap_column", 20);
      core.model.options.setNumber("indent_paras", 0);
    },
  });
  h.mud("the quick brown fox jumps\nabcdefghijklmnopqrstuvwxyz\n");
  assert.deepEqual(bufferTexts(h.core).slice(-5), [
    "the quick brown fox ",
    "jumps",
    "abcdefghijklmnopqrst",
    "uvwxyz",
    "",
  ]);
});

test("tabs are expanded where the line wraps, to the next multiple of eight", () => {
  const h = harness({});
  h.mud("a\tb\n");
  assert.equal(bufferTexts(h.core).at(-2), "a       b");
});

test("the buffer drops its oldest 100 lines at the world's limit", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("max_output_lines", 200);
    },
  });
  h.output.traceLines = false;
  h.mud(Array.from({ length: 250 }, (_, i) => `l${i}\n`).join(""));
  // Two connect notes, 250 lines and the empty current line: 253, less the
  // 100 removed when the 200th was reached.
  assert.equal(h.core.buffer.count(), 153);
  assert.equal(h.core.buffer.line(1)?.text, "l98");
  assert.ok(h.core.buffer.totalLines() > 250);
});

test("an open line is shown, updated as more arrives, and finished; the same id throughout", () => {
  const h = harness({});
  h.take();
  h.mud("Hea");
  h.mud("lth: 10");
  h.mud("\n");
  assert.deepEqual(h.take(), [
    "open 3 mud: Hea",
    "open 3 mud: Health: 10",
    "log Health: 10",
    "finish 3 mud: Health: 10",
  ]);
});

test("notes written while a line is matched come after it; the line's own record carries recolouring", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "c",
        match: "red",
        custom_colour: 7,
        send_to: 12,
        send: "x",
      });
    },
  });
  h.scripts.onChunk(null, () => h.core.note("note", PLAIN));
  h.take();
  h.mud("red\n");
  const finish = h.output.batches.flat().find((c) => c.op === "finish" && c.line.kind === "mud");
  assert.ok(finish !== undefined && finish.op === "finish");
  assert.equal(finish.line.runs[0]?.fore, h.core.model.customText[6]);
  assert.deepEqual(bufferTexts(h.core).slice(-3), ["red", "note", ""]);
});

test("DeleteLines works only while trigger scripts run, and tells the page", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "d", match: "spam", script: "d", send_to: 12, send: "x" });
    },
  });
  h.scripts.onChunk(null, () => h.core.deleteLines(1)); // send-to-script: ignored
  h.scripts.define(null, "d", () => h.core.deleteLines(1));
  h.take();
  h.mud("keep\nspam\n");
  assert.deepEqual(bufferTexts(h.core).slice(-2), ["keep", ""]);
  assert.ok(h.take().includes("delete from 4"));
  // Outside a trigger script it does nothing.
  h.core.deleteLines(5);
  assert.deepEqual(bufferTexts(h.core).slice(-2), ["keep", ""]);
});

test("DeleteOutput clears the buffer and the page", () => {
  const h = harness({});
  h.mud("a\nb\n");
  h.take();
  h.core.deleteOutput();
  h.core.submit({ kind: "page", run: () => {} });
  h.loop.run();
  assert.equal(h.core.buffer.count(), 1);
  assert.deepEqual(h.take(), ["clear"]);
});

test("a note ends a prompt; the next MUD text starts a new line", () => {
  const h = harness({});
  h.mud("> ");
  h.core.submit({ kind: "page", run: () => h.core.tell("told", PLAIN) });
  h.loop.run();
  h.mud("more\n");
  assert.deepEqual(bufferTexts(h.core).slice(-4), ["> ", "told", "more", ""]);
  assert.deepEqual(h.core.buffer.line(h.core.buffer.count() - 2)?.kind, "note");
});

// --- Where the page breaks a wrapped line's rows ---------------------------------------

/** The last finished line of a kind the page was sent. */
function lastFinished(h: Harness, kind: LineKind): Line | undefined {
  const all = h.output.batches.flat();
  for (let i = all.length - 1; i >= 0; i--) {
    const c = all[i];
    if (c?.op === "finish" && c.line.kind === kind) return c.line;
  }
  return undefined;
}

/** Every line change of `op` the page was sent for line `id`, oldest first. */
function changesOf(h: Harness, op: "open" | "finish", id: number): Line[] {
  return h.output.batches.flat().flatMap((c) => (c.op === op && c.line.id === id ? [c.line] : []));
}

/** Where each piece after the first starts, from the pieces scripts see. */
function starts(pieces: readonly string[]): number[] {
  const out: number[] = [];
  let at = 0;
  for (const p of pieces.slice(0, -1)) out.push((at += p.length));
  return out;
}

const FOX = "the quick brown fox jumps over the lazy dog, and then the dog bites back hard";

test("a wrapped line carries where each piece starts, at every wrap column; a short line carries none", () => {
  for (const column of [20, 30, 40, 60]) {
    const h = harness({
      world(core) {
        core.model.options.setNumber("wrap_column", column);
      },
    });
    h.mud(`${FOX}\nshort\n`);
    const pieces = bufferTexts(h.core)
      .slice(0, -2)
      .filter((t) => FOX.includes(t) && t !== "");
    const line = lastFinished(h, "mud");
    assert.equal(fromBytes(line?.text ?? new Uint8Array()), "short");
    assert.equal(line !== undefined && "breaks" in line, false, "one piece: no breaks");
    const fox = h.output.batches
      .flat()
      .find((c) => c.op === "finish" && fromBytes(c.line.text) === FOX);
    assert.ok(fox !== undefined && fox.op === "finish");
    assert.equal(pieces.join(""), FOX, `column ${column}`);
    assert.deepEqual(fox.line.breaks, starts(pieces), `column ${column}`);
    for (const p of pieces) assert.ok(p.length <= column, `column ${column}: ${p}`);
  }
  const h = harness({
    world(core) {
      core.model.options.setNumber("wrap_column", 20);
    },
  });
  h.mud(`${FOX}\n`);
  assert.deepEqual(lastFinished(h, "mud")?.breaks, [19, 34, 53, 72]);
});

test("with wrap off a line breaks mid-word at exactly the column", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("wrap_column", 20);
      core.model.options.setNumber("wrap", 0);
    },
  });
  h.mud(`${FOX}\n`);
  assert.deepEqual(lastFinished(h, "mud")?.breaks, [20, 40, 60]);
  assert.deepEqual(bufferTexts(h.core).slice(-5, -1), [
    "the quick brown fox ",
    "jumps over the lazy ",
    "dog, and then the do",
    "g bites back hard",
  ]);
});

test("indented paragraphs start the next piece with the space; without them the space ends the piece", () => {
  const on = harness({
    world(core) {
      core.model.options.setNumber("wrap_column", 20);
    },
  });
  on.mud("the quick brown fox jumps\n");
  assert.deepEqual(lastFinished(on, "mud")?.breaks, [19]);
  const off = harness({
    world(core) {
      core.model.options.setNumber("wrap_column", 20);
      core.model.options.setNumber("indent_paras", 0);
    },
  });
  off.mud("the quick brown fox jumps\n");
  assert.deepEqual(lastFinished(off, "mud")?.breaks, [20]);
});

test("a note and a command echo carry their breaks too", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("wrap_column", 20);
    },
  });
  h.core.submit({ kind: "page", run: () => h.core.note(FOX, PLAIN) });
  h.loop.run();
  assert.deepEqual(lastFinished(h, "note")?.breaks, [19, 34, 53, 72]);
  h.type("say the quick brown fox jumps over");
  const echo = lastFinished(h, "input");
  assert.equal(fromBytes(echo?.text ?? new Uint8Array()), "say the quick brown fox jumps over");
  assert.deepEqual(echo?.breaks, [19]);
});

test("an open line that grows past the column is sent again open with its break, then finished with it", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("wrap_column", 20);
    },
  });
  h.mud("<100hp 50mn ");
  h.mud("999mv 1000xp> ");
  h.mud("\n");
  const id = changesOf(h, "finish", 3)[0]?.id;
  assert.equal(id, 3);
  const opens = changesOf(h, "open", 3);
  assert.deepEqual(
    opens.map((l) => [fromBytes(l.text), l.breaks]),
    [
      ["<100hp 50mn ", undefined],
      ["<100hp 50mn 999mv 1000xp> ", [17]],
    ],
  );
  assert.deepEqual(
    changesOf(h, "finish", 3).map((l) => l.breaks),
    [[17]],
  );
});

test("the same text wrapped differently is sent again, open or finished", () => {
  const buffer = new OutputBuffer();
  const style = { fore: 0, back: 0, flags: 0, link: null };
  const a = buffer.push(0, style, 0);
  a.text = "abcdef";
  a.styles[0]!.length = 6;
  const b = buffer.push(0, style, 0);
  b.text = "ghij";
  b.styles[0]!.length = 4;
  buffer.openCurrent();
  buffer.openCurrent();
  // The last piece is the same length but the break moves.
  a.text = "abcdefg";
  a.styles[0]!.length = 7;
  b.text = "hij";
  b.styles[0]!.length = 3;
  buffer.openCurrent();
  const opens = buffer.takeChanges();
  assert.deepEqual(
    opens.map((c) => (c.op === "open" ? c.line.breaks : null)),
    [[6], [7]],
  );
  b.hardReturn = true;
  buffer.finish(a.id);
  buffer.refresh(a.id);
  a.text = "abcdef";
  a.styles[0]!.length = 6;
  b.text = "ghij";
  b.styles[0]!.length = 4;
  buffer.refresh(a.id);
  const finished = buffer.takeChanges();
  assert.deepEqual(
    finished.map((c) => (c.op === "finish" ? [fromBytes(c.line.text), c.line.breaks] : null)),
    [
      ["abcdefghij", [7]],
      ["abcdefghij", [6]],
    ],
  );
});

test("in a UTF-8 world breaks are byte offsets and never fall inside a character", () => {
  const utf8 = (column: number, wrap: boolean): Harness =>
    harness({
      world(core) {
        core.model.options.setNumber("utf_8", 1);
        core.model.options.setNumber("wrap_column", column);
        core.model.options.setNumber("wrap", wrap ? 1 : 0);
      },
    });
  const enc = (t: string): string => fromBytes(new TextEncoder().encode(t));
  const charStart = (bytes: Uint8Array, at: number): boolean => ((bytes[at] ?? 0) & 0xc0) !== 0x80;
  // A two-byte character that ends at the column: the break comes after it.
  let h = utf8(20, false);
  h.mud(enc(`${"a".repeat(19)}éxyz\n`));
  let line = lastFinished(h, "mud");
  assert.deepEqual(line?.breaks, [21]);
  // A two-byte character that would pass the column: the break comes before it.
  h = utf8(20, false);
  h.mud(enc(`${"a".repeat(20)}éxyz\n`));
  assert.deepEqual(lastFinished(h, "mud")?.breaks, [20]);
  // The width is counted in characters, so twenty two-byte characters fit
  // before the break, at byte 40.
  h = utf8(20, false);
  h.mud(enc(`${"é".repeat(25)}\n`));
  line = lastFinished(h, "mud");
  assert.deepEqual(line?.breaks, [40]);
  // With wrap on, a space is looked for in bytes: a run of two-byte
  // characters after the last space wider than the column in bytes (but not
  // in characters) is cut at the column, after the twentieth character.
  h = utf8(20, true);
  h.mud(enc(`aaaa ${"é".repeat(15)}bbb\n`));
  line = lastFinished(h, "mud");
  assert.deepEqual(line?.breaks, [35]);
  // A space within reach: the break is at the space, as for single bytes.
  h = utf8(20, true);
  h.mud(enc(`aaaa ééé bbbbbbbbbbbbbbbbb\n`));
  line = lastFinished(h, "mud");
  assert.deepEqual(line?.breaks, [11]);
  for (const at of line?.breaks ?? []) assert.ok(charStart(line?.text ?? new Uint8Array(), at));
});

test("in a UTF-8 world the width counts a character outside the basic plane as two", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("utf_8", 1);
      core.model.options.setNumber("wrap_column", 20);
      core.model.options.setNumber("wrap", 0);
    },
  });
  const enc = (t: string): string => fromBytes(new TextEncoder().encode(t));
  // Each of these is four bytes and two UTF-16 units, which is how
  // MUSHclient measures the line: ten fill the twenty columns, so the
  // eleventh starts a new row at byte 40. Counted as one each, all fifteen
  // would fit.
  h.mud(enc(`${"\u{1F600}".repeat(15)}\n`));
  assert.deepEqual(lastFinished(h, "mud")?.breaks, [40]);
  // Three-byte characters of the basic plane count one each: twenty fit.
  h.mud(enc(`${"中".repeat(25)}\n`));
  assert.deepEqual(lastFinished(h, "mud")?.breaks, [60]);
});
