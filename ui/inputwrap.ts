// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The input line wrapped as MUSHclient's command window, a multi-line
// Windows edit control with word wrap, would wrap it: a line breaks after the
// last space that lets the text before it fit the width (spaces at the end of
// a line hang past the edge); a word wider than the whole width is broken
// between characters, at least one character to a line. A plugin that draws
// its own input bar asks where these breaks fall so that its bar and the
// caret it draws agree with the line.
//
// Widths come from the input line's font: for a fixed-pitch font, one
// measured character width times the characters (as the font draws them, so
// the plugin, measuring the same font, gets the same breaks); otherwise each
// piece of text measured as the browser draws it.

const isSpace = (c: string): boolean => c === " " || c === "\t";

/**
 * Where each wrapped line of `text` starts (character offsets, the first 0),
 * at `width` pixels, with `measure` giving a piece of text's width. A width
 * of 0 or less wraps nothing.
 */
export function wrapStarts(text: string, width: number, measure: (s: string) => number): number[] {
  const starts = [0];
  if (width <= 0 || text === "") return starts;
  let start = 0;
  while (start < text.length) {
    // the most characters from `start` that fit, not counting spaces at the end
    let end = start;
    while (end < text.length) {
      const next = end + 1;
      const piece = text.slice(start, next).replace(/[ \t]+$/, "");
      if (piece !== "" && measure(piece) > width) break;
      end = next;
    }
    if (end >= text.length) break;
    // break after the last space in the line, else between characters
    let cut = -1;
    for (let i = end; i > start; i--) {
      if (isSpace(text[i - 1] as string) && !isSpace(text[i] as string)) {
        cut = i;
        break;
      }
    }
    const next = cut > start ? cut : Math.max(end, start + 1);
    if (next >= text.length) break;
    starts.push(next);
    start = next;
  }
  return starts;
}

/** The wrapped line (from 0) the caret is on: a caret at a break is at the start of the next line. */
export function caretLine(starts: readonly number[], caret: number): number {
  let line = 0;
  for (let i = 0; i < starts.length; i++) if ((starts[i] as number) <= caret) line = i;
  return line;
}

/** A measure for a font: a fixed-pitch one by one character's width, otherwise piece by piece. */
export function fontMeasure(measureText: (s: string) => number): (s: string) => number {
  const narrow = measureText("i".repeat(10));
  const wide = measureText("W".repeat(10));
  if (Math.abs(narrow - wide) < 0.01) {
    const each = wide / 10;
    return (s) => [...s].length * each;
  }
  return measureText;
}
