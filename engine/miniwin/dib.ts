// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Copies between a window's pixels or an image and the bottom-up DIB buffers
// MUSHclient's own pixel arithmetic runs on (pixelops.ts). MUSHclient makes
// these with CreateDIBSection and BitBlt (miniwindow.cpp BlendImage, Filter,
// MergeImageAlpha, DrawImageAlpha, GetImageAlpha).

import type { Bitmap } from "./images.ts";
import { bytesPerLine } from "./pixelops.ts";
import type { Surface } from "./raster.ts";

export interface Dib {
  readonly buf: Uint8Array;
  readonly perLine: number;
}

/** A DIB of the window's pixels [left, left + w) x [top, top + h); pixels
 * outside the window stay zero. */
export function dibFromSurface(
  s: Surface,
  left: number,
  top: number,
  w: number,
  h: number,
  bpp: 24 | 32 = 24,
): Dib {
  const perLine = bytesPerLine(w, bpp),
    buf = new Uint8Array(perLine * h),
    step = bpp / 8;
  for (let row = 0; row < h; row++) {
    const y = top + (h - 1 - row);
    for (let x = 0; x < w; x++) {
      const c = s.get(left + x, y);
      if (c < 0) continue;
      const p = row * perLine + x * step;
      buf[p] = (c >>> 16) & 0xff;
      buf[p + 1] = (c >>> 8) & 0xff;
      buf[p + 2] = c & 0xff;
    }
  }
  return { buf, perLine };
}

/** A DIB of an image's pixels from (srcLeft, srcTop). A one-bit image is
 * copied through a fresh device context: 0 bits black, 1 bits white. At 32
 * bits the fourth byte is the image's alpha (0 if it has none). */
export function dibFromBitmap(
  bm: Bitmap,
  srcLeft: number,
  srcTop: number,
  w: number,
  h: number,
  bpp: 24 | 32 = 24,
): Dib {
  const perLine = bytesPerLine(w, bpp),
    buf = new Uint8Array(perLine * h),
    step = bpp / 8;
  for (let row = 0; row < h; row++) {
    const y = srcTop + (h - 1 - row);
    if (y < 0 || y >= bm.height) continue;
    for (let x = 0; x < w; x++) {
      const sx = srcLeft + x;
      if (sx < 0 || sx >= bm.width) continue;
      const p = row * perLine + x * step;
      if (bm.bits) {
        const v = bm.bits[y * bm.width + sx] ? 255 : 0;
        buf[p] = buf[p + 1] = buf[p + 2] = v;
        continue;
      }
      const c = bm.rgb[y * bm.width + sx]!;
      buf[p] = (c >>> 16) & 0xff;
      buf[p + 1] = (c >>> 8) & 0xff;
      buf[p + 2] = c & 0xff;
      if (bpp === 32) buf[p + 3] = bm.alpha ? bm.alpha[y * bm.width + sx]! : 0;
    }
  }
  return { buf, perLine };
}

/** Writes a DIB back to the window at (left, top), clipped. */
export function dibToSurface(
  s: Surface,
  left: number,
  top: number,
  w: number,
  h: number,
  dib: Dib,
  bpp: 24 | 32 = 24,
): void {
  const step = bpp / 8,
    { buf, perLine } = dib;
  for (let row = 0; row < h; row++) {
    const y = top + (h - 1 - row);
    for (let x = 0; x < w; x++) {
      const p = row * perLine + x * step;
      s.set(left + x, y, buf[p + 2]! | (buf[p + 1]! << 8) | (buf[p]! << 16));
    }
  }
}
