// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Tab completion in the input line, as MUSHclient's command window does it
// (sendvw.cpp, `CSendView::OnKeysTab` and `TabCompleteOneLine`).
//
// The word is the characters before the caret back to a space or one of the
// global word delimiters. It is looked for, without regard to case, as the
// start of a longer word: first in the world's `tab_completion_defaults`, then
// in the output buffer's lines from the newest back, at most
// `tab_completion_lines` of them. The first such word found replaces what was
// typed, in the case it was found in (lower case with
// `lower_case_tab_completion`), after every plugin's `OnPluginTabComplete` may
// change it, with a space after it when `tab_completion_space` is on or the
// caret was in the middle of a word. Pressing Tab again completes the longer
// word as typed now; nothing cycles.
//
// Text is bytes, one per character, as the buffer holds it. Characters are
// classed as the C library classes them in its default locale: a byte above
// 127 is neither a letter nor a digit nor a space.

import type { ByteString } from "../api/model.ts";

/** MUSHclient's default global `WordDelimiters`. */
export const WORD_DELIMITERS = ".,()[]\"'";

/** What a completion is worked out from. */
export interface TabCompleteInput {
  /** The input line. */
  readonly line: ByteString;
  /** The caret (and the selection's end), as a byte offset into `line`. */
  readonly caret: number;
  /** The selection's start; a selection completes nothing. Defaults to `caret`. */
  readonly selectionStart?: number;
  /** The world's `tab_completion_defaults`. */
  readonly defaults: ByteString;
  /** The output buffer's lines, newest first (the line being received included). */
  readonly lines: Iterable<ByteString>;
  /** `tab_completion_lines`. */
  readonly maxLines: number;
  /** `lower_case_tab_completion`. */
  readonly lowerCase: boolean;
  /** `tab_completion_space`. */
  readonly space: boolean;
  /** The global word delimiters. */
  readonly delimiters?: string;
  /** `OnPluginTabComplete` in every plugin: each may replace the word. */
  readonly plugins?: (word: ByteString) => ByteString;
}

/** A completion: the new line and where the caret goes (after the word and its space). */
export interface TabCompletion {
  readonly line: ByteString;
  readonly caret: number;
}

const isSpace = (c: string): boolean =>
  c === " " || c === "\t" || c === "\n" || c === "\v" || c === "\f" || c === "\r";

const isAlnum = (c: string): boolean => /^[0-9A-Za-z]$/.test(c);

const lower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * The word Tab would complete: its start and end (the caret) in the line, or
 * null when Tab completes nothing whatever is in the buffer (a selection, an
 * empty line, the caret at the start or just after a space or delimiter).
 */
export function wordBeforeCaret(
  line: string,
  selectionStart: number,
  caret: number,
  delimiters = WORD_DELIMITERS,
): { readonly start: number; readonly end: number } | null {
  if (selectionStart !== caret || line === "" || caret <= 0 || caret > line.length) return null;
  let start = caret - 1;
  for (; start >= 0; start--) {
    const c = line[start] as string;
    if (isSpace(c) || delimiters.includes(c)) break;
  }
  start++;
  return start === caret ? null : { start, end: caret };
}

/** `TabCompleteOneLine`: the first word in `text` that starts with `word` and is longer. */
function findIn(text: string, word: string, delimiters: string): string | null {
  let p = 0;
  const n = text.length;
  while (p < n) {
    while (p < n && !isAlnum(text[p] as string)) p++;
    if (p >= n) break;
    if (lower(text.slice(p, p + word.length)) !== word) {
      // no match: skip to the end of this word
      while (p < n && isAlnum(text[p] as string)) p++;
      continue;
    }
    // a match: the word runs to a space or a delimiter
    let end = p;
    while (end < n && !isSpace(text[end] as string) && !delimiters.includes(text[end] as string)) {
      end++;
    }
    if (end - p > word.length) return text.slice(p, end);
    p = end;
  }
  return null;
}

/** `CSendView::OnKeysTab`: the completed line, or null when nothing was completed. */
export function tabComplete(input: TabCompleteInput): TabCompletion | null {
  const delimiters = input.delimiters ?? WORD_DELIMITERS;
  const line = input.line;
  const caret = input.caret;
  const found = wordBeforeCaret(line, input.selectionStart ?? caret, caret, delimiters);
  if (found === null) return null;
  // The caret in the middle of a word: a space always follows the completion.
  let space = input.space;
  if (caret < line.length) {
    const next = line[caret] as string;
    if (!isSpace(next) && !delimiters.includes(next)) space = true;
  }
  const word = lower(line.slice(found.start, caret));
  let match = findIn(input.defaults, word, delimiters);
  if (match === null) {
    let count = 0;
    for (const text of input.lines) {
      if (++count > input.maxLines) break;
      match = findIn(text, word, delimiters);
      if (match !== null) break;
    }
  }
  if (match === null) return null;
  let replacement = input.lowerCase ? lower(match) : match;
  if (input.plugins !== undefined) replacement = input.plugins(replacement);
  if (space) replacement += " ";
  return {
    line: line.slice(0, found.start) + replacement + line.slice(caret),
    caret: found.start + replacement.length,
  };
}
