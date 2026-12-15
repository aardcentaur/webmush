// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Where an output image goes for each of MUSHclient's modes
// (`CMUSHView::Blit_Bitmap`, mushview.cpp), without the DOM.

/** Where to draw an image, in output-area pixels; several rectangles when tiled. */
export interface ImageRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * The rectangles an image of `width` by `height` is drawn into for `mode`,
 * in an output view of `view` and a world window of `frame` (modes 2 and 3
 * measure the whole world window, output and command line, though only the
 * output view is drawn in):
 *
 * - 0 and 2: stretched over the view (or the window);
 * - 1 and 3: stretched to its height, keeping the image's shape, at the left;
 * - 4 top left, 5 top centre, 6 top right, 7 right centre, 8 bottom right,
 *   9 bottom centre, 10 bottom left, 11 left centre, 12 centre: unscaled;
 * - 13: tiled from the top left.
 */
export function imageRects(
  mode: number,
  width: number,
  height: number,
  view: { readonly width: number; readonly height: number },
  frame: { readonly width: number; readonly height: number },
): ImageRect[] {
  if (width <= 0 || height <= 0) return [];
  const r = mode === 2 || mode === 3 ? frame : view;
  const at = (x: number, y: number): ImageRect[] => [
    {
      x: Math.trunc(x),
      y: Math.trunc(y),
      width,
      height,
    },
  ];
  switch (mode) {
    case 0:
    case 2:
      return [{ x: 0, y: 0, width: r.width, height: r.height }];
    case 1:
    case 3:
      return [{ x: 0, y: 0, width: Math.trunc(r.height * (width / height)), height: r.height }];
    case 4:
      return at(0, 0);
    case 5:
      return at((r.width - width) / 2, 0);
    case 6:
      return at(r.width - width, 0);
    case 7:
      return at(r.width - width, (r.height - height) / 2);
    case 8:
      return at(r.width - width, r.height - height);
    case 9:
      return at((r.width - width) / 2, r.height - height);
    case 10:
      return at(0, r.height - height);
    case 11:
      return at(0, (r.height - height) / 2);
    case 12:
      return at((r.width - width) / 2, (r.height - height) / 2);
    case 13: {
      const out: ImageRect[] = [];
      const across = Math.trunc(r.width / width) + 1;
      const down = Math.trunc(r.height / height) + 1;
      for (let x = 0; x < across; x++) {
        for (let y = 0; y < down; y++) out.push({ x: x * width, y: y * height, width, height });
      }
      return out;
    }
    default:
      return [];
  }
}
