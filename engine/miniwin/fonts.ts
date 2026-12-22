// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Fonts as WindowFont makes them: which file answers a request (with the
// substitution rule for fonts WebMUSH does not have), MUSHclient's
// point-to-pixel rule, the TEXTMETRIC numbers GDI reports, and whole-pixel
// character widths. TrueType and OpenType files (fontfile.ts) and Windows
// bitmap fonts (fon.ts) are both served.
//
// Each metric rule is checked against the Windows recording (3_fonts.json) for the fonts this
// machine has; where a rule was inferred from few records it says so.
//
// The substitution rule, for a family the engine has no file for (the same
// answer on every machine and browser, because it depends only on the font
// files the engine was given, in the order given):
//  1. the family itself, if any file of it was added (case ignored);
//  2. Windows' own substitute for the kind asked for: Arial, or Courier New
//     when the request asks for fixed pitch (FONT_SUBSTITUTES);
//  3. the defaults of that kind, in the order set (the shipped fonts);
//  4. any family present of that kind (TrueType before bitmap, then by
//     name, case ignored), then any family present at all, in the same order;
//  5. the built-in fallback font, when no font file at all is present.
// A request asks for fixed pitch when its pitch and family say so, or when
// it names a family that is fixed pitch on Windows (FIXED_PITCH_FAMILIES).
// The plugin is told the substitute's name (WindowFontInfo 21) and numbers.

import {
  type BitmapFace,
  bitmapIndex,
  bitmapPixel,
  looksLikeBitmapFont,
  readBitmapFont,
} from "./fon.ts";
import type { GlyphImage } from "../api/miniwin.ts";
import { FontFile, isSfnt } from "./fontfile.ts";

/** What a plugin asked WindowFont for. */
export interface FontRequest {
  readonly name: string;
  /** WindowFont's size in points (0 means 10). */
  readonly size: number;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strikeout: boolean;
  readonly charset: number;
  readonly pitchAndFamily: number;
}

/** GDI's TEXTMETRIC for a font, in the order of WindowFontInfo 1..20. */
export interface TextMetrics {
  readonly height: number;
  readonly ascent: number;
  readonly descent: number;
  readonly internalLeading: number;
  readonly externalLeading: number;
  readonly aveCharWidth: number;
  readonly maxCharWidth: number;
  readonly weight: number;
  readonly overhang: number;
  readonly digitizedAspectX: number;
  readonly digitizedAspectY: number;
  readonly firstChar: number;
  readonly lastChar: number;
  readonly defaultChar: number;
  readonly breakChar: number;
  readonly italic: number;
  readonly underlined: number;
  readonly struckOut: number;
  readonly pitchAndFamily: number;
  readonly charSet: number;
}

/**
 * The substitution table: what a plugin gets when it asks for a font WebMUSH
 * does not have. It follows what Windows did for missing fonts in the
 * recording, and the plugin is told the substitute's numbers.
 *
 * `families` lists the families to try in order; the first one the engine
 * has wins. Windows' own choice comes first, so on a machine that has it the
 * numbers are Windows' exactly.
 */
export const FONT_SUBSTITUTES = {
  proportional: {
    families: ["Arial"],
    windows: "Arial",
    recorded:
      "Windows 10 gave Arial, with Arial's numbers at every size and style, for 'No Such Font WebMUSH', for the empty name, and for Andale Mono, Monaco, Geneva, Cascadia Mono, Lucida Sans Typewriter and DejaVu Sans Mono, which were not installed (3_fonts.json). Pitch and family 34 (FF_SWISS | VARIABLE_PITCH) also gave Arial.",
  },
  fixed: {
    families: ["Courier New"],
    windows: "Courier New",
    recorded:
      "With pitch and family 49 (FF_MODERN | FIXED_PITCH), 'No Such Font WebMUSH' and the empty name gave Courier New (charset_pitch_variants 5 and 7). Only that value was recorded; WebMUSH also takes FF_MODERN alone (0x30) as asking for fixed pitch.",
  },
  symbol: {
    families: [] as string[],
    windows: "Wingdings",
    recorded:
      "Charset 2 (SYMBOL) on Courier New gave Wingdings. Not modelled: WebMUSH keeps the requested font and reports charset 2.",
  },
} as const;

