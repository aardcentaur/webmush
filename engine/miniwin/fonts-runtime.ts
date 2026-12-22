// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Fonts and glyphs at run time.
//
// - The fonts the engine starts with are font files in the store, read
//   through a `MiniwinFontStore` the start-up gives (fontFolderStore makes
//   one over a folder). Each file serves as the proportional or the
//   fixed-pitch default for fonts the engine lacks. The font files in the
//   install folder are loaded next, as AddFont loads a file, as Fiendish's
//   MUSHclient loads the font files beside itself when it starts. They serve
//   as no default. A plugin adds more with AddFont.
// - A plugin asking for a font the engine lacks gets a substitute by the
//   rule at the top of fonts.ts, and is told the substitute's name and
//   numbers.
// - Glyph shapes: in a worker with OffscreenCanvas and FontFace, the browser
//   draws them (canvas-glyphs.ts), each TrueType or OpenType file given to it
//   from its bytes; anywhere else (Node), the outline source draws them from
//   the font file. Bitmap fonts are drawn from their own bitmaps everywhere.

import type { GlyphSource, MiniwinFontStore, MiniwinLocalFonts } from "../api/miniwin.ts";
import { CanvasGlyphSource, type CanvasScope } from "./canvas-glyphs.ts";
import type { Miniwindows } from "./engine.ts";
import { isSfnt } from "./fontfile.ts";
import { FontLibrary } from "./fonts.ts";
import { OutlineGlyphSource } from "./glyphs.ts";

/**
 * Reads every font file of the store into the engine and sets the
 * substitution defaults from their roles, in the store's order. A file that
 * cannot be read or is not a font this engine reads is left out. Returns
 * the families loaded.
 */
export function loadShippedFonts(engine: Miniwindows, store: MiniwinFontStore): string[] {
  const proportional: string[] = [],
    fixed: string[] = [],
    all: string[] = [];
  for (const entry of store.list()) {
    const bytes = store.read(entry.path);
    if (!bytes) continue;
    let families: string[];
    try {
      families = engine.addFont(bytes);
    } catch {
      continue; // not a font this reader understands
    }
    for (const f of families) {
      if (!all.includes(f)) all.push(f);
      const list = entry.role === "fixed" ? fixed : proportional;
      if (!list.includes(f)) list.push(f);
    }
  }
  engine.setFontDefaults(proportional, fixed);
  return all;
}

/**
 * Loads every font file of `files` into the engine as AddFont loads a file,
 * in their order, after the shipped fonts. They do not become substitution
 * defaults. `failed` is told the path of each file that cannot be read or
 * holds no font this engine reads, which is left out.
 */
export function loadLocalFonts(
  engine: Miniwindows,
  files: MiniwinLocalFonts,
  failed: (path: string) => void,
): void {
  for (const path of files.list()) {
    const bytes = files.read(path);
    if (!bytes || !engine.loadLocalFont(path, bytes)) failed(path);
  }
}

/** What a worker's global scope may offer for drawing glyphs. */
export interface GlyphScope {
  readonly fonts?: CanvasScope["fonts"];
  readonly FontFace?: CanvasScope["FontFace"];
  readonly OffscreenCanvas?: CanvasScope["OffscreenCanvas"];
}

/**
 * The glyph source for this scope: the browser's (OffscreenCanvas, with
 * font files given to it as FontFaces) in a worker that has all three of
 * OffscreenCanvas, FontFace and a font set; otherwise the outline source.
 * `files` are font files to register now (more are given as they are
 * added: see CanvasGlyphSource.prepare).
 */
export function glyphSourceFor(scope: GlyphScope, files: readonly Uint8Array[]): GlyphSource {
  const { fonts, FontFace, OffscreenCanvas } = scope;
  if (fonts === undefined || FontFace === undefined || OffscreenCanvas === undefined) {
    return new OutlineGlyphSource();
  }
  const source = new CanvasGlyphSource({ fonts, FontFace, OffscreenCanvas });
  for (const bytes of files) if (isSfnt(bytes)) source.prepare(bytes);
  return source;
}

/** The file names that are font files, by extension. */
const FONT_FILE = /\.(ttf|otf|ttc|fon|fnt)$/i;

/** The file names in the install folder that are loaded as fonts, by extension. */
const LOCAL_FONT_FILE = /\.(fon|fnt|ttf|ttc|otf|otc|fot)$/i;

/** Compares two file names in name order, case ignored. */
function byName(a: string, b: string): number {
  const x = a.toLowerCase(),
    y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

/** A file name joined to a folder with one backslash between. */
function inFolder(folder: string, name: string): string {
  return folder === "" || /[\\/]$/.test(folder) ? folder + name : `${folder}\\${name}`;
}

/**
 * The full paths of the install folder's font files, in name order. They are
 * the names of `names` (the folder's file names, not its subfolders) whose
 * extension is .fon, .fnt, .ttf, .ttc, .otf, .otc or .fot, case ignored.
 */
export function localFontPaths(folder: string, names: readonly string[]): string[] {
  return names
    .filter((n) => LOCAL_FONT_FILE.test(n))
    .sort(byName)
    .map((n) => inFolder(folder, n));
}

/**
 * A font store over one folder of the world's store: every font file in it,
 * in name order (case ignored), so that the same files give the same
 * defaults everywhere. Each file serves as the default of its own kind
 * (fixed or proportional pitch, as its tables say). `names` lists the
 * folder's file names; `read` reads a file by path (the folder joined with a
 * name), null when it cannot.
 */
export function fontFolderStore(
  folder: string,
  names: () => readonly string[],
  read: (path: string) => Uint8Array | null,
): MiniwinFontStore {
  const cache = new Map<string, Uint8Array | null>();
  const readOnce = (p: string): Uint8Array | null => {
    if (!cache.has(p)) cache.set(p, read(p));
    return cache.get(p)!;
  };
  return {
    list: () => {
      const files = names().filter((n) => FONT_FILE.test(n));
      files.sort(byName);
      return files.map((n) => {
        const path = inFolder(folder, n);
        const bytes = readOnce(path);
        return { path, role: bytes && isFixedPitchFile(bytes) ? "fixed" : "proportional" } as const;
      });
    },
    read: readOnce,
  };
}

/** Whether a font file's first face is fixed pitch (false when unreadable). */
function isFixedPitchFile(bytes: Uint8Array): boolean {
  const lib = new FontLibrary();
  try {
    const [family] = lib.add(bytes);
    if (family === undefined) return false;
    const f = lib.create({
      name: family,
      size: 10,
      bold: false,
      italic: false,
      underline: false,
      strikeout: false,
      charset: 1,
      pitchAndFamily: 0,
    });
    return (f.metrics.pitchAndFamily & 1) === 0;
  } catch {
    return false;
  }
}
