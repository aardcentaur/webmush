// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The open world's output font as the page draws it, and the font files the
// page may be given for it.
//
// The font: the world's options (`output_font_name`, `output_font_height`,
// `output_font_weight`), or the one `SetOutputFont` asked for until a script
// next sets one of the options that remakes the output font
// (functions/output-font.ts says why: MUSHclient does not store
// `SetOutputFont`'s font in the options).
//
// The files: on Windows, MUSHclient draws the output in any font Windows
// has, which is its installed fonts and those it added with
// `AddFontResourceEx` (FR_PRIVATE, so for MUSHclient alone). Here the
// installed fonts are the store's `C:\Windows\Fonts\`, and the added ones
// are the font files directly in the install folder, which the world loads
// when it opens, and the files `AddFont` succeeded with. When the page finds
// the browser lacks the output font it asks for it (`fontWanted`); the
// engine looks through those files for one whose own family name (the name
// table's family, or a bitmap font's face name) is the font's name with case
// ignored, as Windows matches a face name, and sends the closest to the style
// asked for. When no file has that family, it sends the file of the family a
// miniwindow gets for the name, so both draw with the same file.

import type { ByteString, Storage } from "./api/storage.ts";
import type { WorldRegistry } from "./api/world.ts";
import type { FontFileAnswer } from "../protocol/fonts.ts";
import { FONT_FILE_LIMIT } from "../protocol/fonts.ts";
import type { Effect } from "../protocol/session.ts";
import { E as MiniwinError } from "./miniwin/engine.ts";
import { looksLikeBitmapFont, readBitmapFont } from "./miniwin/fon.ts";
import { FontFile, isSfnt } from "./miniwin/fontfile.ts";
import { ansiUnits } from "./miniwin/fonts.ts";
import { OUTPUT_FONT_OPTIONS, type ScriptOutputFont } from "./script/functions/output-font.ts";
import { argText, bytes } from "./script/bytes.ts";
import { installFontPaths } from "./worker-page.ts";

/** The store's folder of installed fonts. */
export const INSTALLED_FONTS = "C:\\Windows\\Fonts\\";

/** The parts of the world's options the output font is made from. */
export interface FontOptions {
  getAlpha(name: string): ByteString | null;
  getNumber(name: string): number | null;
}

/** One face of a font file, as far as choosing a file needs. */
export interface FontFace {
  readonly family: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly kind: "truetype" | "opentype" | "collection" | "bitmap";
}

/** The faces of a font file; empty for a file that is not a font this engine reads. */
export function facesOf(data: Uint8Array): FontFace[] {
  try {
    if (isSfnt(data)) {
      const tag = String.fromCharCode(data[0]!, data[1]!, data[2]!, data[3]!);
      if (tag === "ttcf") {
        const n = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(8);
        const out: FontFace[] = [];
        for (let i = 0; i < n; i++) {
          const f = new FontFile(data, i);
          out.push({ family: f.family, bold: f.isBold, italic: f.isItalic, kind: "collection" });
        }
        return out;
      }
      const f = new FontFile(data, 0);
      return [
        {
          family: f.family,
          bold: f.isBold,
          italic: f.isItalic,
          kind: tag === "OTTO" ? "opentype" : "truetype",
        },
      ];
    }
    if (looksLikeBitmapFont(data)) {
      return readBitmapFont(data).map((b) => ({
        family: b.family,
        bold: b.weight >= 600,
        italic: b.italic,
        kind: "bitmap" as const,
      }));
    }
  } catch {
    // not a font this engine reads
  }
  return [];
}

/**
 * Each face's family in a font file and whether it is fixed pitch: a
 * TrueType or OpenType face that is fixed pitch by `FontFile.isFixedPitch` or whose PANOSE
 * proportion is monospaced (as the engine's own text metrics read it), a
 * bitmap face whose pitch bit is clear (bit 0 set means variable pitch, as
 * in Windows' TEXTMETRIC). Empty for a file that is not a font this engine
 * reads.
 */