/** True when a request asks for fixed pitch: FIXED_PITCH in the low bits,
 * or the FF_MODERN family. */
export function wantsFixedPitch(pitchAndFamily: number): boolean {
  return (pitchAndFamily & 3) === 1 || (pitchAndFamily & 0xf0) === 0x30;
}

/**
 * Families that are fixed pitch where plugins were written (Windows' own
 * fixed-pitch fonts, and Dina, which plugins add themselves). When the
 * engine lacks one, the request is treated as asking for fixed pitch, so a
 * plugin that lays out columns gets a fixed-pitch substitute. Windows itself
 * never substitutes these (it has them); the names Windows lacked when it
 * was recorded (Andale Mono, Monaco, Cascadia Mono, DejaVu Sans Mono, Lucida
 * Sans Typewriter) are left out, so they keep Windows' recorded answer.
 */
export const FIXED_PITCH_FAMILIES: readonly string[] = [
  "courier new",
  "courier",
  "lucida console",
  "consolas",
  "fixedsys",
  "terminal",
  "dina",
];

/** The name the built-in fallback font goes by (WindowFontInfo 21, and
 * utils.getfontfamilies when the engine has no font file at all). */
export const FALLBACK_FAMILY = "Browser Monospace";

/**
 * MUSHclient's rule (miniwindow.cpp CMiniWindow::Font):
 * `lfHeight = -MulDiv(Size ? Size : 10.0, LOGPIXELSY, 72)` with 96 dots per
 * inch. MulDiv takes ints, so the size is cut to whole points first; MulDiv
 * rounds half away from zero. 7.5 pt is 7 pt is 9 px; 9.75 pt is 12 px;
 * -10 gives +13, a cell height; 0.5 cuts to 0, giving lfHeight 0.
 */
export function lfHeightFor(size: number): number {
  const points = Math.trunc(size ? size : 10.0);
  const v = (points * 96) / 72;
  const r = v < 0 ? -Math.round(-v) : Math.round(v);
  return r === 0 ? 0 : -r;
}

const scale = (v: number, ppem: number, upem: number): number => Math.round((v * ppem) / upem);

function verticalMetrics(f: FontFile, ppem: number): { ascent: number; descent: number } {
  const v = f.vdmx?.get(ppem);
  if (v) return { ascent: v.yMax, descent: -v.yMin };
  return {
    ascent: scale(f.os2.winAscent, ppem, f.unitsPerEm),
    descent: scale(f.os2.winDescent, ppem, f.unitsPerEm),
  };
}

/**
 * The em size in pixels GDI uses for an lfHeight: -lfHeight when negative (a
 * character height); when positive (a cell height), the largest em whose
 * ascent + descent fits. lfHeight 0 gives an em of 20 px: fitted to the one
 * recorded case (Courier New at size 0.5: height 22, "M" 12 px), not known
 * for other fonts.
 */
export function ppemFor(f: FontFile, lfHeight: number): number {
  if (lfHeight < 0) return -lfHeight;
  if (lfHeight === 0) return 20;
  let best = 1;
  for (let p = 1; p <= 255; p++) {
    const v = verticalMetrics(f, p);
    if (v.ascent + v.descent <= lfHeight) best = p;
  }
  return best;
}

const FF_ROMAN = 0x10,
  FF_SWISS = 0x20,
  FF_MODERN = 0x30,
  FF_SCRIPT = 0x40,
  FF_DECORATIVE = 0x50;

/**
 * tmPitchAndFamily for a TrueType font: the family from the PANOSE
 * classification (fixed pitch: FF_MODERN; sans-serif styles 11..13:
 * FF_SWISS; other serif styles: FF_ROMAN; script: FF_SCRIPT; decorative and
 * pictorial: FF_DECORATIVE), then TMPF_TRUETYPE | TMPF_VECTOR, and
 * TMPF_FIXED_PITCH (which means variable pitch) unless the font is fixed
 * pitch. Recorded: Arial, Tahoma, Verdana, Microsoft Sans Serif 39; Times New
 * Roman 23; Courier New 54.
 */
