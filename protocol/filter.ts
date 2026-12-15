// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The filter picker's own rule for which choices a filter keeps
// (`utils.filterpicker`, the `filter` ask; MUSHclient's
// `CFunctionListDlg::ReloadList`), used by the page when the script has no
// filter function and by the engine when the script has only a preparing
// one, so the two cannot differ.

import type { Bytes } from "./envelope.ts";

/** C's white space, which `CString::TrimLeft` and `TrimRight` remove. */
const SPACE = new Set([0x20, 0x09, 0x0a, 0x0b, 0x0c, 0x0d]);

/** The filter box's text as the dialog uses it: white space off both ends. */
export function trimFilter(filter: Bytes): Bytes {
  let start = 0,
    end = filter.length;
  while (start < end && SPACE.has(filter[start]!)) start++;
  while (end > start && SPACE.has(filter[end - 1]!)) end--;
  return filter.subarray(start, end);
}

const upper = (c: number): number => (c >= 0x61 && c <= 0x7a ? c - 32 : c);

/**
 * Whether a choice's text holds the (trimmed) filter, ASCII letters in either
 * case (`toupper` in the C locale); an empty filter keeps every choice.
 */
export function filterKeeps(value: Bytes, filter: Bytes): boolean {
  if (filter.length === 0) return true;
  outer: for (let i = 0; i + filter.length <= value.length; i++) {
    for (let j = 0; j < filter.length; j++) {
      if (upper(value[i + j]!) !== upper(filter[j]!)) continue outer;
    }
    return true;
  }
  return false;
}
