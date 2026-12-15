// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Windows bitmap font files built byte by byte, for the tests: FNT
// resources laid out as Microsoft documents them, and a 16-bit executable
// (.fon) holding them.
//
// Not a test (it defines none); named *.test.ts so that the build leaves it
// out of the browser bundle.

export interface FntSpec {
  family: string;
  height: number;
  ascent: number;
  internalLeading: number;
  weight?: number;
  italic?: boolean;
  first?: number;
  last?: number;
  /** Relative to first. */
  defaultChar?: number;
  /** null: every character this wide (fixed pitch); else per character. */
  width: (c: number) => number;
  pixel: (c: number, x: number, y: number) => boolean;
  fixed: boolean;
  version?: 0x200 | 0x300;
}

/** One FNT resource, laid out as Microsoft documents it. */
export function buildFnt(s: FntSpec): Uint8Array {
  const v3 = s.version === 0x300;
  const first = s.first ?? 32,
    last = s.last ?? 255,
    n = last - first + 1;
  const headerSize = v3 ? 148 : 118,
    entry = v3 ? 6 : 4;
  const tableEnd = headerSize + (n + 1) * entry;
  const nameAt = tableEnd,
    nameBytes = [...s.family].map((c) => c.charCodeAt(0));
  let at = nameAt + nameBytes.length + 1;
  const offsets: number[] = [],
    widths: number[] = [];
  const bitmaps: number[][] = [];
  for (let c = first; c <= last; c++) {
    const w = s.width(c),
      cols = Math.ceil(w / 8);
    const bits: number[] = new Array(cols * s.height).fill(0);
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < s.height; y++) {
        if (s.pixel(c, x, y)) bits[(x >> 3) * s.height + y]! |= 0x80 >> (x & 7);
      }
    }
    offsets.push(at);
    widths.push(w);
    bitmaps.push(bits);
    at += bits.length;
  }
  const out = new Uint8Array(at);
  const d = new DataView(out.buffer);
  const maxW = Math.max(...widths);
  const avg = s.fixed ? widths[0]! : Math.round(widths.reduce((a, b) => a + b, 0) / n);
  d.setUint16(0, v3 ? 0x300 : 0x200, true);
  d.setUint32(2, at, true);
  d.setUint16(68, 10, true); // points
  d.setUint16(70, 96, true);
  d.setUint16(72, 96, true);
  d.setUint16(74, s.ascent, true);
  d.setUint16(76, s.internalLeading, true);
  out[80] = s.italic ? 1 : 0;
  d.setUint16(83, s.weight ?? 400, true);
  out[85] = 0; // ANSI
  d.setUint16(86, s.fixed ? widths[0]! : 0, true);
  d.setUint16(88, s.height, true);
  out[90] = s.fixed ? 0x30 : 0x21;
  d.setUint16(91, avg, true);
  d.setUint16(93, maxW, true);
  out[95] = first;
  out[96] = last;
  out[97] = s.defaultChar ?? 0x3f - first;
  out[98] = 0x20 - first;
  d.setUint32(105, nameAt, true);
  for (let i = 0; i <= n; i++) {
    const o = headerSize + i * entry;
    const w = i < n ? widths[i]! : 0,
      off = i < n ? offsets[i]! : at;
    d.setUint16(o, w, true);
    if (v3) d.setUint32(o + 2, off, true);
    else d.setUint16(o + 2, off, true);
  }
  out.set(nameBytes, nameAt);
  bitmaps.forEach((b, i) => out.set(b, offsets[i]!));
  return out;
}

/** A 16-bit executable holding these FNT resources (and a font directory
 * resource first, which the reader must pass over). */
export function buildFon(fnts: readonly Uint8Array[]): Uint8Array {
  const ne = 64,
    table = ne + 64,
    shift = 4;
  const types = [
    { id: 0x8007, items: [new Uint8Array(16)] },
    { id: 0x8008, items: fnts },
  ];
  let tableSize = 2;
  for (const t of types) tableSize += 8 + t.items.length * 12;
  tableSize += 2;
  let at = Math.ceil((table + tableSize) / 16) * 16;
  const places: number[][] = [];
  for (const t of types) {
    places.push(
      t.items.map((b) => {
        const p = at;
        at = Math.ceil((at + b.length) / 16) * 16;
        return p;
      }),
    );
  }
  const out = new Uint8Array(at);
  const d = new DataView(out.buffer);
  out[0] = 0x4d;
  out[1] = 0x5a;
  d.setUint32(0x3c, ne, true);
  out[ne] = 0x4e;
  out[ne + 1] = 0x45;
  d.setUint16(ne + 0x24, table - ne, true);
  let p = table;
  d.setUint16(p, shift, true);
  p += 2;
  types.forEach((t, ti) => {
    d.setUint16(p, t.id, true);
    d.setUint16(p + 2, t.items.length, true);
    p += 8;
    t.items.forEach((b, i) => {
      d.setUint16(p, places[ti]![i]! >> shift, true);
      d.setUint16(p + 2, Math.ceil(b.length / 16), true);
      d.setUint16(p + 6, 0x8001 + i, true);
      p += 12;
      out.set(b, places[ti]![i]!);
    });
  });
  return out;
}

/** A small fixed-pitch family, "Tiny Fixed": a 6 px face (em 5) in four
 * styles and an 8 px one (em 7), regular only. Each character's pixels
 * follow a pattern from its code, so drawing can be checked exactly. */
export const tinyPixel = (c: number, x: number, y: number): boolean => (c + x * 3 + y) % 4 === 0;
export function tinyFixedFon(): Uint8Array {
  const face = (height: number, il: number, weight: number, italic: boolean, w: number) =>
    buildFnt({
      family: "Tiny Fixed",
      height,
      ascent: height - 1,
      internalLeading: il,
      weight,
      italic,
      fixed: true,
      width: () => w,
      pixel: tinyPixel,
    });
  return buildFon([
    face(6, 1, 400, false, 4),
    face(6, 1, 700, false, 4),
    face(6, 1, 400, true, 4),
    face(6, 1, 700, true, 4),
    face(8, 1, 400, false, 5),
  ]);
}