function pitchAndFamilyOf(f: FontFile): number {
  const [familyType, serif, , proportion] = f.os2.panose;
  const fixed = f.isFixedPitch || proportion === 9;
  let family: number;
  if (familyType === 3) family = FF_SCRIPT;
  else if (familyType === 4 || familyType === 5) family = FF_DECORATIVE;
  else if (fixed) family = FF_MODERN;
  else if (serif !== undefined && serif >= 11 && serif <= 13) family = FF_SWISS;
  else if (serif !== undefined && serif >= 2) family = FF_ROMAN;
  else family = f.os2.familyClass >> 8 === 8 ? FF_SWISS : FF_ROMAN;
  return family | 0x4 | 0x2 | (fixed ? 0 : 0x1);
}

/** A font as a window holds it: what is measured and drawn with it. */
export interface Font {
  /** WindowFontInfo(21): the face GDI selected (the substitute's, if one). */
  readonly face: string;
  /** Whether the requested family was missing and `face` stands in for it. */
  readonly substitute: boolean;
  /** Pixels per em. */
  readonly ppem: number;
  readonly metrics: TextMetrics;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strikeout: boolean;
  /** GDI emboldens (bold asked, the file is not bold): +1 px per character. */
  readonly syntheticBold: boolean;
  /** GDI slants (italic asked, the file is not italic): no width change. */
  readonly syntheticItalic: boolean;
  /** The TrueType file, or null for a bitmap font and for the built-in
   * fallback font. */
  readonly file: FontFile | null;
  /** For a bitmap font: a character's pixels, exactly as GDI draws them
   * (scaled, emboldened and slanted as GDI synthesises them). The glyph
   * source is not asked. */
  readonly bitmapGlyph?: (unit: number) => GlyphImage | null;
  /** For a bitmap font: where underline and strikeout bars go, as rows
   * from the cell's top, and their thickness. */
  readonly bars?: { readonly underline: number; readonly strikeout: number; readonly size: number };
  /** The whole-pixel advance of a UTF-16 code unit. */
  advance(unit: number): number;
  /** GetTextExtentPoint32's width: the sum of whole-pixel advances. */
  width(units: readonly number[]): number;
}

function fileFont(file: FontFile, req: FontRequest, face: string, substitute: boolean): Font {
  const ppem = ppemFor(file, lfHeightFor(req.size));
  const { ascent, descent } = verticalMetrics(file, ppem);
  const upem = file.unitsPerEm;
  const syntheticBold = req.bold && !file.isBold;
  const syntheticItalic = req.italic && !file.isItalic;
  const sb = syntheticBold ? 1 : 0;
  const extUnits = Math.max(
    0,
    file.hhea.lineGap -
      (file.os2.winAscent + file.os2.winDescent - (file.hhea.ascender - file.hhea.descender)),
  );
  // tmFirstChar: two below the first character the font maps; the default
  // and break characters follow it (recorded: 30/31/32 where the cmap starts
  // at space; 0/1/2 for Consolas and MS Gothic; 11/12/13 for Segoe UI).
  const first = Math.max(0, file.os2.usFirstCharIndex - 2);
  const metrics: TextMetrics = {
    height: ascent + descent,
    ascent,
    descent,
    internalLeading: ascent + descent - ppem,
    externalLeading: scale(extUnits, ppem, upem),
    aveCharWidth: scale(file.os2.xAvgCharWidth, ppem, upem) + sb,
    maxCharWidth: scale(file.xMax - file.xMin, ppem, upem) + sb,
    weight: syntheticBold ? 700 : file.os2.usWeightClass,
    overhang: 0,
    digitizedAspectX: 96,
    digitizedAspectY: 96,
    firstChar: first,
    lastChar: 255,
    defaultChar: first + 1,
    breakChar: first + 2,
    italic: req.italic ? 255 : 0,
    underlined: req.underline ? 255 : 0,
    struckOut: req.strikeout ? 255 : 0,
    pitchAndFamily: pitchAndFamilyOf(file),
    charSet: req.charset === 1 ? 0 : req.charset & 0xff,
  };
  const hdmx = file.hdmx.get(ppem);
  const cache = new Map<number, number>();
  const advance = (unit: number): number => {
    let a = cache.get(unit);
    if (a !== undefined) return a;
    const g = file.glyphFor(unit);
    // A code unit the font does not map adds nothing (inferred from
    // the recording: Arial's ANSI box string is one .notdef narrower on Windows, from 0x90).
    if (g === 0) a = 0;
    // hdmx holds the hinted whole-pixel widths for the sizes hinting changes;
    // otherwise the scaled advance, rounded. (Where neither hdmx nor LTSH
    // covers a size, Windows runs the hinting program, which is not modelled:
    // Arial and Times New Roman at 9 px are off by one on a few characters.)
    else a = (hdmx ? hdmx[g]! : scale(file.advances[g]!, ppem, upem)) + sb;
    cache.set(unit, a);
    return a;
  };
  return {
    face,
    substitute,
    ppem,
    metrics,
    bold: req.bold,
    italic: req.italic,
    underline: req.underline,
    strikeout: req.strikeout,
    syntheticBold,
    syntheticItalic,
    file,
    advance,
    width: (units) => units.reduce((s, u) => s + advance(u), 0),
  };
}

