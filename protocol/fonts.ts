// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A font file for the output, for a world whose output font the browser
// does not have but the world does: a font file among the fonts the world
// can use (the store's `C:\Windows\Fonts\`, as Windows' installed fonts,
// and files a script added with `AddFont`), or for the fallback font when no
// file has that family. The page asks for one family and style at a time; the
// engine answers each question once.

import type { Bytes, MessageBase } from "./envelope.ts";
import { envelopeFields } from "./envelope.ts";
import * as s from "./schema.ts";

/**
 * Windows' font folder in the store. It holds the fonts WebMUSH ships and the
 * fonts the player imports, and a world loads its font files when it opens.
 */
export const FONT_FOLDER = "C:\\Windows\\Fonts";

/** The largest font file the engine sends the page, in bytes. */
export const FONT_FILE_LIMIT = 8 * 1024 * 1024;

/**
 * Page to engine: the browser does not have the output font the engine
 * named (`family`, the `outputFont` effect's name as given) in this style.
 * The engine answers with `fontFile`, at most once per family and style
 * while the world is open; it answers only for the world's output font.
 */
export interface FontWantedMessage extends MessageBase<"fontWanted"> {
  readonly family: Bytes;
  readonly bold: boolean;
  readonly italic: boolean;
}

/**
 * What the engine found for a `fontWanted`:
 *
 * - `file`: a TrueType or OpenType file providing the family (its own family
 *   name, from its name table, matched with case ignored, as Windows matches
 *   a face name), closest to the style asked for, or, when no file provides
 *   the family, a file of the family a miniwindow gets for that name; `data`
 *   is the whole file, handed over. Never more than `FONT_FILE_LIMIT` bytes.
 * - `bitmap`: only a Windows bitmap font (.fon or .fnt) provides the family;
 *   a browser cannot draw text in one.
 * - `collection`: only a TrueType collection (.ttc) provides it; not sent.
 * - `tooLarge`: the file is larger than the limit (`size` its bytes).
 * - `none`: the files that provide the family have no face of this style, or
 *   no file provides the family and there is no fallback file to send (for
 *   bold or italic, the browser then makes the plain face bold or slanted).
 */
export type FontFileAnswer =
  | {
      readonly kind: "file";
      readonly path: Bytes;
      readonly data: Bytes;
      readonly format: "truetype" | "opentype";
    }
  | { readonly kind: "bitmap"; readonly path: Bytes }
  | { readonly kind: "collection"; readonly path: Bytes }
  | { readonly kind: "tooLarge"; readonly path: Bytes; readonly size: number }
  | { readonly kind: "none" };

/** Engine to page: the answer to one `fontWanted`, naming what was asked. */
export interface FontFileMessage extends MessageBase<"fontFile"> {
  readonly family: Bytes;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly answer: FontFileAnswer;
}

export const fontWantedSchema = s.object({
  ...envelopeFields("fontWanted"),
  family: s.bytes,
  bold: s.boolean,
  italic: s.boolean,
});

export const fontFileSchema = s.object({
  ...envelopeFields("fontFile"),
  family: s.bytes,
  bold: s.boolean,
  italic: s.boolean,
  answer: s.union(
    s.object({
      kind: s.literal("file"),
      path: s.bytes,
      data: s.bytes,
      format: s.oneOf("truetype", "opentype"),
    }),
    s.object({ kind: s.literal("bitmap"), path: s.bytes }),
    s.object({ kind: s.literal("collection"), path: s.bytes }),
    s.object({ kind: s.literal("tooLarge"), path: s.bytes, size: s.integer }),
    s.object({ kind: s.literal("none") }),
  ),
});

export const fontsAgree: [
  s.Equal<s.Infer<typeof fontWantedSchema>, FontWantedMessage>,
  s.Equal<s.Infer<typeof fontFileSchema>, FontFileMessage>,
] = [true, true];
