// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Tab in the input line, as MUSHclient's command window has it: the word
// before the caret is completed by the engine, which holds the output buffer,
// the world's options and the plugins.
//
// Which key presses ask: Tab alone (no Shift, Ctrl, Alt or Command), with no
// selection, a word right before the caret (not at the start of the line, not
// just after a space or one of the word delimiters), and the line not masked
// for a password. Every other Tab is left to the browser, which moves the
// focus, so the keyboard can always leave the input line; Shift+Tab always
// moves it back. A Tab that asks is the page's whether or not anything is
// found, as MUSHclient's is.

import type { Encoding } from "../protocol/envelope.ts";
import { decodeBytes, encodeText } from "./text.ts";

/** MUSHclient's default global word delimiters, with any space ending a word. */
export const WORD_DELIMITERS = ".,()[]\"'";

const isSpace = (c: string): boolean =>
  c === " " || c === "\t" || c === "\n" || c === "\v" || c === "\f" || c === "\r";

/** A key press as far as Tab completion looks at it. */
export interface TabKey {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}

/** The input line as it stands. */
export interface LineState {
  readonly value: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  /** Masked for a password (the MUD turned echo off). */
  readonly masked: boolean;
}

/** Where the word before the caret starts, or null when there is none to complete. */
export function wordStart(line: LineState): number | null {
  const { value, selectionStart: from, selectionEnd: caret } = line;
  if (from !== caret || value === "" || caret <= 0 || caret > value.length) return null;
  let start = caret - 1;
  for (; start >= 0; start--) {
    const c = value[start] as string;
    if (isSpace(c) || WORD_DELIMITERS.includes(c)) break;
  }
  start++;
  return start === caret ? null : start;
}

/** Whether this key press asks the engine to complete (and so is kept from the browser). */
export function asksCompletion(key: TabKey, line: LineState): boolean {
  if (key.key !== "Tab" || key.shiftKey || key.ctrlKey || key.altKey || key.metaKey) return false;
  if (line.masked) return false;
  return wordStart(line) !== null;
}

/** The request's caret: the byte offset of the caret in the line as the world encodes it. */
export function byteCaret(value: string, caret: number, encoding: Encoding): number {
  return encodeText(value.slice(0, caret), encoding).length;
}

/**
 * The engine's completion applied to the line it was asked about: the text to
 * put in place of characters `start` to `end` and where the caret goes, or
 * null when the line has changed since (the answer is then dropped).
 */
export function completionEdit(
  asked: LineState,
  now: LineState,
  completion: { readonly line: Uint8Array; readonly caret: number },
  encoding: Encoding,
): {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly caret: number;
} | null {
  if (
    now.masked ||
    now.value !== asked.value ||
    now.selectionStart !== asked.selectionStart ||
    now.selectionEnd !== asked.selectionEnd
  )
    return null;
  const start = wordStart(asked);
  if (start === null) return null;
  const line = decodeBytes(completion.line, encoding);
  const caret = decodeBytes(completion.line.subarray(0, completion.caret), encoding).length;
  const before = asked.value.slice(0, start);
  const after = asked.value.slice(asked.selectionEnd);
  if (!line.startsWith(before) || !line.endsWith(after) || caret < start) {
    // Not a replacement of the word alone: the whole line instead.
    return { start: 0, end: asked.value.length, text: line, caret };
  }
  return {
    start,
    end: asked.selectionEnd,
    text: line.slice(start, line.length - after.length),
    caret,
  };
}