/** The built-in fallback font's advance for every character at a size, half an em. */
export function fallbackAdvance(ppem: number): number {
  return Math.max(1, Math.round(ppem / 2));
}

/** When no font file exists at all, a font must still be made (WindowFont
 * never fails for a missing name on Windows). These numbers are not
 * Windows': a box of em x 1.2 with half-em advances. */
function builtInFont(req: FontRequest): Font {
  const lf = lfHeightFor(req.size);
  const ppem = lf < 0 ? -lf : lf === 0 ? 20 : Math.max(1, Math.round(lf / 1.2));
  const ascent = Math.round(ppem * 0.9),
    descent = Math.round(ppem * 0.3);
  const w = fallbackAdvance(ppem);
  return {
    face: FALLBACK_FAMILY,
    substitute: true,
    ppem,
    metrics: {
      height: ascent + descent,
      ascent,
      descent,
      internalLeading: ascent + descent - ppem,
      externalLeading: 0,
      aveCharWidth: w,
      maxCharWidth: w,
      weight: req.bold ? 700 : 400,
      overhang: 0,
      digitizedAspectX: 96,
      digitizedAspectY: 96,
      firstChar: 30,
      lastChar: 255,
      defaultChar: 31,
      breakChar: 32,
      italic: req.italic ? 255 : 0,
      underlined: req.underline ? 255 : 0,
      struckOut: req.strikeout ? 255 : 0,
      pitchAndFamily: 0x30 | 0x6,
      charSet: req.charset === 1 ? 0 : req.charset & 0xff,
    },
    bold: req.bold,
    italic: req.italic,
    underline: req.underline,
    strikeout: req.strikeout,
    syntheticBold: false,
    syntheticItalic: false,
    file: null,
    advance: () => w,
    width: (units) => units.length * w,
  };
}

// --------------------------------------------------------------------------
// Bitmap fonts
// --------------------------------------------------------------------------

/**
 * GDI's choice of a bitmap face and a whole-number scale for a request, by
 * the font mapper's penalties: 150 for each pixel of height difference, 600
 * more when the result is taller than asked, and 50 + 20 x scale for scaling
 * a face up (GDI scales a bitmap font by whole numbers only, both ways).
 * Heights are character heights (cell less internal leading) for a negative
 * lfHeight, cell heights for a positive one. Fitted to every size of Dina
 * recorded on Windows (7.5 to 16 points): 14 and 16 points are its 10 px
 * face doubled. A style that differs costs less than one pixel of height,
 * and the regular face can be emboldened or slanted but not the reverse.
 * lfHeight 0 (no size) is not recorded: the first face of the closest style
 * is taken, unscaled.
 */
