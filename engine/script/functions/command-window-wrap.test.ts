// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// How the engine wraps the command. With no font file the miniwindow engine
// draws in its built-in fallback font, whose characters are all half an em wide,
// so a 12-point input font gives 8 pixels a character. A property test then
// checks the wrap against `WindowTextWidth` in a real font of this machine.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Miniwindows } from "../../miniwin/engine.ts";
import { fontFilesOf, fs } from "../../miniwin/node-support.test.ts";
import { inputFontMeasure, wrapStarts, type WrapOptions } from "./command-window-wrap.ts";

/** World options for the input font, with the rest as `extra` gives them. */
function options(
  name: string,
  extra: Record<string, number> = {},
): WrapOptions & { numbers: Record<string, number> } {
  const numbers: Record<string, number> = {
    input_font_height: 12,
    input_font_weight: 400,
    input_font_italic: 0,
    input_font_charset: 1,
    utf_8: 0,
    ...extra,
  };
  return {
    numbers,
    getNumber: (n) => numbers[n] ?? null,
    getAlpha: (n) => (n === "input_font_name" ? name : null),
  };
}

/** The wrap in the fallback font, 8 pixels a character. */
function wrap(text: string, width: number, utf8 = false): number[] {
  const o = options("No Such Font", { utf_8: utf8 ? 1 : 0 });
  return wrapStarts(text, width, inputFontMeasure(new Miniwindows(), o), utf8);
}

/** A text's UTF-8 bytes, one character of a byte string each. */
const utf8Bytes = (s: string): string => String.fromCharCode(...new TextEncoder().encode(s));

test("The fallback font is 8 pixels a character at 12 points.", () => {
  const measure = inputFontMeasure(new Miniwindows(), options("No Such Font"));
  assert.equal(measure("abcde"), 40);
});

test("Short and empty lines do not wrap.", () => {
  assert.deepEqual(wrap("", 80), [0]);
  assert.deepEqual(wrap("look", 80), [0]);
  // Exactly the width fits.
  assert.deepEqual(wrap("0123456789", 80), [0]);
  // With no width nothing wraps.
  assert.deepEqual(wrap("a long line of words", 0), [0]);
});

test("A long line breaks after the last space that fits, and spaces hang at the edge.", () => {
  // Ten characters a line.
  assert.deepEqual(wrap("say hello there friend", 80), [0, 10, 16]);
  assert.deepEqual(wrap("abcd efghi jklmn", 80), [0, 11]);
  assert.deepEqual(wrap("abcdefghi           x", 80), [0, 20]);
});

test("A word wider than the line breaks between characters.", () => {
  assert.deepEqual(wrap("abcdefghijklmnopqrstuvwxy", 80), [0, 10, 20]);
  assert.deepEqual(wrap("go abcdefghijklmnop", 80), [0, 3, 13]);
  // A width narrower than one character still takes a character a line.
  assert.deepEqual(wrap("abc", 4), [0, 1, 2]);
});

test("A new width wraps afresh.", () => {
  const text = "say hello there friend";
  assert.deepEqual(wrap(text, 80), [0, 10, 16]);
  assert.deepEqual(wrap(text, 120), [0, 16]);
  assert.deepEqual(wrap(text, 400), [0]);
});

test("A UTF-8 world measures each character once and never splits one.", () => {
  // Nine two-byte characters, eight to a line of 64 pixels.
  assert.deepEqual(wrap(utf8Bytes("ééééééééé"), 64, true), [0, 16]);
  // In "héllo wörld" the w is byte 7.
  assert.deepEqual(wrap(utf8Bytes("héllo wörld"), 56, true), [0, 7]);
  // A byte that is not UTF-8 is one character, measured as one byte.
  assert.deepEqual(wrap("\xc3abc", 16, true), [0, 2]);
});

test("A code-page world measures each byte as one character.", () => {
  assert.deepEqual(wrap("\xe9".repeat(9), 64), [0, 8]);
  // The same bytes read as UTF-8 in this world would be wider.
  assert.deepEqual(wrap(utf8Bytes("éééé"), 32), [0, 4]);
});

const verdana = [...new Set(fontFilesOf("Verdana"))];

test("In a real font every line fits and the next word would not.", {
  skip: verdana.length ? false : "Verdana is not on this machine",
}, () => {
  const engine = new Miniwindows();
  for (const p of verdana) engine.addFont(fs.readFileSync(p));
  const o = options("Verdana", { input_font_height: 10 });
  const measure = inputFontMeasure(engine, o);
  // The plugin's own window and font, measured by WindowTextWidth.
  engine.WindowCreate("bar", 0, 0, 100, 20, 12, 0, 0);
  engine.WindowFont("bar", "f", "Verdana", 10, false, false, false, false, 1, 0);
  const drawn = (s: string): number => engine.WindowTextWidth("bar", "f", s.replace(/[ \t]+$/, ""));
  let seed = 12345;
  const random = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const letters = "abcdefghijklmnopqrstuvwxyzWMil.,!ABC";
  for (let run = 0; run < 200; run++) {
    const words: string[] = [];
    const count = 1 + random(25);
    for (let w = 0; w < count; w++) {
      const length = random(10) === 0 ? 20 + random(20) : 1 + random(9);
      let word = "";
      for (let i = 0; i < length; i++) word += letters[random(letters.length)];
      words.push(word, random(8) === 0 ? "\t" : " ".repeat(1 + random(3)));
    }
    const text = words.join("");
    const width = 10 + random(400);
    const starts = wrapStarts(text, width, measure, false);
    for (let i = 0; i < starts.length; i++) {
      const start = starts[i] as number;
      const end = starts[i + 1] ?? text.length;
      const line = text.slice(start, end);
      const at = `${JSON.stringify(text)} at ${width}, line ${i + 1}`;
      assert.ok(end > start, at);
      if (end - start > 1) assert.ok(drawn(line) <= width, at);
      if (i + 1 === starts.length) continue;
      // The next word, or after a break inside a word the next character.
      let next = end + 1;
      if (/[ \t]/.test(text[end - 1] as string)) {
        while (next < text.length && !/[ \t]/.test(text[next] as string)) next++;
      }
      assert.ok(drawn(text.slice(start, next)) > width, at);
    }
  }
});
