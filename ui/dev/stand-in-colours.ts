// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The stand-in worker's colours for each world: MUSHclient's defaults
// (`SetDefaultAnsiColours`, `SetDefaultCustomColours`, the names Custom1 to
// Custom16), changed and refused as the engine changes and refuses them.
// Its adjustments are its own plain stand-ins (inverted exactly; lighter,
// darker, more and less colour by a small step on each channel), enough to
// show the pages' buttons working; the engine's are `AdjustColour`.

import type {
  ColourAdjustment,
  ColourChange,
  ColourNameChange,
  WorldColours,
} from "../../protocol/requests.ts";

const enc = new TextEncoder();

/** A new world's colours, as MUSHclient sets them. */
export function defaultColours(): WorldColours {
  return {
    normal: [0x000000, 0x000080, 0x008000, 0x008080, 0x800000, 0x800080, 0x808000, 0xc0c0c0],
    bold: [0x808080, 0x0000ff, 0x00ff00, 0x00ffff, 0xff0000, 0xff00ff, 0xffff00, 0xffffff],
    customText: [
      0x8080ff, 0x80ffff, 0x80ff80, 0xffff80, 0xff8000, 0xc080ff, 0x0000ff, 0xc08000, 0xff00ff,
      0x404080, 0x4080ff, 0x808000, 0x804000, 0x8000ff, 0x008000, 0xff0000,
    ],
    customBack: new Array<number>(16).fill(0),
    customNames: Array.from({ length: 16 }, (_, i) => enc.encode(`Custom${i + 1}`)),
  };
}

const SIZE: Readonly<Record<ColourChange["table"], number>> = {
  normal: 8,
  bold: 8,
  customText: 16,
  customBack: 16,
};

/** The colours changed, or the engine's kind of refusal (nothing changed then). */
export function changedColours(
  now: WorldColours,
  colours: readonly ColourChange[],
  names: readonly ColourNameChange[],
): { readonly ok: WorldColours } | { readonly problem: string } {
  for (const c of colours) {
    if (!Number.isInteger(c.which) || c.which < 1 || c.which > SIZE[c.table]) {
      return { problem: `There is no ${c.table} colour ${c.which}.` };
    }
    if (!Number.isInteger(c.rgb) || c.rgb < 0 || c.rgb > 0xffffff) {
      return { problem: `${c.rgb} is not a colour.` };
    }
  }
  for (const n of names) {
    if (!Number.isInteger(n.which) || n.which < 1 || n.which > 16) {
      return { problem: `There is no custom colour ${n.which}.` };
    }
    if (n.name.length === 0) return { problem: "A custom colour's name may not be empty." };
    if (n.name.length > 30) {
      return { problem: "A custom colour's name may be at most 30 characters." };
    }
  }
  const next = {
    normal: [...now.normal],
    bold: [...now.bold],
    customText: [...now.customText],
    customBack: [...now.customBack],
    customNames: [...now.customNames],
  };
  for (const c of colours) next[c.table][c.which - 1] = c.rgb;
  for (const n of names) next.customNames[n.which - 1] = n.name;
  return { ok: next };
}

const channels = (c: number): [number, number, number] => [
  c & 0xff,
  (c >> 8) & 0xff,
  (c >> 16) & 0xff,
];
const pack = ([r, g, b]: readonly number[]): number => {
  const k = (n: number | undefined) => Math.max(0, Math.min(255, Math.round(n ?? 0)));
  return k(r) | (k(g) << 8) | (k(b) << 16);
};

/** The stand-in's plain adjustment of one colour. */
export function standInAdjust(colour: number, method: ColourAdjustment): number {
  const rgb = channels(colour & 0xffffff);
  const mean = (rgb[0] + rgb[1] + rgb[2]) / 3;
  switch (method) {
    case "invert":
      return pack(rgb.map((n) => 255 - n));
    case "lighter":
      return pack(rgb.map((n) => n + 5));
    case "darker":
      return pack(rgb.map((n) => n - 5));
    case "moreColour":
      return pack(rgb.map((n) => n + (n - mean) * 0.05));
    case "lessColour":
      return pack(rgb.map((n) => n - (n - mean) * 0.05));
  }
}