function chooseBitmap(
  faces: readonly BitmapFace[],
  req: FontRequest,
): { face: BitmapFace; k: number } {
  const lf = lfHeightFor(req.size);
  let best = { face: faces[0]!, k: 1 },
    bestPenalty = Infinity;
  for (const face of faces) {
    const bold = face.weight >= 600;
    let style = 0;
    if (bold !== req.bold) style += bold ? 60 : 30;
    if (face.italic !== req.italic) style += face.italic ? 8 : 4;
    for (let k = 1; k <= (lf === 0 ? 1 : 8); k++) {
      let p = style;
      if (lf !== 0) {
        const size = lf < 0 ? (face.pixHeight - face.internalLeading) * k : face.pixHeight * k;
        const diff = size - Math.abs(lf);
        p += diff > 0 ? 600 + 150 * diff : -150 * diff;
        if (k > 1) p += 50 + 20 * k;
      }
      if (p < bestPenalty) {
        bestPenalty = p;
        best = { face, k };
      }
    }
  }
  return best;
}

/** A UTF-16 code unit as a byte of the face's character set: Windows-1252
 * for ANSI faces; any other set takes the low byte of units below 256. A
 * unit the set cannot hold becomes "?", as Windows converts it. */
function byteFor(unit: number, charSet: number): number {
  if (charSet === 0) {
    if (unit < 0x80 || (unit >= 0xa0 && unit <= 0xff)) return unit;
    return CP1252_BYTE.get(unit) ?? 0x3f;
  }
  return unit < 0x100 ? unit : 0x3f;
}

function bitmapFont(
  faces: readonly BitmapFace[],
  req: FontRequest,
  name: string,
  substitute: boolean,
): Font {
  const { face, k } = chooseBitmap(faces, req);
  const syntheticBold = req.bold && face.weight < 600;
  const syntheticItalic = req.italic && !face.italic;
  const sb = syntheticBold ? 1 : 0;
  const height = face.pixHeight * k,
    ascent = face.ascent * k;
  // GDI slants a bitmap face by half a pixel per row, so the top row moves
  // (height - 1) / 2 pixels right; that is the overhang it reports
  // (recorded: Fixedsys italic 7 at height 15, bold italic 8).
  const slant = syntheticItalic ? Math.floor((height - 1) / 2) : 0;
  const metrics: TextMetrics = {
    height,
    ascent,
    descent: height - ascent,
    internalLeading: face.internalLeading * k,
    externalLeading: face.externalLeading * k,
    aveCharWidth: face.avgWidth * k + sb,
    maxCharWidth: face.maxWidth * k + sb,
    weight: syntheticBold ? 700 : face.weight,
    overhang: sb + slant,
    digitizedAspectX: face.horizRes * k,
    digitizedAspectY: face.vertRes * k,
    firstChar: face.firstChar,
    lastChar: face.lastChar,
    defaultChar: face.firstChar + face.defaultChar,
    breakChar: face.firstChar + face.breakChar,
    italic: req.italic || face.italic ? 255 : 0,
    underlined: req.underline ? 255 : 0,
    struckOut: req.strikeout ? 255 : 0,
    pitchAndFamily: face.pitchAndFamily & 0xf1,
    charSet: face.charSet,
  };
  const advance = (unit: number): number =>
    face.widths[bitmapIndex(face, byteFor(unit, face.charSet))]! * k + sb;
  const glyphs = new Map<number, GlyphImage | null>();
  const bitmapGlyph = (unit: number): GlyphImage | null => {
    const index = bitmapIndex(face, byteFor(unit, face.charSet));
    let img = glyphs.get(index);
    if (img !== undefined) return img;
    const w = face.widths[index]! * k;
    const width = w + sb + slant;
    const alpha = new Uint8Array(width * height);
    let any = false;
    for (let y = 0; y < height; y++) {
      const shift = syntheticItalic ? Math.floor((height - 1 - y) / 2) : 0;
      for (let x = 0; x < w; x++) {
        if (!bitmapPixel(face, index, Math.floor(x / k), Math.floor(y / k))) continue;
        any = true;
        alpha[y * width + x + shift] = 255;
        // GDI emboldens a bitmap face by drawing it again one pixel right
        if (sb) alpha[y * width + x + shift + 1] = 255;
      }
    }
    img = any ? { left: 0, top: 0, width, height, alpha } : null;
    glyphs.set(index, img);
    return img;
  };
  // Where GDI puts underline and strikeout on a bitmap face is not recorded:
  // the underline is one row (k rows scaled) below the baseline, the
  // strikeout two fifths of the character height above it.
  const em = (face.pixHeight - face.internalLeading) * k;
  const bars = {
    underline: Math.min(height - k, ascent + k),
    strikeout: ascent - Math.max(1, Math.round(em * 0.4)),
    size: k,
  };
  return {
    face: name,
    substitute,
    ppem: em,
    metrics,
    bold: req.bold,
    italic: req.italic,
    underline: req.underline,
    strikeout: req.strikeout,
    syntheticBold,
    syntheticItalic,
    file: null,
    bitmapGlyph,
    bars,
    advance,
    width: (units) => units.reduce((s, u) => s + advance(u), 0),
  };
}

