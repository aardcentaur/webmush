// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The output: the four line changes, both encodings, style runs to styles,
// where the engine wrapped a line, the scrollback limit, and the bound on
// work per frame.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Line, LineChange, Run } from "../protocol/lines.ts";
import { STYLE } from "../protocol/lines.ts";
import { RecordingOutput } from "./fakes.test.ts";
import { estimateRows } from "./dom-output.ts";
import { drawnSegments, OutputModel, pieceLengths, viewLine } from "./output.ts";

const run = (length: number, extra: Partial<Run> = {}): Run => ({
  length,
  fore: 0xc0c0c0,
  back: 0,
  flags: 0,
  link: null,
  ...extra,
});

function line(id: number, text: string | Uint8Array, runs?: Run[], ended = true): Line {
  const bytes = typeof text === "string" ? Uint8Array.from(text, (c) => c.charCodeAt(0)) : text;
  return { id, kind: "mud", text: bytes, runs: runs ?? [run(bytes.length)], ended, time: 0 };
}

const all = { lines: Infinity, expired: () => false };

function apply(model: OutputModel, out: RecordingOutput, changes: LineChange[]): void {
  model.apply(changes);
  model.flush(out, "windows-1252", all);
}

test("an open line shows at once, is updated in place, and a finish replaces it", () => {
  const model = new OutputModel();
  const out = new RecordingOutput();
  apply(model, out, [{ op: "open", line: line(1, "<100hp ", undefined, false) }]);
  assert.deepEqual(out.texts(), ["<100hp "]);
  assert.equal(out.views.get(1)?.open, true);
  apply(model, out, [{ op: "open", line: line(1, "<100hp 50mn> ", undefined, false) }]);
  assert.deepEqual(out.texts(), ["<100hp 50mn> "]);
  apply(model, out, [{ op: "finish", line: line(1, "<100hp 50mn> ", undefined, false) }]);
  assert.equal(out.views.get(1)?.open, false);
  assert.deepEqual(out.calls, ["insert 1", "replace 1", "replace 1"]);
});

test("a dropped line disappears, shown or not; delete removes from an id up; clear removes all", () => {
  const model = new OutputModel();
  const out = new RecordingOutput();
  apply(model, out, [
    { op: "finish", line: line(1, "one") },
    { op: "open", line: line(2, "two", undefined, false) },
  ]);
  apply(model, out, [
    { op: "drop", id: 2 },
    { op: "finish", line: line(3, "three") },
  ]);
  assert.deepEqual(out.order, [1, 3]);
  // Dropped before it was ever drawn: never drawn.
  model.apply([
    { op: "open", line: line(4, "four", undefined, false) },
    { op: "drop", id: 4 },
  ]);
  model.flush(out, "windows-1252", all);
  assert.ok(!out.calls.includes("insert 4"));
  apply(model, out, [
    { op: "finish", line: line(5, "five") },
    { op: "finish", line: line(6, "six") },
    { op: "delete", from: 5 },
  ]);
  assert.deepEqual(out.order, [1, 3]);
  apply(model, out, [
    { op: "finish", line: line(7, "seven") },
    { op: "delete", from: 3 },
  ]);
  assert.deepEqual(out.order, [1]);
  apply(model, out, [{ op: "clear" }, { op: "finish", line: line(8, "eight") }]);
  assert.deepEqual(out.texts(), ["eight"]);
  assert.equal(model.size, 1);
});

test("Windows-1252 and UTF-8 decode the same bytes differently", () => {
  const bytes = new Uint8Array([0x43, 0x61, 0x66, 0xc3, 0xa9, 0x20, 0x80]);
  const cp = viewLine(line(1, bytes), "windows-1252", false);
  const utf = viewLine(line(1, bytes), "utf-8", false);
  assert.equal(cp.segments[0]?.text, "CafÃ© €");
  assert.equal(utf.segments[0]?.text, "Café �");
});

test("a UTF-8 character split between two runs is kept whole", () => {
  // "é" is C3 A9; the first run ends after C3.
  const bytes = new Uint8Array([0x61, 0xc3, 0xa9, 0x62]);
  const v = viewLine(line(1, bytes, [run(2), run(2, { fore: 0x0000ff })]), "utf-8", false);
  assert.deepEqual(
    v.segments.map((s) => s.text),
    ["a", "éb"],
  );
});

