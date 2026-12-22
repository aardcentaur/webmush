// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The rules behind the page's world functions, without a VM: places in the
// output between the page's lines and MUSHclient's physical lines, Windows'
// edit-control selection, WAVE files and the sounds folder. The functions
// themselves are tested through the engine's worker (worker-engine.test.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BufferLine, OutputBufferView } from "../api/core.ts";
import { editSelection } from "./functions/command-window.ts";
import { pagePoint, physicalPoint } from "./functions/page-view.ts";
import { isWave, soundPath } from "./functions/sounds.ts";

/** A buffer of physical lines: [logical id, text] each. */
function buffer(lines: readonly (readonly [number, string])[]): OutputBufferView {
  return {
    count: () => lines.length,
    line: (n) => {
      const l = lines[n - 1];
      if (l === undefined) return undefined;
      return {
        id: l[0],
        kind: "mud",
        text: l[1],
        runs: [],
        hardReturn: true,
        time: 0,
        logged: false,
        bookmarked: false,
        rule: false,
      } satisfies BufferLine;
    },
    totalLines: () => lines.length,
  };
}

test("a place on the page is a physical line and column, and back", () => {
  // logical line 7 wrapped into three pieces of 4, 4 and 2 bytes
  const b = buffer([
    [5, "before"],
    [7, "abcd"],
    [7, "efgh"],
    [7, "ij"],
    [8, "after"],
  ]);
  assert.deepEqual(physicalPoint(b, { line: 7, offset: 0 }), { line: 1, column: 0 });
  assert.deepEqual(physicalPoint(b, { line: 7, offset: 3 }), { line: 1, column: 3 });
  // the end of a piece is the start of the next
  assert.deepEqual(physicalPoint(b, { line: 7, offset: 4 }), { line: 2, column: 0 });
  assert.deepEqual(physicalPoint(b, { line: 7, offset: 9 }), { line: 3, column: 1 });
  assert.deepEqual(physicalPoint(b, { line: 7, offset: 10 }), { line: 3, column: 2 });
  assert.deepEqual(physicalPoint(b, { line: 7, offset: 99 }), { line: 3, column: 2 });
  assert.equal(physicalPoint(b, { line: 6, offset: 0 }), null);
  assert.equal(physicalPoint(b, { line: 99, offset: 0 }), null);
  assert.deepEqual(pagePoint(b, 2, 1), { line: 7, offset: 5 });
  assert.deepEqual(pagePoint(b, 0, 2), { line: 5, offset: 2 });
  assert.deepEqual(pagePoint(b, 3, 50), { line: 7, offset: 10 });
  assert.equal(pagePoint(b, 9, 0), null);
});

test("an edit control's SetSel: -1 ends, -1 starts, the caret at the end given, limits", () => {
  assert.deepEqual(editSelection(0, -1, 5, 0), { start: 0, end: 5, backward: false });
  assert.deepEqual(editSelection(3, 1, 5, 0), { start: 1, end: 3, backward: true });
  assert.deepEqual(editSelection(2, 99, 5, 0), { start: 2, end: 5, backward: false });
  assert.deepEqual(editSelection(-1, 3, 5, 4), { start: 4, end: 4, backward: false });
});

test("a WAVE file needs RIFF, WAVE, fmt and then data; names are taken from the sounds folder", () => {
  const u32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24];
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const fmt = [...ascii("fmt "), ...u32(16), ...new Array(16).fill(0)];
  const data = [...ascii("data"), ...u32(3), 1, 2, 3, 0];
  const make = (...chunks: number[][]) =>
    Uint8Array.from([...ascii("RIFF"), ...u32(0), ...ascii("WAVE"), ...chunks.flat()]);
  assert.equal(isWave(make(fmt, data)), true);
  assert.equal(isWave(make(data, fmt)), false);
  assert.equal(isWave(make(fmt)), false);
  assert.equal(isWave(Uint8Array.from(ascii("ID3 not a wave at all"))), false);
  const program = "C:\\MUSHclient\\";
  assert.equal(soundPath("battle/hit.wav", program), "C:\\MUSHclient\\sounds\\battle\\hit.wav");
  assert.equal(soundPath("d:/x.wav", program), "d:\\x.wav");
  assert.equal(soundPath("\\share\\x.wav", program), "\\share\\x.wav");
});
