// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A small TrueType font built byte by byte, for tests that need a real font
// file without shipping one: every printable ASCII character is one box
// glyph, the space an empty one, all `advance` units wide on a 1000-unit
// em, so the font is fixed pitch and much wider than any usual monospace
// font. The tables are the ones a browser's font checker requires (head,
// hhea, maxp, OS/2, hmtx, cmap, loca, glyf, name, post), with their
// checksums. Named *.test.ts so the browser build leaves it out; it holds
// no tests itself.

export interface TtfSpec {
  /** The family name (name ID 1). */
  readonly family: string;
  /** "Regular", "Bold", "Italic" or "Bold Italic"; sets the style bits to match. */
  readonly style?: string;
  /** Each glyph's advance in font units (1000 to the em). Default 1000. */
  readonly advance?: number;
  /** The space's advance, when it differs from the other glyphs'. */
  readonly spaceAdvance?: number;
  /** The name table's records, in place of the Windows ones made from the family and style. */
  readonly names?: readonly NameRecord[];
  /** The character map's platform and encoding. Default 3 and 1, Windows Unicode. */
  readonly cmap?: readonly [number, number];
  /** False leaves the OS/2 table out. */
  readonly os2?: boolean;
  /** False has the post table say the font is not fixed pitch. */
  readonly postFixed?: boolean;
}

/** One record of a name table, with the string as the file's bytes. */
export interface NameRecord {
  readonly platform: number;
  readonly encoding: number;
  readonly language: number;
  readonly id: number;
  readonly bytes: readonly number[];
}

/** A string as UTF-16BE bytes. */
export function utf16be(s: string): number[] {
  const out = new Out();
  for (let i = 0; i < s.length; i++) out.u16(s.charCodeAt(i));
  return out.bytes;
}

class Out {
  readonly bytes: number[] = [];
  u8(v: number): this {
    this.bytes.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v >> 8).u8(v);
  }
  i16(v: number): this {
    return this.u16(v & 0xffff);
  }
  u32(v: number): this {
    return this.u16((v >>> 16) & 0xffff).u16(v & 0xffff);
  }
  tag(t: string): this {
    for (let i = 0; i < 4; i++) this.u8(t.charCodeAt(i));
    return this;
  }
  zeros(n: number): this {
    for (let i = 0; i < n; i++) this.u8(0);
    return this;
  }
}

function checksum(b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < b.length; i += 4) {
    sum =
      (sum +
        (((b[i] ?? 0) << 24) |
          ((b[i + 1] ?? 0) << 16) |
          ((b[i + 2] ?? 0) << 8) |
          (b[i + 3] ?? 0))) >>>
      0;
  }
  return sum;
}

