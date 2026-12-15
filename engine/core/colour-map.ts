// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The world's colour map (`m_ColourTranslationMap`, `MapColour`): one colour
// drawn as another. MUSHclient translates at drawing time (`TranslateColour`,
// for text, backgrounds and the window's background), so what scripts read
// back (`GetStyleInfo` and the rest) is never translated. Here the lines sent
// to the page are translated as they go, which is the same for every line
// written after the map changes; a line the page already holds keeps the
// colours it was sent in (MUSHclient's next repaint would change it too).
// The map belongs to the world, is not saved with it, and lasts until the
// world closes.

import type { LineChange } from "../../protocol/lines.ts";
import type { ColourMap as ColourMapView } from "../api/core.ts";

export class ColourMap implements ColourMapView {
  /** Original to replacement, both as Windows' unsigned COLORREF. */
  readonly #map = new Map<number, number>();

  set(original: number, replacement: number): void {
    this.#map.set(original >>> 0, replacement >>> 0);
  }

  translate(colour: number): number {
    return this.#map.get(colour >>> 0) ?? colour >>> 0;
  }

  entries(): readonly (readonly [number, number])[] {
    return [...this.#map.entries()].sort((a, b) => a[0] - b[0]);
  }

  get size(): number {
    return this.#map.size;
  }

  /** Line changes for the page with every run's colours translated (as 24 bits). */
  translateChanges(changes: LineChange[]): LineChange[] {
    if (this.#map.size === 0) return changes;
    const t = (c: number): number => this.translate(c) & 0xffffff;
    return changes.map((change) => {
      if (change.op !== "open" && change.op !== "finish") return change;
      const line = change.line;
      const runs = line.runs.map((r) => ({ ...r, fore: t(r.fore), back: t(r.back) }));
      return { op: change.op, line: { ...line, runs } };
    });
  }
}