export function pitchesOf(
  data: Uint8Array,
): { readonly family: string; readonly fixed: boolean }[] {
  try {
    if (isSfnt(data)) {
      const tag = String.fromCharCode(data[0]!, data[1]!, data[2]!, data[3]!);
      const n =
        tag === "ttcf"
          ? new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(8)
          : 1;
      const out: { family: string; fixed: boolean }[] = [];
      for (let i = 0; i < n; i++) {
        const f = new FontFile(data, i);
        out.push({ family: f.family, fixed: f.isFixedPitch || f.os2.panose[3] === 9 });
      }
      return out;
    }
    if (looksLikeBitmapFont(data)) {
      return readBitmapFont(data).map((b) => ({
        family: b.family,
        fixed: (b.pitchAndFamily & 1) === 0,
      }));
    }
  } catch {
    // not a font this engine reads
  }
  return [];
}

/**
 * The families of the font files `sources` names, each once (the first
 * spelling kept, names compared as Windows compares them), fixed pitch when
 * any face of it is, sorted by name without regard to case.
 */
export function fontFamilies(
  sources: readonly FontSource[],
): { readonly name: string; readonly fixedPitch: boolean }[] {
  const found = new Map<string, { name: string; fixedPitch: boolean }>();
  for (const source of sources) {
    const data = source.read();
    if (data === null) continue;
    for (const face of pitchesOf(data)) {
      const name = face.family.trim();
      if (name === "") continue;
      const key = name.toLowerCase();
      const had = found.get(key);
      if (had === undefined) found.set(key, { name, fixedPitch: face.fixed });
      else if (face.fixed) had.fixedPitch = true;
    }
  }
  return [...found.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}

/** A face name compared as Windows compares one: case ignored, spaces at the ends dropped. */
export function sameFamily(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** How well a face suits the style asked for: higher is better, null when it does not suit. */
function suits(face: FontFace, bold: boolean, italic: boolean): number | null {
  // A bold or italic face is sent only when it is that style: the browser
  // makes the plain face bold or slanted itself, as GDI does.
  if (bold && !face.bold) return null;
  if (italic && !face.italic) return null;
  return (face.bold === bold ? 2 : 0) + (face.italic === italic ? 1 : 0);
}

/** A font file the world can use, read on demand. */
export interface FontSource {
  readonly path: ByteString;
  read(): Uint8Array | null;
}

/**
 * The file for one family and style among `sources`, in their order: the
 * best-suited TrueType or OpenType face; else what kept one from being
 * sent (too large, a collection, a bitmap font); else `none`, when the
 * family has no face of that style. Null when no file has the family.
 */
export function findFontFile(
  sources: readonly FontSource[],
  family: string,
  bold: boolean,
  italic: boolean,
): FontFileAnswer | null {
  let best: { score: number; source: FontSource; data: Uint8Array; kind: FontFace["kind"] } | null =
    null;
  let other: FontFileAnswer | null = null;
  let found = false;
  for (const source of sources) {
    const data = source.read();
    if (data === null) continue;
    for (const face of facesOf(data)) {
      if (!sameFamily(face.family, family)) continue;
      found = true;
      const path = bytes(source.path);
      if (face.kind === "bitmap") {
        other ??= { kind: "bitmap", path };
        continue;
      }
      if (face.kind === "collection") {
        other ??= { kind: "collection", path };
        continue;
      }
      const score = suits(face, bold, italic);
      if (score === null) continue;
      if (best === null || score > best.score) best = { score, source, data, kind: face.kind };
    }
  }
  if (best !== null) {
    if (best.data.length > FONT_FILE_LIMIT) {
      return { kind: "tooLarge", path: bytes(best.source.path), size: best.data.length };
    }
    return {
      kind: "file",
      path: bytes(best.source.path),
      // A copy of exactly the file, for this message alone: it is handed over.
      data: best.data.slice(),
      format: best.kind === "opentype" ? "opentype" : "truetype",
    };
  }
  return other ?? (found ? { kind: "none" } : null);
}

/** A name of the world's options (Windows-1252 bytes) as text. */
export function optionText(b: ByteString): string {
  return String.fromCharCode(...ansiUnits(bytes(b)));
}

/** One open world's output font and the answers about its font files. */
export class WorldFonts {
  #script: ScriptOutputFont | null = null;
  /** Full paths of the files `AddFont` added, in order, as given. */
  readonly #added: ByteString[] = [];
  /** Family and style questions answered. */
  readonly #answered = new Set<string>();

  /** `SetOutputFont`. */
  setByScript(font: ScriptOutputFont): void {
    this.#script = font;
  }

  /** A world option was set (any value, changed or not), as MUSHclient's `SetOption` remakes the font. */
  optionSet(name: string): void {
    if (OUTPUT_FONT_OPTIONS.has(name)) this.#script = null;
  }

  /** The `outputFont` effect: the script's font when one is set, else the options'. */
  effect(o: FontOptions): Extract<Effect, { effect: "outputFont" }> {
    const s = this.#script;
    return {
      effect: "outputFont",
      name: bytes(s?.name ?? o.getAlpha("output_font_name") ?? ""),
      points: s?.points ?? o.getNumber("output_font_height") ?? 0,
      weight: s?.weight ?? o.getNumber("output_font_weight") ?? 0,
      pixelOffset: o.getNumber("pixel_offset") ?? 0,
      lineSpacing: o.getNumber("line_spacing") ?? 0,
    };
  }

  /** `AddFont` added the file at this full path. */
  added(path: ByteString): void {
    if (!this.#added.some((p) => p.toLowerCase() === path.toLowerCase())) this.#added.push(path);
  }

  /**
   * The files the world can use, each once: the installed ones (in name
   * order), then the install folder's font files (in name order), then those
   * added.
   */
  sources(storage: Storage): FontSource[] {
    const read = (path: ByteString) => (): Uint8Array | null => {
      const f = storage.readFile(path);
      return f instanceof Uint8Array ? f : null;
    };
    const found = storage.readdir(`${INSTALLED_FONTS}*`);
    const installed = Array.isArray(found)
      ? found
          .filter((e) => !e.folder)
          .map((e) => e.name)
          .sort((a, b) =>
            a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0,
          )
          .map((n) => `${INSTALLED_FONTS}${n}`)
      : [];
    const all = [...installed];
    for (const p of [...installFontPaths(storage), ...this.#added]) {
      if (!all.some((q) => q.toLowerCase() === p.toLowerCase())) all.push(p);
    }
    return all.map((path) => ({ path, read: read(path) }));
  }

  /**
   * The answer to the page's `fontWanted`, or null when none is due: the
   * family is not the output font the page was told, or this family and
   * style was answered before. When no file has the family, `fallback` names
   * the family to use in its place, and the answer is that family's file, or
   * `none` when it has none to send.
   */
  answer(
    storage: Storage,
    current: ByteString,
    family: ByteString,
    bold: boolean,
    italic: boolean,
    fallback: (family: string) => string,
  ): FontFileAnswer | null {
    const name = optionText(family);
    if (!sameFamily(name, optionText(current)) || name.trim() === "") return null;
    const key = `${name.trim().toLowerCase()}|${bold}|${italic}`;
    if (this.#answered.has(key)) return null;
    this.#answered.add(key);
    const sources = this.sources(storage);
    const own = findFontFile(sources, name, bold, italic);
    if (own !== null) return own;
    const other = findFontFile(sources, fallback(name), bold, italic);
    return other?.kind === "file" ? other : { kind: "none" };
  }
}

/**
 * The world's `AddFont` with each success reported to `added` (the full
 * path, as the store names it), and each path that no font was loaded from
 * reported to `failed` once, as the script gave it.
 */
export function watchAddFont(
  registry: WorldRegistry,
  storage: Storage,
  added: (path: ByteString) => void,
  failed: (path: ByteString) => void,
): WorldRegistry {
  const reported = new Set<string>();
  const entry = registry.functions["world.AddFont"];
  if (entry === undefined || entry.status !== "done") return registry;
  return {
    owner: registry.owner,
    functions: {
      ...registry.functions,
      "world.AddFont": {
        status: "done",
        implementation: (c, a) => {
          const result = entry.implementation(c, a);
          const path = argText(a[0]);
          if (result === 0 && path !== "") {
            // Resolved now: the path is relative to the folder current during the call.
            const full = storage.fullPath(path);
            if (typeof full === "string") added(full);
          } else if (result === MiniwinError.eFileNotFound && !reported.has(path.toLowerCase())) {
            reported.add(path.toLowerCase());
            failed(path);
          }
          return result;
        },
      },
    },
  };
}

/**
 * Has `seen` called with each option's name whenever one is set, after
 * whatever the store already calls (the core's own listener).
 */
export function watchFontOptions(options: object, seen: (name: string) => void): void {
  const o = options as { onChange?: ((name: string) => void) | null };
  if (!("onChange" in o)) return;
  const before = o.onChange ?? null;
  o.onChange = (name) => {
    before?.(name);
    seen(name);
  };
}