// --------------------------------------------------------------------------
// The library
// --------------------------------------------------------------------------

const key = (name: string): string => name.trim().toLowerCase();

interface Family {
  /** As the first file of it names it. */
  readonly name: string;
  readonly faces: FontFile[];
  readonly bitmaps: BitmapFace[];
}

/** Whether a family is fixed pitch, by its first file. */
function familyIsFixed(f: Family): boolean {
  const t = f.faces[0];
  if (t) return t.isFixedPitch || t.os2.panose[3] === 9;
  const b = f.bitmaps[0];
  return b !== undefined && (b.pitchAndFamily & 1) === 0;
}

/**
 * The font files the engine has, by family and style. Files are given as
 * bytes; the library never looks for files itself.
 */
export class FontLibrary {
  readonly #families = new Map<string, Family>();

  /**
   * Adds a font file: a TrueType or OpenType font, a TrueType collection
   * (every face), or a Windows bitmap font (.fon or .fnt, every size).
   * Returns the family names it holds; throws if the bytes are none of
   * these, or cannot be read.
   */
  add(bytes: Uint8Array): string[] {
    const names: string[] = [];
    const family = (name: string): Family => {
      const k = key(name);
      let fam = this.#families.get(k);
      if (!fam) {
        fam = { name, faces: [], bitmaps: [] };
        this.#families.set(k, fam);
      }
      if (!names.includes(fam.name)) names.push(fam.name);
      return fam;
    };
    if (isSfnt(bytes)) {
      const faces = [new FontFile(bytes, 0)];
      if (String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!) === "ttcf") {
        const n = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8);
        for (let i = 1; i < n; i++) faces.push(new FontFile(bytes, i));
      }
      for (const f of faces) if (f.family) family(f.family).faces.push(f);
    } else if (looksLikeBitmapFont(bytes)) {
      for (const f of readBitmapFont(bytes)) if (f.family) family(f.family).bitmaps.push(f);
    } else {
      throw new Error("not a font file this reader handles");
    }
    return names;
  }

  /** The families present, as their files name them, in the order added. */
  families(): string[] {
    return [...this.#families.values()].map((f) => f.name);
  }

  has(family: string): boolean {
    return this.#families.has(key(family));
  }

  /** The file of a family closest to a style: exact style first, then the
   * regular face (GDI synthesises the rest). */
  static #pick(fam: Family, bold: boolean, italic: boolean): FontFile | null {
    const score = (f: FontFile): number =>
      (f.isBold === bold ? 2 : f.isBold ? -4 : 0) +
      (f.isItalic === italic ? 1 : f.isItalic ? -4 : 0);
    let best: FontFile | null = null,
      bestScore = -Infinity;
    for (const f of fam.faces) {
      const s = score(f);
      if (s > bestScore) {
        best = f;
        bestScore = s;
      }
    }
    return best;
  }

  /** The font of a family present, or null. TrueType wins over a bitmap
   * font of the same name. */
  #font(family: string, req: FontRequest, substitute: boolean): Font | null {
    const fam = this.#families.get(key(family));
    if (!fam) return null;
    const file = FontLibrary.#pick(fam, req.bold, req.italic);
    if (file) return fileFont(file, req, fam.name, substitute);
    if (fam.bitmaps.length) return bitmapFont(fam.bitmaps, req, fam.name, substitute);
    return null;
  }

  /** The families present of a kind (null: every family), TrueType before
   * bitmap, then by name with case ignored. */
  #present(fixed: boolean | null): string[] {
    const list = [...this.#families.values()].filter(
      (f) => fixed === null || familyIsFixed(f) === fixed,
    );
    list.sort((a, b) => {
      const ta = a.faces.length ? 0 : 1,
        tb = b.faces.length ? 0 : 1;
      if (ta !== tb) return ta - tb;
      const ka = key(a.name),
        kb = key(b.name);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    return list.map((f) => f.name);
  }

  /** Whether a request asks for fixed pitch (by its pitch and family, or by
   * naming a family that is fixed pitch on Windows). */
  static wantsFixed(req: FontRequest): boolean {
    return wantsFixedPitch(req.pitchAndFamily) || FIXED_PITCH_FAMILIES.includes(key(req.name));
  }

  /** WindowFont's font for a request, by the substitution rule at the top of
   * this file. Never fails. */
  create(req: FontRequest): Font {
    const own = this.#font(req.name, req, false);
    if (own) return own;
    const fixed = FontLibrary.wantsFixed(req);
    const table = fixed ? FONT_SUBSTITUTES.fixed : FONT_SUBSTITUTES.proportional;
    const defaults = fixed ? this.fixedDefaults : this.proportionalDefaults;
    for (const fam of [
      ...table.families,
      ...defaults,
      ...this.#present(fixed),
      ...this.#present(null),
    ]) {
      const f = this.#font(fam, req, true);
      if (f) return f;
    }
    return builtInFont(req);
  }

  /** The family a request would get (create's face), without making it. */
  substituteFor(req: FontRequest): string {
    return this.create(req).face;
  }

  /** Families WebMUSH ships, tried after Windows' own substitute (which fonts
   * ship is not yet settled). */
  proportionalDefaults: string[] = [];
  fixedDefaults: string[] = [];
}

