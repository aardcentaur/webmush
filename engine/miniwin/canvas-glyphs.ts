// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The browser's glyph source: draws one character with OffscreenCanvas in
// the worker and returns its coverage. Shapes are the browser's (greyscale
// smoothing, not Windows' ClearType, a known difference); positions and
// widths never come from here.
//
// A font file the browser does not have installed is given to it from its
// bytes: a FontFace made from the file's buffer, added to the worker's font
// set (`self.fonts`), under a name of WebMUSH's own so that it never clashes
// with an installed font. Each file is registered once, under one name per
// file and face; the canvas asks for that name. Bold and italic are asked of
// the canvas only when the engine synthesises them (the file lacks the
// style), so a bold file is not emboldened twice.
//
// A FontFace made from bytes may become usable only after the current task
// (the CSS Font Loading specification decodes it "in parallel"). Until the
// browser has it, characters are drawn from the file's own outlines by the
// outline source (the same TypeScript code the Node tests use), so text
// drawn by a plugin straight after AddFont is still in its font. Only a file
// without TrueType outlines (PostScript-flavoured OpenType) falls back to
// the browser's generic family meanwhile, as does a file the browser
// refuses.
//
// The built-in fallback font, used when the engine has no font file at all, is
// drawn in the browser's generic monospace. Its size is scaled so that a
// digit's advance in that font fills the fallback font's half-em cell.
//
// NOT REACHED BY ANY NODE TEST except through stand-ins for OffscreenCanvas
// and FontFace: what each browser engine does with these calls is
// unverified until a browser test page runs it.

import type { GlyphFont, GlyphImage, GlyphSource } from "../api/miniwin.ts";
import { fallbackAdvance } from "./fonts.ts";
import { OutlineGlyphSource } from "./glyphs.ts";

/** The parts of the worker's global scope this source uses. */
export interface CanvasScope {
  readonly fonts: { add(face: FontFace): unknown };
  readonly FontFace: new (family: string, source: ArrayBuffer) => FontFace;
  readonly OffscreenCanvas: new (width: number, height: number) => OffscreenCanvas;
}

interface Registered {
  readonly name: string;
  /** "loaded" once the browser can draw it; "failed" if it refused it. */
  state: "loading" | "loaded" | "failed";
}

export class CanvasGlyphSource implements GlyphSource {
  readonly #scope: CanvasScope;
  readonly #outlines = new OutlineGlyphSource();
  readonly #files = new WeakMap<Uint8Array, Registered>();
  #count = 0;
  #canvas: OffscreenCanvas | null = null;
  #ctx: OffscreenCanvasRenderingContext2D | null = null;
  /** The fallback font's size in pixels, by pixels per em. */
  readonly #fallbackSizes = new Map<number, number>();

  constructor(scope: CanvasScope) {
    this.#scope = scope;
  }

  /** Registers a font file with the browser ahead of drawing (the engine
   * calls it when a font is added). Safe to call again for the same file. */
  prepare(file: Uint8Array): void {
    this.#register(file);
  }

  /** How a file stands with the browser: for tests and the browser check. */
  stateOf(file: Uint8Array): Registered["state"] | null {
    return this.#files.get(file)?.state ?? null;
  }

  #register(file: Uint8Array): Registered {
    let r = this.#files.get(file);
    if (r) return r;
    r = { name: `webmush-font-${++this.#count}`, state: "loading" };
    this.#files.set(file, r);
    const entry = r;
    try {
      // the FontFace may keep the buffer: give it a copy of exactly the file
      const face = new this.#scope.FontFace(r.name, file.slice().buffer);
      this.#scope.fonts.add(face);
      if (face.status === "loaded") entry.state = "loaded";
      else if (face.status === "error") entry.state = "failed";
      else {
        face.load().then(
          () => void (entry.state = "loaded"),
          () => void (entry.state = "failed"),
        );
      }
    } catch {
      entry.state = "failed";
    }
    return r;
  }

  draw(font: GlyphFont, unit: number): GlyphImage | null {
    const reg = font.file ? this.#register(font.file) : null;
    if (reg && reg.state !== "loaded") {
      // the browser does not have it (yet, or refused it): the file's own
      // outlines
      const img = this.#outlines.draw(font, unit);
      if (img) return img;
    }
    // A collection's later faces cannot be named to the browser (a FontFace
    // takes the first face of a collection): those are drawn from outlines.
    if (reg && font.faceIndex !== 0) return this.#outlines.draw(font, unit);
    const pad = Math.ceil(font.ppem / 2);
    const width = font.ppem * 2 + pad * 2,
      height = font.ascent + font.descent + pad * 2;
    if (!this.#canvas || this.#canvas.width < width || this.#canvas.height < height) {
      this.#canvas = new this.#scope.OffscreenCanvas(
        Math.max(width, this.#canvas?.width ?? 0),
        Math.max(height, this.#canvas?.height ?? 0),
      );
      this.#ctx = this.#canvas.getContext("2d", { willReadFrequently: true });
    }
    const ctx = this.#ctx;
    if (!ctx) return null;
    ctx.clearRect(0, 0, width, height);
    const fallback = font.file === null;
    const family = fallback
      ? "monospace"
      : reg && reg.state === "loaded"
        ? `"${reg.name}"`
        : "sans-serif";
    const size = fallback ? this.#fallbackSize(ctx, font.ppem) : font.ppem;
    // the file's own style is drawn as it is; only a synthesised style is
    // asked of the browser
    const bold = reg && reg.state === "loaded" ? font.syntheticBold : font.bold;
    const italic = reg && reg.state === "loaded" ? font.syntheticItalic : font.italic;
    ctx.font = `${italic ? "italic " : ""}${bold ? "bold " : ""}${size}px ${family}`;
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#000";
    ctx.fillText(String.fromCharCode(unit), pad, pad + font.ascent);
    const data = ctx.getImageData(0, 0, width, height).data;
    const alpha = new Uint8Array(width * height);
    let any = false;
    for (let i = 0; i < width * height; i++) {
      const a = data[i * 4 + 3]!;
      alpha[i] = a;
      if (a) any = true;
    }
    return any ? { left: -pad, top: -pad, width, height, alpha } : null;
  }

  /**
   * The font size the fallback font is drawn at in the browser's monospace, so
   * that a digit advances the fallback font's cell width. A digit is measured at
   * `ppem` pixels and the size scaled by the cell width over that advance.
   * When the measurement gives nothing usable the size is `ppem`.
   */
  #fallbackSize(ctx: OffscreenCanvasRenderingContext2D, ppem: number): number {
    const known = this.#fallbackSizes.get(ppem);
    if (known !== undefined) return known;
    let advance = Number.NaN;
    try {
      ctx.font = `${ppem}px monospace`;
      if (typeof ctx.measureText === "function") advance = ctx.measureText("0").width;
    } catch {
      advance = Number.NaN;
    }
    const size =
      Number.isFinite(advance) && advance > 0 ? (ppem * fallbackAdvance(ppem)) / advance : ppem;
    this.#fallbackSizes.set(ppem, size);
    return size;
  }
}
