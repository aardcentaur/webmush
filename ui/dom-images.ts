// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The output's background and foreground images (`SetBackgroundImage`,
// `SetForegroundImage`): the file decoded by the browser (PNG and Windows
// bitmaps alike), drawn on a canvas behind the text or over it, again
// whenever the output area changes size. MUSHclient copies the image
// without blending (`SRCCOPY`), so it is drawn opaque here too: a
// transparent pixel shows black.

import type { OutputImageFile } from "../protocol/session.ts";
import { imageRects } from "./images.ts";

interface Layer {
  readonly canvas: HTMLCanvasElement;
  mode: number;
  bitmap: ImageBitmap | null;
  /** Bumped by each new image, so a decode that finishes late is dropped. */
  generation: number;
}

export class DomImages {
  readonly #layers: { background: Layer; foreground: Layer };
  readonly #log: (text: string) => void;
  #view = { width: 0, height: 0 };
  #frame = { width: 0, height: 0 };

  /** `background` sits under the text, `foreground` over it. */
  constructor(
    background: HTMLCanvasElement,
    foreground: HTMLCanvasElement,
    log: (text: string) => void,
  ) {
    const layer = (canvas: HTMLCanvasElement): Layer => {
      canvas.hidden = true;
      return { canvas, mode: 0, bitmap: null, generation: 0 };
    };
    this.#layers = { background: layer(background), foreground: layer(foreground) };
    this.#log = log;
  }

  /** Sets or removes one layer's image. */
  set(which: "background" | "foreground", mode: number, image: OutputImageFile | null): void {
    const layer = this.#layers[which];
    const generation = ++layer.generation;
    layer.mode = mode;
    if (image === null) {
      layer.bitmap?.close();
      layer.bitmap = null;
      this.#draw(layer);
      return;
    }
    const type = image.format === "png" ? "image/png" : "image/bmp";
    createImageBitmap(new Blob([image.data.slice()], { type })).then(
      (bitmap) => {
        if (layer.generation !== generation) {
          bitmap.close();
          return;
        }
        layer.bitmap?.close();
        layer.bitmap = bitmap;
        this.#draw(layer);
      },
      (e: unknown) => {
        if (layer.generation !== generation) return;
        this.#log(`the ${which} image could not be decoded: ${String(e)}`);
        layer.bitmap?.close();
        layer.bitmap = null;
        this.#draw(layer);
      },
    );
  }

  /** The output area and the world window changed size (CSS pixels). */
  resize(
    view: { readonly width: number; readonly height: number },
    frame: { readonly width: number; readonly height: number },
  ): void {
    if (
      view.width === this.#view.width &&
      view.height === this.#view.height &&
      frame.width === this.#frame.width &&
      frame.height === this.#frame.height
    )
      return;
    this.#view = { ...view };
    this.#frame = { ...frame };
    this.#draw(this.#layers.background);
    this.#draw(this.#layers.foreground);
  }

  #draw(layer: Layer): void {
    const { canvas, bitmap } = layer;
    canvas.hidden = bitmap === null;
    if (bitmap === null) return;
    const ratio = devicePixelRatio;
    canvas.width = Math.max(1, Math.round(this.#view.width * ratio));
    canvas.height = Math.max(1, Math.round(this.#view.height * ratio));
    canvas.style.width = `${this.#view.width}px`;
    canvas.style.height = `${this.#view.height}px`;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, this.#view.width, this.#view.height);
    ctx.imageSmoothingQuality = "high";
    const rects = imageRects(layer.mode, bitmap.width, bitmap.height, this.#view, this.#frame);
    for (const r of rects) {
      // Opaque, as a copy without blending: black under the image first.
      ctx.fillStyle = "#000";
      ctx.fillRect(r.x, r.y, r.width, r.height);
      ctx.drawImage(bitmap, r.x, r.y, r.width, r.height);
    }
  }
}
