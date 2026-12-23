// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A TrueType font file read for what Windows GDI reports about it: the
// tables behind TEXTMETRIC and whole-pixel advance widths, and the glyph
// outlines (for the test glyph source and for ink boxes).
//
// Its numbers match Windows' metrics exactly for Courier New. Reads bytes
// only; it never looks for files. TrueType collections (.ttc) are read face
// by face. OpenType files with PostScript (CFF) outlines give their metrics,
// but no outlines.

const tag = (d: DataView, o: number): string =>
  String.fromCharCode(d.getUint8(o), d.getUint8(o + 1), d.getUint8(o + 2), d.getUint8(o + 3));

/** Whether the bytes start as a TrueType or OpenType font or collection. */
export function isSfnt(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const t = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  return t === "\x00\x01\x00\x00" || t === "OTTO" || t === "true" || t === "ttcf";
}

export interface VdmxEntry {
  readonly yMax: number;
  readonly yMin: number;
}

export interface GlyphOutline {
  /** Contours of on-curve and off-curve points in font units, y up. */
  readonly contours: readonly (readonly { x: number; y: number; on: boolean }[])[];
  readonly xMin: number;
  readonly yMin: number;
  readonly xMax: number;
  readonly yMax: number;
}

/** One face of a font file. Throws on a file it cannot read. */
export class FontFile {
  readonly bytes: Uint8Array;
  /** The face of a collection this is (0 for a single font). */
  readonly faceIndex: number;
  readonly #d: DataView;
  readonly #tables = new Map<string, { off: number; len: number }>();

  readonly family: string;
  readonly subfamily: string;
  readonly unitsPerEm: number;
  readonly headFlags: number;
  readonly xMin: number;
  readonly yMin: number;
  readonly xMax: number;
  readonly yMax: number;
  readonly macStyle: number;
  readonly hhea: {
    readonly ascender: number;
    readonly descender: number;
    readonly lineGap: number;
    readonly numberOfHMetrics: number;
  };
  readonly numGlyphs: number;
  readonly advances: Uint16Array;
  readonly os2: {
    readonly xAvgCharWidth: number;
    readonly usWeightClass: number;
    readonly fsSelection: number;
    readonly familyClass: number;
    readonly panose: Uint8Array;
    readonly usFirstCharIndex: number;
    readonly usLastCharIndex: number;
    readonly winAscent: number;
    readonly winDescent: number;
    readonly strikeoutSize: number;
    readonly strikeoutPosition: number;
  };
  /** The post table says fixed pitch. For a file with no OS/2 table or no
   * Windows character map, also true when its printable ASCII characters all
   * have the same width. */
  readonly isFixedPitch: boolean;
  readonly underlinePosition: number;
  readonly underlineThickness: number;
  /** Unicode code point to glyph index, from the Windows cmap (platform 3).
   * A file without a readable one gives its Unicode cmap (platform 0). */
  readonly cmap: Map<number, number>;
  /** The cmap is a symbol one (3, 0): code points are looked up at 0xF000 + c. */
  readonly cmapSymbol: boolean;
  /** Whole-pixel advances per ppem (the hdmx table). */
  readonly hdmx: Map<number, Uint8Array>;
  /** The ppem at and above which each glyph scales linearly (LTSH), if any. */
  readonly ltsh: Uint8Array | null;
  /** Whole-pixel yMax / yMin per ppem for a 1:1 device (VDMX), if any. */
  readonly vdmx: Map<number, VdmxEntry> | null;