test("runs become styles: colours from 0x00BBGGRR, bold, italic, underline, strike, inverse", () => {
  const v = viewLine(
    line(1, "abcdef", [
      run(1, { fore: 0x0000ff, flags: STYLE.HILITE }),
      run(1, { fore: 0x00ff00, flags: STYLE.BLINK }),
      run(1, { fore: 0xff0000, flags: STYLE.UNDERLINE }),
      run(1, { flags: STYLE.STRIKEOUT }),
      run(1, { fore: 0x112233, back: 0x445566, flags: STYLE.INVERSE }),
      run(1, { flags: 0x0200 }),
    ]),
    "windows-1252",
    false,
  );
  const s = v.segments;
  assert.equal(s[0]?.fore, "#ff0000");
  assert.equal(s[0]?.bold, true);
  assert.equal(s[1]?.fore, "#00ff00");
  assert.equal(s[1]?.italic, true);
  assert.equal(s[2]?.fore, "#0000ff");
  assert.equal(s[2]?.underline, true);
  assert.equal(s[3]?.strike, true);
  // Inverse: the colours are drawn as given (the engine already swapped them).
  assert.deepEqual([s[4]?.fore, s[4]?.back], ["#332211", "#665544"]);
  assert.deepEqual(
    [s[5]?.bold, s[5]?.italic, s[5]?.underline, s[5]?.strike],
    [false, false, false, false],
  );
});

test("an inverse run is never swapped again, with or without other style bits", () => {
  const v = viewLine(
    line(1, "ab", [
      run(1, { fore: 0x000000, back: 0xc0c0c0, flags: STYLE.INVERSE }),
      run(1, { fore: 0x0000ff, back: 0x00ff00, flags: STYLE.INVERSE | STYLE.HILITE | 0x0100 }),
    ]),
    "windows-1252",
    false,
  );
  assert.deepEqual(
    v.segments.map((s) => [s.fore, s.back]),
    [
      ["#000000", "#c0c0c0"],
      ["#ff0000", "#00ff00"],
    ],
  );
  assert.equal(v.segments[1]?.bold, true);
});

test("a link keeps its action's bytes and shows its text and hint", () => {
  const action = new Uint8Array([0x6c, 0x6f, 0x6f, 0x6b, 0xe9]);
  const v = viewLine(
    line(1, "[x]", [run(3, { link: { action, hint: new Uint8Array([0x68]), type: "send" } })]),
    "windows-1252",
    false,
  );
  const link = v.segments[0]?.link;
  assert.equal(link?.action, action);
  assert.equal(link?.text, "looké");
  assert.equal(link?.hint, "h");
  assert.equal(link?.noteLine, false, "on a line from the MUD");
  const note = viewLine(
    {
      ...line(2, "[y]", [run(3, { link: { action, hint: new Uint8Array(), type: "send" } })]),
      kind: "note",
    },
    "windows-1252",
    false,
  );
  assert.equal(note.segments[0]?.link?.noteLine, true, "on a note line (Hyperlink)");
});

test("bytes the runs do not cover are still shown", () => {
  const v = viewLine(line(1, "abcd", [run(2)]), "windows-1252", false);
  assert.deepEqual(
    v.segments.map((s) => s.text),
    ["abcd"],
  );
  const bare = viewLine(line(2, "xy", []), "windows-1252", false);
  assert.deepEqual(
    bare.segments.map((s) => s.text),
    ["xy"],
  );
});

test("the scrollback keeps the newest lines up to its limit", () => {
  const model = new OutputModel(3);
  const out = new RecordingOutput();
  apply(
    model,
    out,
    [1, 2, 3].map((id) => ({ op: "finish", line: line(id, `l${id}`) })),
  );
  apply(
    model,
    out,
    [4, 5].map((id) => ({ op: "finish", line: line(id, `l${id}`) })),
  );
  assert.deepEqual(out.order, [3, 4, 5]);
  assert.deepEqual(
    model.lines.map((l) => l.line.id),
    [3, 4, 5],
  );
});

test("a flood is drawn a bounded number of lines per frame, and lines trimmed first are never drawn", () => {
  const model = new OutputModel(5000);
  const out = new RecordingOutput();
  const changes: LineChange[] = [];
  for (let id = 1; id <= 10_000; id++) changes.push({ op: "finish", line: line(id, `line ${id}`) });
  model.apply(changes);
  let frames = 0;
  let most = 0;
  for (;;) {
    const before = out.calls.length;
    const more = model.flush(out, "windows-1252", { lines: 300, expired: () => false });
    frames++;
    most = Math.max(most, out.calls.length - before);
    if (!more) break;
  }
  assert.equal(most, 300);
  assert.equal(frames, Math.ceil(5000 / 300));
  assert.equal(out.order.length, 5000);
  assert.equal(out.order[0], 5001);
  assert.ok(!out.calls.includes("insert 1"));
});

test("a frame whose time is up still draws one line, so the output always moves on", () => {
  const model = new OutputModel();
  const out = new RecordingOutput();
  model.apply([1, 2, 3].map((id) => ({ op: "finish", line: line(id, "x") })));
  assert.equal(model.flush(out, "windows-1252", { lines: 100, expired: () => true }), true);
  assert.deepEqual(out.order, [1]);
});

test("a line that arrives out of id order still takes its place", () => {
  const model = new OutputModel();
  model.apply([3, 1, 2].map((id) => ({ op: "finish", line: line(id, `l${id}`) })));
  assert.deepEqual(
    model.lines.map((l) => l.line.id),
    [1, 2, 3],
  );
});