// --------------------------------------------------------------------------
// Text as GDI receives it
// --------------------------------------------------------------------------

/** Windows-1252, the system code page of the recording machine: what an
 * ANSI string's bytes mean to GDI. */
const CP1252_HIGH = [
  0x20ac, 0x81, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039,
  0x0152, 0x8d, 0x017d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc,
  0x2122, 0x0161, 0x203a, 0x0153, 0x9d, 0x017e, 0x0178,
];

/** The reverse: a Windows-1252 character's byte. */
const CP1252_BYTE = new Map(CP1252_HIGH.map((u, i) => [u, 0x80 + i] as const));

export function ansiUnits(bytes: Uint8Array): number[] {
  return Array.from(bytes, (b) => (b >= 0x80 && b < 0xa0 ? CP1252_HIGH[b - 0x80]! : b));
}

/**
 * UTF-8 to UTF-16 code units, or null when MUSHclient's check
 * (_pcre_valid_utf, miniwindow.cpp CalculateUTF8length) rejects the bytes:
 * a bad lead byte, a missing or wrong continuation byte, an overlong form, a
 * surrogate, or a value above U+10FFFF.
 */
export function utf8Units(bytes: Uint8Array): number[] | null {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; ) {
    const c = bytes[i]!;
    let n: number, cp: number, min: number;
    if (c < 0x80) {
      out.push(c);
      i++;
      continue;
    } else if (c >= 0xc0 && c <= 0xdf) [n, cp, min] = [1, c & 0x1f, 0x80];
    else if (c >= 0xe0 && c <= 0xef) [n, cp, min] = [2, c & 0x0f, 0x800];
    else if (c >= 0xf0 && c <= 0xf7) [n, cp, min] = [3, c & 0x07, 0x10000];
    else return null;
    if (i + n >= bytes.length) return null;
    for (let k = 1; k <= n; k++) {
      const b = bytes[i + k];
      if (b === undefined || (b & 0xc0) !== 0x80) return null;
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
    if (cp >= 0x10000) {
      const v = cp - 0x10000;
      out.push(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
    } else out.push(cp);
    i += n + 1;
  }
  return out;
}