  /** `face` picks a face of a collection. */
  constructor(bytes: Uint8Array, face = 0) {
    this.bytes = bytes;
    this.faceIndex = face;
    if (!isSfnt(bytes)) throw new Error("not a TrueType or OpenType font");
    const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.#d = d;
    let base = 0;
    if (tag(d, 0) === "ttcf") {
      const n = d.getUint32(8);
      if (face >= n) throw new Error(`font collection has ${n} faces`);
      base = d.getUint32(12 + face * 4);
    }
    const numTables = d.getUint16(base + 4);
    for (let i = 0; i < numTables; i++) {
      const r = base + 12 + i * 16;
      this.#tables.set(tag(d, r), { off: d.getUint32(r + 8), len: d.getUint32(r + 12) });
    }
    const T = (t: string): number => {
      const e = this.#tables.get(t);
      if (!e) throw new Error(`font has no ${t} table`);
      return e.off;
    };
    const head = T("head");
    this.unitsPerEm = d.getUint16(head + 18);
    this.headFlags = d.getUint16(head + 16);
    this.xMin = d.getInt16(head + 36);
    this.yMin = d.getInt16(head + 38);
    this.xMax = d.getInt16(head + 40);
    this.yMax = d.getInt16(head + 42);
    this.macStyle = d.getUint16(head + 44);
    const hhea = T("hhea");
    this.hhea = {
      ascender: d.getInt16(hhea + 4),
      descender: d.getInt16(hhea + 6),
      lineGap: d.getInt16(hhea + 8),
      numberOfHMetrics: d.getUint16(hhea + 34),
    };
    this.numGlyphs = d.getUint16(T("maxp") + 4);
    const hm = T("hmtx");
    this.advances = new Uint16Array(this.numGlyphs);
    for (let g = 0; g < this.numGlyphs; g++) {
      this.advances[g] = d.getUint16(hm + Math.min(g, this.hhea.numberOfHMetrics - 1) * 4);
    }
    const post = this.#tables.get("post");
    this.underlinePosition = post ? d.getInt16(post.off + 8) : 0;
    this.underlineThickness = post ? d.getInt16(post.off + 10) : 0;
    this.family = this.#name(1);
    this.subfamily = this.#name(2);
    const [cmap, symbol, windowsMap] = this.#cmap();
    this.cmap = cmap;
    this.cmapSymbol = symbol;
    const os2 = this.#tables.get("OS/2")?.off;
    this.os2 =
      os2 === undefined
        ? this.#os2FromOtherTables()
        : {
            xAvgCharWidth: d.getInt16(os2 + 2),
            usWeightClass: d.getUint16(os2 + 4),
            fsSelection: d.getUint16(os2 + 62),
            familyClass: d.getInt16(os2 + 30),
            panose: bytes.slice(os2 + 32, os2 + 42),
            usFirstCharIndex: d.getUint16(os2 + 64),
            usLastCharIndex: d.getUint16(os2 + 66),
            winAscent: d.getUint16(os2 + 74),
            winDescent: d.getUint16(os2 + 76),
            strikeoutSize: d.getInt16(os2 + 26),
            strikeoutPosition: d.getInt16(os2 + 28),
          };
    this.isFixedPitch =
      (post !== undefined && d.getUint32(post.off + 12) !== 0) ||
      ((os2 === undefined || !windowsMap) && this.#asciiIsOneWidth());
    this.hdmx = new Map();
    const hd = this.#tables.get("hdmx");
    if (hd) {
      const num = d.getInt16(hd.off + 2),
        size = d.getUint32(hd.off + 4);
      for (let r = 0; r < num; r++) {
        const o = hd.off + 8 + r * size;
        this.hdmx.set(d.getUint8(o), bytes.subarray(o + 2, o + 2 + this.numGlyphs));
      }
    }
    const lt = this.#tables.get("LTSH");
    this.ltsh = lt ? bytes.subarray(lt.off + 4, lt.off + 4 + d.getUint16(lt.off + 2)) : null;
    this.vdmx = this.#vdmx();
  }

  /** Whether the file's own style is bold or italic. */
  get isBold(): boolean {
    return (this.os2.fsSelection & 0x20) !== 0 || this.os2.usWeightClass >= 600;
  }
  get isItalic(): boolean {
    return (this.os2.fsSelection & 0x01) !== 0;
  }

  /**
   * The OS/2 values of a file that has no OS/2 table. The ascent and descent
   * are the hhea table's, and the weight and style come from macStyle. The
   * average width is that of every glyph wider than zero, as OS/2 version 3
   * defines it. The first and last characters are those of the character map.
   * The strikeout bar is a twentieth of the em thick and a quarter of the em
   * above the baseline. The family class and PANOSE are zero.
   */
  #os2FromOtherTables(): FontFile["os2"] {
    const bold = (this.macStyle & 1) !== 0,
      italic = (this.macStyle & 2) !== 0;
    const wide = this.advances.filter((a) => a > 0);
    let first = 0xffff,
      last = 0;
    for (const cp of this.cmap.keys()) {
      first = Math.min(first, cp);
      last = Math.max(last, Math.min(cp, 0xffff));
    }
    return {
      xAvgCharWidth: Math.round(wide.reduce((sum, a) => sum + a, 0) / Math.max(1, wide.length)),
      usWeightClass: bold ? 700 : 400,
      fsSelection: (italic ? 0x01 : 0) | (bold ? 0x20 : 0) | (bold || italic ? 0 : 0x40),
      familyClass: 0,
      panose: new Uint8Array(10),
      usFirstCharIndex: this.cmap.size ? first : 0,
      usLastCharIndex: last,
      winAscent: Math.max(0, this.hhea.ascender),
      winDescent: Math.max(0, -this.hhea.descender),
      strikeoutSize: Math.round(this.unitsPerEm / 20),
      strikeoutPosition: Math.round(this.unitsPerEm / 4),
    };
  }