test("applying a batch of 20,000 lines is linear: well under a second", () => {
  const model = new OutputModel(5000);
  const changes: LineChange[] = [];
  for (let id = 1; id <= 20_000; id++) changes.push({ op: "finish", line: line(id, "x") });
  const began = performance.now();
  model.apply(changes);
  assert.ok(performance.now() - began < 1000);
  assert.equal(model.size, 5000);
});

// --- Where the engine wrapped a line ---------------------------------------------------

const wrapped = (text: string | Uint8Array, breaks: number[], runs?: Run[]): Line => ({
  ...line(1, text, runs),
  breaks,
});

test("a line with no breaks has none in its view; breaks in a Windows-1252 world are the byte offsets", () => {
  assert.deepEqual(viewLine(line(1, "abc"), "windows-1252", false).breaks, []);
  const v = viewLine(wrapped("the quick brown fox jumps", [9, 19]), "windows-1252", false);
  assert.deepEqual(v.breaks, [9, 19]);
  assert.deepEqual(pieceLengths(v), [9, 10, 6]);
  // Bytes above 0x7f are one character each in Windows-1252.
  const cp = viewLine(
    wrapped(new Uint8Array([0xe9, 0xe9, 0x20, 0x80, 0x41]), [3]),
    "windows-1252",
    false,
  );
  assert.deepEqual(cp.breaks, [3]);
  assert.equal(cp.segments[0]?.text.slice(cp.breaks[0]), "€A");
});

test("in a UTF-8 world a break's byte offset becomes the characters before it", () => {
  const bytes = new TextEncoder().encode("caf\u00e9 \u20ac\u20ac x\u{1f600}yz");
  // Bytes: c a f é(3-4) space(5) €(6-8) €(9-11) space(12) x(13) 😀(14-17) y z.
  const v = viewLine(wrapped(bytes, [6, 12, 13, 18]), "utf-8", false);
  assert.equal(v.segments.map((s) => s.text).join(""), "caf\u00e9 \u20ac\u20ac x\u{1f600}yz");
  // The emoji is two UTF-16 code units, which is how the page counts characters.
  assert.deepEqual(v.breaks, [5, 7, 8, 11]);
  assert.deepEqual(pieceLengths(v), [5, 2, 1, 3, 2]);
});

test("a break between runs comes before the next segment; one inside a run cuts it into parts", () => {
  const v = viewLine(
    wrapped(
      "aaaabbbbcccc",
      [4, 6, 10],
      [run(4), run(4, { fore: 0x0000ff }), run(4, { fore: 0xff0000 })],
    ),
    "windows-1252",
    false,
  );
  assert.deepEqual(
    drawnSegments(v).map((d) => [d.breakBefore, d.parts]),
    [
      [false, ["aaaa"]],
      [true, ["bb", "bb"]],
      [false, ["cc", "cc"]],
    ],
  );
  // The parts hold exactly the line's text.
  assert.equal(
    drawnSegments(v)
      .flatMap((d) => d.parts)
      .join(""),
    "aaaabbbbcccc",
  );
});

test("a link cut by a break stays one segment, in two parts", () => {
  const link = { action: new Uint8Array([0x6c]), hint: new Uint8Array(), type: "send" as const };
  const v = viewLine(
    wrapped("see the link here", [8], [run(4), run(13, { link, flags: STYLE.UNDERLINE })]),
    "windows-1252",
    false,
  );
  const drawn = drawnSegments(v);
  assert.equal(drawn.length, 2);
  assert.deepEqual(drawn[1]?.parts, ["the ", "link here"]);
  assert.ok(drawn[1]?.segment.link !== null);
});

test("an empty segment never takes a break, and a break past what the runs cover still counts", () => {
  const v = viewLine(
    wrapped("abcdef", [3, 5], [run(3), run(0, { fore: 0xff }), run(1)]),
    "windows-1252",
    false,
  );
  assert.deepEqual(v.breaks, [3, 5]);
  assert.deepEqual(
    drawnSegments(v).map((d) => [d.segment.text, d.breakBefore, d.parts]),
    [
      ["abc", false, ["abc"]],
      ["", false, [""]],
      ["def", true, ["de", "f"]],
    ],
  );
});

test("a malformed break (out of order, at either end, past the text) is left out of the view", () => {
  const v = viewLine(wrapped("abcdef", [0, 4, 2, 6, 9]), "windows-1252", false);
  assert.deepEqual(v.breaks, [4]);
});

test("a line's estimated rows count the engine's rows, each at least one and more if wider than the view", () => {
  assert.equal(estimateRows([0], 80), 1);
  assert.equal(estimateRows([120], 80), 2);
  assert.equal(estimateRows([80, 80, 10], 80), 3);
  assert.equal(estimateRows([80, 80, 10], 50), 5);
  assert.equal(estimateRows([10, 10], 0), 2);
  assert.equal(estimateRows([], 80), 1);
});
