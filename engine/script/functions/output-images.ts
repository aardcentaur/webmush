// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// SetBackgroundImage and SetForegroundImage (methods_output.cpp): an image
// drawn behind the output text or over it, placed by a mode from 0 to 13.
// MUSHclient loads the file into a bitmap its output view draws at every
// paint. The engine reads and decodes the file as Fiendish's MUSHclient
// does and answers with its codes. It keeps the image, as a PNG, and the
// mode for the page, which reads them with `outputImages` and is told of
// each change through `watchOutputImages`. Drawing the image is the page's.
// GetInfo 78 and 79 (the file names) and 269 and 270 (the modes) read what
// is kept here.

import type { ByteString } from "../../api/model.ts";
import type { WorldArg, WorldContext, WorldReturn } from "../../api/world.ts";
import { bitmapFromImage, encodePng, isPng, readImageFile } from "../../miniwin/images.ts";
import type { ScriptSession } from "../session.ts";
import { trimWs } from "../xml/loader.ts";
import { ctx, done, E, num, type Registry, str, toShort } from "./common.ts";

/** One image the page should draw, as the script asked for it. */
export interface OutputImage {
  /** The file name as the script gave it (GetInfo 78 and 79 answer it). */
  readonly path: ByteString;
  /** The image as a PNG file. */
  readonly data: Uint8Array;
  readonly format: "png" | "bmp";
}

/** One layer: the image, if any, and its mode (kept after the image is removed, as MUSHclient keeps it). */
export interface OutputImageLayer {
  readonly image: OutputImage | null;
  /** 0 to 13: where the image goes (MUSHclient's comment on SetBackgroundImage lists them). */
  readonly mode: number;
}

export interface OutputImages {
  readonly background: OutputImageLayer;
  readonly foreground: OutputImageLayer;
}

interface Kept {
  images: OutputImages;
  readonly listeners: Set<(images: OutputImages) => void>;
}

const NONE: OutputImages = {
  background: { image: null, mode: 0 },
  foreground: { image: null, mode: 0 },
};

const KEPT = new WeakMap<ScriptSession, Kept>();

function kept(s: ScriptSession): Kept {
  let k = KEPT.get(s);
  if (k === undefined) {
    k = { images: NONE, listeners: new Set() };
    KEPT.set(s, k);
  }
  return k;
}

/** The images a world's scripts asked to be drawn behind and over the output. */
export function outputImages(s: ScriptSession): OutputImages {
  return kept(s).images;
}

/** Calls `listener` after every change; returns a function that stops it. */
export function watchOutputImages(
  s: ScriptSession,
  listener: (images: OutputImages) => void,
): () => void {
  const k = kept(s);
  k.listeners.add(listener);
  return () => k.listeners.delete(listener);
}

function setLayer(s: ScriptSession, which: keyof OutputImages, layer: OutputImageLayer): void {
  const k = kept(s);
  k.images = { ...k.images, [which]: layer };
  for (const l of [...k.listeners]) l(k.images);
}

/**
 * CMUSHclientDoc::SetBackgroundImage and SetForegroundImage, as Fiendish's
 * MUSHclient has them. The two are the same apart from the layer. A mode
 * outside 0 to 13 is refused before anything changes. An empty name (after
 * trimming) removes the image and its name and keeps the mode. Any other
 * name is read as it was given, untrimmed, with the search for a ".bmp" in
 * the install folder (`readImageFile`). A missing file is "file not found"
 * and any other failure to read it "could not open file". The file is
 * decoded by its first bytes as a BMP, PNG or TGA, and a file that does not
 * decode answers the decoder's code. A call that fails keeps the old image,
 * name and mode. On success the layer gets the name as given, the mode and
 * the image. A PNG is kept as the file's own bytes. A BMP or TGA is kept as
 * its decoded pixels written as a PNG.
 */
function setImage(which: keyof OutputImages) {
  return (c: WorldContext, a: readonly WorldArg[]): WorldReturn => {
    const { s } = ctx(c);
    const fileName = str(a[0]);
    const mode = toShort(num(a[1]));
    if (mode < 0 || mode > 13) return E.BadParameter;
    if (trimWs(fileName) === "") {
      setLayer(s, which, { image: null, mode: outputImages(s)[which].mode });
      return E.OK;
    }
    const storage = s.storage;
    const r =
      storage === null
        ? null
        : readImageFile(fileName, storage.installFolder, (p) => storage.readFile(p));
    if (!(r instanceof Uint8Array)) {
      return r !== null && r.errno === 2 ? E.FileNotFound : E.CouldNotOpenFile;
    }
    const decoded = c.host.decodeImage(r, false);
    if (!decoded.ok) return decoded.code;
    const data = isPng(r)
      ? r
      : encodePng(decoded.width, decoded.height, bitmapFromImage(decoded).rgb);
    setLayer(s, which, { image: { path: fileName, data, format: "png" }, mode });
    return E.OK;
  };
}

export const OUTPUT_IMAGE_FUNCTIONS: Registry = {
  "world.SetBackgroundImage": done(setImage("background")),
  "world.SetForegroundImage": done(setImage("foreground")),
};