  /** Whether the font maps every printable ASCII character, all to glyphs of one width. */
  #asciiIsOneWidth(): boolean {
    const width = this.advances[this.glyphFor(0x20)];
    for (let c = 0x20; c <= 0x7e; c++) {
      const g = this.glyphFor(c);
      if (g === 0 || this.advances[g] !== width) return false;
    }
    return true;
  }

  /**
   * A name of the name table, "" when the file has none. A Windows record
   * (platform 3) is preferred, then a Unicode one (platform 0), then a
   * Macintosh Roman one (platform 1, encoding 0). English is preferred among
   * the Windows records and among the Macintosh ones.
   */
  #name(id: number): string {
    const e = this.#tables.get("name");
    if (!e) return "";
    const d = this.#d,
      n = e.off,
      count = d.getUint16(n + 2),
      strOff = n + d.getUint16(n + 4);
    let best = 0,
      at = 0,
      len = 0;
    for (let i = 0; i < count; i++) {
      const r = n + 6 + i * 12;
      if (d.getUint16(r + 6) !== id) continue;
      const pid = d.getUint16(r),
        eid = d.getUint16(r + 2),
        lid = d.getUint16(r + 4);
      let rank = 0;
      if (pid === 3 && (eid === 1 || eid === 0)) rank = lid === 0x409 ? 5 : 4;
      else if (pid === 0) rank = 3;
      else if (pid === 1 && eid === 0) rank = lid === 0 ? 2 : 1;
      // The last English Windows record is taken, and the first of any other rank.
      if (rank <= best && rank !== 5) continue;
      best = rank;
      len = d.getUint16(r + 8);
      at = strOff + d.getUint16(r + 10);
    }
    if (best <= 2) return new TextDecoder("macintosh").decode(this.bytes.subarray(at, at + len));
    let s = "";
    for (let k = 0; k + 1 < len; k += 2) s += String.fromCharCode(d.getUint16(at + k));
    return s;
  }

  /** The character map, whether it is a symbol one, and whether it is a Windows one. */
  #cmap(): [Map<number, number>, boolean, boolean] {
    const map = new Map<number, number>();
    const e = this.#tables.get("cmap");
    if (!e) return [map, false, false];
    const d = this.#d,
      c = e.off,
      n = d.getUint16(c + 2);
    // A null encoding takes any.
    const find = (pid: number, eid: number | null, fmt: number): number | null => {
      for (let i = 0; i < n; i++) {
        const r = c + 4 + i * 8;
        const sub = c + d.getUint32(r + 4);
        if (
          d.getUint16(r) === pid &&
          (eid === null || d.getUint16(r + 2) === eid) &&
          d.getUint16(sub) === fmt
        ) {
          return sub;
        }
      }
      return null;
    };
    let f12 = find(3, 10, 12);
    let symbol = false;
    let sub = find(3, 1, 4);
    if (sub === null) {
      sub = find(3, 0, 4);
      symbol = sub !== null;
    }
    const windows = f12 !== null || sub !== null;
    if (!windows) {
      f12 = find(0, null, 12);
      sub = find(0, null, 4);
    }
    if (f12 !== null) {
      const groups = d.getUint32(f12 + 12);
      for (let i = 0; i < groups; i++) {
        const s = d.getUint32(f12 + 16 + i * 12),
          en = d.getUint32(f12 + 20 + i * 12),
          g = d.getUint32(f12 + 24 + i * 12);
        for (let cp = s; cp <= en; cp++) if (g + cp - s) map.set(cp, g + cp - s);
      }
    }
    if (sub !== null) {
      const segX2 = d.getUint16(sub + 6);
      const ends = sub + 14,
        starts = ends + segX2 + 2,
        deltas = starts + segX2,
        ros = deltas + segX2;
      for (let s = 0; s < segX2 / 2; s++) {
        const end = d.getUint16(ends + s * 2),
          start = d.getUint16(starts + s * 2);
        const delta = d.getInt16(deltas + s * 2),
          ro = d.getUint16(ros + s * 2);
        for (let cp = start; cp <= end && cp !== 0xffff; cp++) {
          if (map.has(cp)) continue;
          let g: number;
          if (ro === 0) g = (cp + delta) & 0xffff;
          else {
            g = d.getUint16(ros + s * 2 + ro + (cp - start) * 2);
            if (g !== 0) g = (g + delta) & 0xffff;
          }
          if (g) map.set(cp, g);
        }
      }
    }
    return [map, symbol, windows];
  }

  #vdmx(): Map<number, VdmxEntry> | null {
    const e = this.#tables.get("VDMX");
    if (!e) return null;
    const d = this.#d,
      v = e.off,
      numRatios = d.getUint16(v + 4);
    for (let r = 0; r < numRatios; r++) {
      const o = v + 6 + r * 4;
      const x = d.getUint8(o + 1),
        y0 = d.getUint8(o + 2),
        y1 = d.getUint8(o + 3);
      // the first ratio group that covers a 1:1 device (x 0 means "any")
      if (!(x === 0 || (y0 <= x && x <= y1))) continue;
      const g = v + d.getUint16(v + 6 + numRatios * 4 + r * 2);
      const recs = d.getUint16(g);
      const m = new Map<number, VdmxEntry>();
      for (let k = 0; k < recs; k++) {
        const q = g + 4 + k * 6;
        m.set(d.getUint16(q), { yMax: d.getInt16(q + 2), yMin: d.getInt16(q + 4) });
      }
      return m;
    }
    return null;
  }

  /** The glyph for a UTF-16 code unit or code point, 0 if unmapped. */
  glyphFor(unit: number): number {
    if (this.cmapSymbol) return this.cmap.get(0xf000 + unit) ?? this.cmap.get(unit) ?? 0;
    return this.cmap.get(unit) ?? 0;
  }

  /** A glyph's outline (simple and composite glyphs), or null for an empty
   * glyph or a font without TrueType outlines. */
  outline(glyph: number, depth = 0): GlyphOutline | null {
    const loca = this.#tables.get("loca"),
      glyf = this.#tables.get("glyf"),
      head = this.#tables.get("head");
    if (!loca || !glyf || !head || glyph >= this.numGlyphs || depth > 8) return null;
    const d = this.#d;
    const long = d.getInt16(head.off + 50) === 1;
    const at = (i: number): number =>
      long ? d.getUint32(loca.off + i * 4) : d.getUint16(loca.off + i * 2) * 2;
    const start = at(glyph),
      end = at(glyph + 1);
    if (end <= start) return null;
    const g = glyf.off + start;
    const nContours = d.getInt16(g);
    const box = {
      xMin: d.getInt16(g + 2),
      yMin: d.getInt16(g + 4),
      xMax: d.getInt16(g + 6),
      yMax: d.getInt16(g + 8),
    };
    if (nContours >= 0) {
      const endPts: number[] = [];
      for (let i = 0; i < nContours; i++) endPts.push(d.getUint16(g + 10 + i * 2));
      const nPts = nContours ? endPts[nContours - 1]! + 1 : 0;
      let p = g + 10 + nContours * 2;
      p += 2 + d.getUint16(p); // instructions
      const flags: number[] = [];
      while (flags.length < nPts) {
        const f = d.getUint8(p++);
        flags.push(f);
        if (f & 8) {
          let rep = d.getUint8(p++);
          while (rep-- > 0) flags.push(f);
        }
      }
      const xs: number[] = [],
        ys: number[] = [];
      let v = 0;
      for (const f of flags) {
        if (f & 2) {
          const dx = d.getUint8(p++);
          v += f & 16 ? dx : -dx;
        } else if (!(f & 16)) {
          v += d.getInt16(p);
          p += 2;
        }
        xs.push(v);
      }
      v = 0;
      for (const f of flags) {
        if (f & 4) {
          const dy = d.getUint8(p++);
          v += f & 32 ? dy : -dy;
        } else if (!(f & 32)) {
          v += d.getInt16(p);
          p += 2;
        }
        ys.push(v);
      }
      const contours: { x: number; y: number; on: boolean }[][] = [];
      let s = 0;
      for (const e of endPts) {
        const c: { x: number; y: number; on: boolean }[] = [];
        for (let i = s; i <= e; i++) c.push({ x: xs[i]!, y: ys[i]!, on: (flags[i]! & 1) !== 0 });
        contours.push(c);
        s = e + 1;
      }
      return { contours, ...box };
    }
    // a composite glyph: components placed by offsets (point matching and
    // scaled components are read; a transform's scale is applied)
    const contours: { x: number; y: number; on: boolean }[][] = [];
    let p = g + 10;
    for (;;) {
      const flags = d.getUint16(p),
        comp = d.getUint16(p + 2);
      p += 4;
      let dx: number, dy: number;
      if (flags & 1) {
        dx = d.getInt16(p);
        dy = d.getInt16(p + 2);
        p += 4;
      } else {
        dx = d.getInt8(p);
        dy = d.getInt8(p + 1);
        p += 2;
      }
      if (!(flags & 2)) dx = dy = 0; // point-matched components: not placed
      let a = 1,
        b = 0,
        c = 0,
        e = 1;
      const f2 = (o: number): number => d.getInt16(o) / 16384;
      if (flags & 8) {
        a = e = f2(p);
        p += 2;
      } else if (flags & 0x40) {
        a = f2(p);
        e = f2(p + 2);
        p += 4;
      } else if (flags & 0x80) {
        a = f2(p);
        b = f2(p + 2);
        c = f2(p + 4);
        e = f2(p + 6);
        p += 8;
      }
      const o = this.outline(comp, depth + 1);
      if (o) {
        for (const ct of o.contours) {
          contours.push(
            ct.map((q) => ({ x: a * q.x + c * q.y + dx, y: b * q.x + e * q.y + dy, on: q.on })),
          );
        }
      }
      if (!(flags & 0x20)) break;
    }
    return { contours, ...box };
  }
}
