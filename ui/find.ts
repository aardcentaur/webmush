// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Find in the scrollback, as MUSHclient's output window offers it: text or
// a regular expression, matching case or not, searching up (towards older
// lines, the default: the player is usually looking for something recent)
// or down, and "find again" continuing from the last match. Lines are
// searched one at a time, so a match never spans two lines. A search that
// runs off the end says so rather than wrapping round.

export interface FindQuery {
  readonly text: string;
  readonly matchCase: boolean;
  readonly regex: boolean;
  /** Towards older lines. */
  readonly up: boolean;
}

/** A match: the line's id and the characters it covers. */
export interface Found {
  readonly id: number;
  readonly start: number;
  readonly end: number;
}

/** Where a search starts: after (or, searching up, before) this match; null for the end of the output. */
export type FindFrom = Found | null;

/** The pattern for a query, or a sentence saying why it is not one. */
export function findPattern(q: FindQuery): RegExp | string {
  if (q.text === "") return "Type something to find.";
  const source = q.regex ? q.text : q.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    return new RegExp(source, q.matchCase ? "gu" : "giu");
  } catch (e) {
    return `That is not a regular expression: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/**
 * The next match in `lines` (oldest first, each with its id and text), or
 * null. Searching down from null starts at the oldest line; searching up
 * from null starts at the newest.
 */
export function findIn(
  lines: readonly { readonly id: number; readonly text: string }[],
  pattern: RegExp,
  up: boolean,
  from: FindFrom,
): Found | null {
  const matches = (text: string): { start: number; end: number }[] => {
    const out: { start: number; end: number }[] = [];
    pattern.lastIndex = 0;
    for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
      if (m[0].length === 0) {
        pattern.lastIndex++;
        continue;
      }
      out.push({ start: m.index, end: m.index + m[0].length });
    }
    return out;
  };
  if (up) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line === undefined || (from !== null && line.id > from.id)) continue;
      const found = matches(line.text).filter(
        (m) => from === null || line.id < from.id || m.start < from.start,
      );
      const last = found[found.length - 1];
      if (last !== undefined) return { id: line.id, ...last };
    }
  } else {
    for (const line of lines) {
      if (from !== null && line.id < from.id) continue;
      const found = matches(line.text).find(
        (m) => from === null || line.id > from.id || m.start > from.start,
      );
      if (found !== undefined) return { id: line.id, ...found };
    }
  }
  return null;
}