/** The font file's bytes. */
export function buildTtf(spec: TtfSpec): Uint8Array {
  const style = spec.style ?? "Regular";
  const bold = /bold/i.test(style);
  const italic = /italic/i.test(style);
  const adv = spec.advance ?? 1000;
  // Glyphs: 0 .notdef (empty), 1 a box, 2 the space (empty).
  const numGlyphs = 3;
  const box = new Out()
    .i16(1) // one contour
    .i16(100)
    .i16(0)
    .i16(adv - 100)
    .i16(700) // bounds
    .u16(3) // the contour's last point
    .u16(0) // no instructions
    .u8(1)
    .u8(1)
    .u8(1)
    .u8(1) // four on-curve points, coordinates as 16-bit deltas
    .i16(100)
    .i16(adv - 200)
    .i16(0)
    .i16(-(adv - 200)) // x deltas
    .i16(0)
    .i16(0)
    .i16(700)
    .i16(0); // y deltas
  while (box.bytes.length % 2) box.u8(0);
  const glyf = box.bytes;
  const loca = new Out()
    .u16(0)
    .u16(0)
    .u16(glyf.length / 2)
    .u16(glyf.length / 2).bytes;

  const head = new Out()
    .u32(0x00010000)
    .u32(0x00010000) // version, revision
    .u32(0) // checkSumAdjustment, set at the end
    .u32(0x5f0f3cf5) // magic
    .u16(0x000b) // flags
    .u16(1000) // unitsPerEm
    .zeros(16) // created, modified
    .i16(0)
    .i16(0)
    .i16(adv)
    .i16(700)
    .u16((bold ? 1 : 0) | (italic ? 2 : 0)) // macStyle
    .u16(8) // lowestRecPPEM
    .i16(2) // fontDirectionHint
    .i16(0) // indexToLocFormat: short
    .i16(0).bytes;
  const hhea = new Out()
    .u32(0x00010000)
    .i16(800)
    .i16(-200)
    .i16(0)
    .u16(adv)
    .i16(0)
    .i16(0)
    .i16(adv)
    .i16(1)
    .i16(0)
    .i16(0)
    .zeros(8)
    .i16(0)
    .u16(numGlyphs).bytes;
  const maxp = new Out()
    .u32(0x00010000)
    .u16(numGlyphs)
    .u16(4)
    .u16(1)
    .u16(0)
    .u16(0)
    .u16(2)
    .u16(0)
    .u16(0)
    .u16(0)
    .u16(0)
    .u16(0)
    .u16(0)
    .u16(0)
    .u16(0).bytes;
  const weight = bold ? 700 : 400;
  const os2 = new Out()
    .u16(4)
    .i16(adv)
    .u16(weight)
    .u16(5)
    .u16(0)
    .i16(650)
    .i16(700)
    .i16(0)
    .i16(140)
    .i16(650)
    .i16(700)
    .i16(0)
    .i16(480)
    .i16(50)
    .i16(250)
    .i16(0) // strikeout size, position, family class
    .u8(2)
    .u8(0)
    .u8(bold ? 8 : 5)
    .u8(9)
    .zeros(6) // panose: monospaced
    .u32(1)
    .u32(0)
    .u32(0)
    .u32(0) // unicode ranges: Basic Latin
    .tag("MUDL")
    .u16((italic ? 0x01 : 0) | (bold ? 0x20 : 0) | (!bold && !italic ? 0x40 : 0))
    .u16(0x20)
    .u16(0x7e)
    .i16(800)
    .i16(-200)
    .i16(0)
    .u16(800)
    .u16(200)
    .u32(1)
    .u32(0) // code page ranges: Latin 1
    .i16(500)
    .i16(700)
    .u16(0)
    .u16(0x20)
    .u16(0).bytes;
  const hmtx = new Out();
  for (let g = 0; g < numGlyphs; g++)
    hmtx.u16(g === 2 ? (spec.spaceAdvance ?? adv) : adv).i16(g === 1 ? 100 : 0);
  // cmap: format 4; the space to glyph 2, 0x21 to 0x7E each to glyph 1, then the end segment.
  const segs = 3;
  const sub = new Out()
    .u16(4)
    .u16(0)
    .u16(0) // format, length (set below), language
    .u16(segs * 2)
    .u16(4)
    .u16(1)
    .u16(segs * 2 - 4)
    .u16(0x20)
    .u16(0x7e)
    .u16(0xffff) // ends
    .u16(0) // reserved
    .u16(0x20)
    .u16(0x21)
    .u16(0xffff) // starts
    .i16(2 - 0x20)
    .i16(0)
    .i16(1) // deltas
    .u16(0)
    .u16(4)
    .u16(0); // range offsets: the second segment reads the glyph array
  for (let c = 0x21; c <= 0x7e; c++) sub.u16(1);
  sub.bytes[2] = (sub.bytes.length >> 8) & 0xff;
  sub.bytes[3] = sub.bytes.length & 0xff;
  const cmap = new Out()
    .u16(0)
    .u16(1)
    .u16(spec.cmap?.[0] ?? 3)
    .u16(spec.cmap?.[1] ?? 1)
    .u32(12);
  cmap.bytes.push(...sub.bytes);
  // name: family, subfamily, unique, full and PostScript names, Windows Unicode English.
  const postscript = `${spec.family}-${style}`.replace(/[^A-Za-z0-9-]/g, "");
  const names: [number, string][] = [
    [1, spec.family],
    [2, style],
    [3, `${spec.family} ${style} test`],
    [4, style === "Regular" ? spec.family : `${spec.family} ${style}`],
    [6, postscript],
  ];
  const records =
    spec.names ??
    names.map(([id, s]) => ({
      platform: 3,
      encoding: 1,
      language: 0x409,
      id,
      bytes: utf16be(s),
    }));
  const strings: number[] = [];
  const name = new Out()
    .u16(0)
    .u16(records.length)
    .u16(6 + records.length * 12);
  for (const r of records) {
    name
      .u16(r.platform)
      .u16(r.encoding)
      .u16(r.language)
      .u16(r.id)
      .u16(r.bytes.length)
      .u16(strings.length);
    strings.push(...r.bytes);
  }
  name.bytes.push(...strings);
  const post = new Out()
    .u32(0x00030000)
    .u32(0)
    .i16(-100)
    .i16(50)
    .u32(spec.postFixed === false ? 0 : 1)
    .u32(0)
    .u32(0)
    .u32(0)
    .u32(0).bytes;

  const tables: [string, number[]][] = (
    [
      ...(spec.os2 === false ? [] : [["OS/2", os2]]),
      ["cmap", cmap.bytes],
      ["glyf", glyf],
      ["head", head],
      ["hhea", hhea],
      ["hmtx", hmtx.bytes],
      ["loca", loca],
      ["maxp", maxp],
      ["name", name.bytes],
      ["post", post],
    ] as [string, number[]][]
  ).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const n = tables.length;
  let pow = 1,
    log = 0;
  while (pow * 2 <= n) {
    pow *= 2;
    log++;
  }
  const file = new Out()
    .u32(0x00010000)
    .u16(n)
    .u16(pow * 16)
    .u16(log)
    .u16(n * 16 - pow * 16);
  let offset = 12 + n * 16;
  const body: number[] = [];
  let headAt = 0;
  for (const [t, data] of tables) {
    file.tag(t).u32(checksum(data)).u32(offset).u32(data.length);
    if (t === "head") headAt = offset;
    const padded = [...data];
    while (padded.length % 4) padded.push(0);
    body.push(...padded);
    offset += padded.length;
  }
  const all = [...file.bytes, ...body];
  const adjust = (0xb1b0afba - checksum(all)) >>> 0;
  all[headAt + 8] = adjust >>> 24;
  all[headAt + 9] = (adjust >>> 16) & 0xff;
  all[headAt + 10] = (adjust >>> 8) & 0xff;
  all[headAt + 11] = adjust & 0xff;
  return new Uint8Array(all);
}
