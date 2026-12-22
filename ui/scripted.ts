// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What scripts change on the page, as rules without the DOM: positions in
// the input line and the output turned between the characters the page
// shows and the world's bytes the engine counts, Windows' rule for setting
// an edit control's selection, and which addresses a script may open.

import type { Encoding } from "../protocol/envelope.ts";
import { openableUrl } from "../protocol/openable.ts";
import { decodeBytes, encodeText } from "./text.ts";

/** How many of the world's bytes the first `chars` characters of `text` take. */
export function charsToBytes(text: string, chars: number, encoding: Encoding): number {
  return encodeText(text.slice(0, Math.max(0, chars)), encoding).length;
}

/** How many characters the first `offset` bytes of a line show as. */
export function bytesToChars(line: Uint8Array, offset: number, encoding: Encoding): number {
  return decodeBytes(line.subarray(0, Math.max(0, Math.min(offset, line.length))), encoding).length;
}

/**
 * The character of `text` that byte `offset` of the world's bytes falls in,
 * as an offset into `text`. A byte inside a character is that character's
 * start, and one past the end is the end.
 */
export function charAtByte(text: string, offset: number, encoding: Encoding): number {
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const ch = String.fromCodePoint(text.codePointAt(i) as number);
    bytes += encodeText(ch, encoding).length;
    if (bytes > offset) return i;
    i += ch.length;
  }
  return text.length;
}

/**
 * Windows' `SetSel (start, end)` on an edit control holding `length`
 * characters: an end of -1 (or past the text) is the end of the text, a
 * start of -1 removes the selection and leaves the caret where it was, and
 * the lower of the two comes first. The caret goes to `end`, so the
 * selection is backward when `end` is the lower.
 */
export function editSelection(
  start: number,
  end: number,
  length: number,
  caret: number,
): { start: number; end: number; backward: boolean } {
  if (start === -1) return { start: caret, end: caret, backward: false };
  const clamp = (x: number): number => (x < 0 || x > length ? length : x);
  const a = clamp(start);
  const b = clamp(end);
  return a <= b ? { start: a, end: b, backward: false } : { start: b, end: a, backward: true };
}

/**
 * The text a paste leaves in the line: `insert` in place of the selection
 * (or at the caret), with the caret after it.
 */
export function pasted(
  line: string,
  start: number,
  end: number,
  insert: string,
): { text: string; caret: number } {
  const a = Math.min(start, end);
  const b = Math.max(start, end);
  return { text: line.slice(0, a) + insert + line.slice(b), caret: a + insert.length };
}

/** Whether a page may open an address a script gave: web and mail addresses only. */
export function openable(url: string): boolean {
  return openableUrl(url);
}
