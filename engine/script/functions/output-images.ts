// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// SetBackgroundImage and SetForegroundImage (methods_output.cpp): an image
// drawn behind the output text or over it, placed by a mode from 0 to 13.
// MUSHclient loads the file into a bitmap its output view draws at every
// paint. The engine checks and reads the file as MUSHclient does, answers
// with MUSHclient's codes, and keeps the request (the file's bytes and the
// mode) for the page, which reads it with `outputImages` and is told of each
// change through `watchOutputImages`. Drawing the image is the page's.
// GetInfo 78 and 79 (the file names) and 269 and 270 (the modes) read what
// is kept here.

import type { ByteString } from "../../api/model.ts";
import type { WorldArg, WorldContext, WorldReturn } from "../../api/world.ts";
import type { ScriptSession } from "../session.ts";
import { trimWs } from "../xml/loader.ts";
import { ctx, done, E, num, type Registry, str, toShort } from "./common.ts";

/** eUnableToLoadImage: a PNG file that could not be read as one. */
const UNABLE_TO_LOAD_IMAGE = 30067;

/** One image the page should draw, as the script asked for it. */
export interface OutputImage {
  /** The file name as the script gave it (GetInfo 78 and 79 answer it). */
  readonly path: ByteString;
  /** The file's bytes, a PNG or a Windows bitmap. */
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

/** Ends with `suffix`, ignoring ASCII case (CString::CompareNoCase on the last four). */
function endsWithNoCase(s: ByteString, suffix: string): boolean {
  return s.slice(-suffix.length).toLowerCase() === suffix;
}

/**
 * CMUSHclientDoc::SetBackgroundImage and SetForegroundImage, which are the
 * same apart from the layer: a mode outside 0 to 13 is refused before
 * anything changes; otherwise the old image goes first, so a call that then
 * fails leaves none. An empty name (after trimming) only removes it. The
 * name must be at least five characters ("x.bmp") and end in .png or .bmp.
 * A PNG is read as LoadPng reads it (any failure to open the file is "file
 * not found"; a file that is not a PNG, or does not decode, cannot be
 * loaded); a bitmap as LoadImage reads one (a missing file is "file not
 * found", anything else "could not open file"). On success the name and
 * mode are kept. The file is opened by the name as given, untrimmed.
 */
function setImage(which: keyof OutputImages) {
  return (c: WorldContext, a: readonly WorldArg[]): WorldReturn => {
    const { s } = ctx(c);
    const fileName = str(a[0]);
    const mode = toShort(num(a[1]));
    if (mode < 0 || mode > 13) return E.BadParameter;
    const before = outputImages(s)[which];
    setLayer(s, which, { image: null, mode: before.mode });
    const trimmed = trimWs(fileName);
    if (trimmed === "") return E.OK;
    if (trimmed.length < 5) return E.BadParameter;
    let format: "png" | "bmp";
    let data: Uint8Array;
    if (endsWithNoCase(trimmed, ".png")) {
      format = "png";
      const r = s.storage === null ? null : s.storage.readFile(fileName);
      if (!(r instanceof Uint8Array)) return E.FileNotFound;
      if (!c.host.decodePng(r).ok) return UNABLE_TO_LOAD_IMAGE;
      data = r;
    } else {
      if (!endsWithNoCase(trimmed, ".bmp")) return E.BadParameter;
      format = "bmp";
      const r = s.storage === null ? null : s.storage.readFile(fileName);
      if (!(r instanceof Uint8Array)) {
        return r !== null && r.errno === 2 ? E.FileNotFound : E.CouldNotOpenFile;
      }
      // LoadImage needs a bitmap file header and an information header
      if (r.length < 26 || r[0] !== 0x42 || r[1] !== 0x4d) return E.CouldNotOpenFile;
      data = r;
    }
    setLayer(s, which, { image: { path: fileName, data, format }, mode });
    return E.OK;
  };
}

export const OUTPUT_IMAGE_FUNCTIONS: Registry = {
  "world.SetBackgroundImage": done(setImage("background")),
  "world.SetForegroundImage": done(setImage("foreground")),
};
