// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The filter picker's dialog (`utils.filterpicker`, the `filter` ask), as
// MUSHclient's function list dialog behaves: which choices show for a filter
// and in what order, which one starts selected, and the answers. The DOM side
// is dom-filterpicker.ts.

import type { FilterAsk } from "../protocol/ask.ts";
import type { Encoding } from "../protocol/envelope.ts";
import { filterKeeps, trimFilter } from "../protocol/filter.ts";
import type { DialogResult } from "./dialogs.ts";
import { choiceOrder } from "./dialogs.ts";
import { encodeText } from "./text.ts";

/**
 * The choices to list for what the filter box holds, as indexes in
 * `choices`: the script's own list when it filters (`shown`), otherwise
 * those whose text holds the trimmed filter; sorted as the other lists sort
 * unless the script asked for its own order.
 */
export function listed(req: FilterAsk, box: string, encoding: Encoding): number[] {
  const filter = trimFilter(encodeText(box, encoding));
  const kept =
    req.shown !== null
      ? req.shown.filter((i) => req.choices[i] !== undefined)
      : req.choices.map((_, i) => i).filter((i) => filterKeeps(req.choices[i]!.value, filter));
  if (req.noSort) return kept;
  const rank = new Map(choiceOrder(req.choices, encoding).map((i, r) => [i, r] as const));
  return [...kept].sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
}

const same = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The choice selected when the list is filled: the only one listed, or else
 * the first listed whose text is exactly the trimmed filter (OK takes the
 * first selected); null for none.
 */
export function selectedAtFirst(
  req: FilterAsk,
  shown: readonly number[],
  box: string,
  encoding: Encoding,
): number | null {
  if (shown.length === 1) return shown[0]!;
  const filter = trimFilter(encodeText(box, encoding));
  const exact = shown.filter((i) => same(req.choices[i]!.value, filter));
  return exact[0] ?? null;
}

/** A choice made: its index in `choices`. */
export function filterChoice(index: number): DialogResult {
  return { status: "answered", value: index };
}

/** The filter box changed while the script filters: its text, for the engine to filter again. */
export function filterChanged(box: string, encoding: Encoding): DialogResult {
  return { status: "answered", value: encodeText(box, encoding) };
}
