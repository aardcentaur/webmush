// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Windows bitmap (raster) fonts: a .fon file (a 16-bit "NE" executable whose
// RT_FONT resources are fonts) or a bare .fnt resource. Each resource is one
// face at one pixel size: its header holds what GDI reports as TEXTMETRIC,
// and a table gives each character's width and its bitmap.
//
// The layout read here is Microsoft's published FNT format, versions 2.0
// and 3.0 (raster only; vector fonts and version 1.0 are refused). A .fon
// in the 32-bit "PE" layout is refused too: such files are rare.
//
// Reads bytes only; it never looks for files. Throws on bytes it cannot read.

/** One face of a bitmap font file at one size. */
export interface BitmapFace {
  /** The face name (dfFace), the family a plugin asks for. */
  readonly family: string;
  readonly points: number;
  readonly vertRes: number;
  readonly horizRes: number;
  readonly ascent: number;
  readonly internalLeading: number;
  readonly externalLeading: number;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strikeout: boolean;
  readonly weight: number;
  readonly charSet: number;
  /** 0 for a proportional face; else every character's width. */
  readonly pixWidth: number;
  readonly pixHeight: number;
  /** dfPitchAndFamily: the family in the high nibble; bit 0 set means
   * variable pitch (as TEXTMETRIC's TMPF_FIXED_PITCH does). */
  readonly pitchAndFamily: number;
  readonly avgWidth: number;
  readonly maxWidth: number;
  readonly firstChar: number;
  readonly lastChar: number;
  /** Relative to firstChar, as stored. */
  readonly defaultChar: number;
  readonly breakChar: number;
  /** Width of each character firstChar..lastChar (the stored table). */
  readonly widths: Uint16Array;
  /** Where each character's bitmap starts in `bytes`. */
  readonly offsets: Uint32Array;
  readonly bytes: Uint8Array;
}

const RT_FONT = 0x8008;

const ascii = (b: Uint8Array, o: number, n: number): string =>
  String.fromCharCode(...b.subarray(o, o + n));

/** Whether the bytes start as a bitmap font file this reader may handle
 * (an executable or a bare FNT resource), before reading it. */
export function looksLikeBitmapFont(bytes: Uint8Array): boolean {
  if (bytes.length < 2) return false;
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) return true; // "MZ"
  const v = bytes[0]! | (bytes[1]! << 8);
  return (v === 0x200 || v === 0x300) && bytes.length >= 118;
}

/** Every face of a .fon (or a bare .fnt). Throws when the bytes are not a
 * raster font this reader handles. */
export function readBitmapFont(bytes: Uint8Array): BitmapFace[] {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    if (bytes.length < 0x40) throw new Error("truncated executable");
    const ne = d.getUint32(0x3c, true);
    if (ne + 0x40 > bytes.length) throw new Error("not a font executable");
    const sig = ascii(bytes, ne, 2);
    if (sig === "PE") throw new Error("32-bit font executables are not read");
    if (sig !== "NE") throw new Error("not a font executable");
    const table = ne + d.getUint16(ne + 0x24, true);
    const shift = d.getUint16(table, true);
    if (shift > 16) throw new Error("bad resource table");
    const faces: BitmapFace[] = [];
    let p = table + 2;
    for (;;) {
      const type = d.getUint16(p, true);
      if (type === 0) break;
      const count = d.getUint16(p + 2, true);
      p += 8;
      for (let i = 0; i < count; i++, p += 12) {
        if (type !== RT_FONT) continue;
        const off = d.getUint16(p, true) * 2 ** shift;
        const len = d.getUint16(p + 2, true) * 2 ** shift;
        if (off + len > bytes.length) throw new Error("font resource past the end of the file");
        faces.push(readFnt(bytes.subarray(off, off + len)));
      }
    }
    if (!faces.length) throw new Error("no font resources");
    return faces;
  }
  return [readFnt(bytes)];
}

/** One FNT resource (versions 2.0 and 3.0, raster). */
export function readFnt(b: Uint8Array): BitmapFace {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 118) throw new Error("truncated font resource");
  const version = d.getUint16(0, true);
  if (version !== 0x200 && version !== 0x300) throw new Error("unsupported font resource version");
  if (d.getUint16(66, true) & 1) throw new Error("vector fonts are not read");
  const firstChar = b[95]!,
    lastChar = b[96]!;
  if (lastChar < firstChar) throw new Error("bad character range");
  const pixHeight = d.getUint16(88, true);
  const faceAt = d.getUint32(105, true);
  let family = "";
  if (faceAt > 0 && faceAt < b.length) {
    let end = faceAt;
    while (end < b.length && b[end] !== 0) end++;
    family = ascii(b, faceAt, end - faceAt);
  }
  // the table has one entry past lastChar (a sentinel)
  const n = lastChar - firstChar + 1;
  const entry = version === 0x200 ? 4 : 6,
    at = version === 0x200 ? 118 : 148;
  if (at + (n + 1) * entry > b.length) throw new Error("truncated character table");
  const widths = new Uint16Array(n),
    offsets = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const o = at + i * entry;
    widths[i] = d.getUint16(o, true);
    offsets[i] = version === 0x200 ? d.getUint16(o + 2, true) : d.getUint32(o + 2, true);
    const size = Math.ceil(widths[i]! / 8) * pixHeight;
    if (offsets[i]! + size > b.length) throw new Error("character bitmap past the end");
  }
  return {
    family,
    points: d.getUint16(68, true),
    vertRes: d.getUint16(70, true),
    horizRes: d.getUint16(72, true),
    ascent: d.getUint16(74, true),
    internalLeading: d.getUint16(76, true),
    externalLeading: d.getUint16(78, true),
    italic: b[80] !== 0,
    underline: b[81] !== 0,
    strikeout: b[82] !== 0,
    weight: d.getUint16(83, true),
    charSet: b[85]!,
    pixWidth: d.getUint16(86, true),
    pixHeight,
    pitchAndFamily: b[90]!,
    avgWidth: d.getUint16(91, true),
    maxWidth: d.getUint16(93, true),
    firstChar,
    lastChar,
    defaultChar: b[97]!,
    breakChar: b[98]!,
    widths,
    offsets,
    bytes: b,
  };
}

/** The face's character for a byte: itself if in range, else the default. */
export function bitmapIndex(face: BitmapFace, byte: number): number {
  if (byte >= face.firstChar && byte <= face.lastChar) return byte - face.firstChar;
  const def = face.defaultChar;
  return def <= face.lastChar - face.firstChar ? def : 0;
}

/** Whether pixel (x, y) of a character (an index from bitmapIndex) is set.
 * Bitmaps are stored in columns one byte wide, top to bottom, the leftmost
 * pixel in the high bit. */
export function bitmapPixel(face: BitmapFace, index: number, x: number, y: number): boolean {
  const byte = face.bytes[face.offsets[index]! + (x >> 3) * face.pixHeight + y]!;
  return ((byte >> (7 - (x & 7))) & 1) === 1;
}
