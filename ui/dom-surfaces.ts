// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Surfaces in the DOM: one canvas each, one surface pixel per CSS pixel
// (the browser scales the canvas on a high-density screen), transparent where
// alpha is zero. Surfaces flagged underneath go in the layer below the text;
// the rest in the layer above it; the z-index orders them within a layer.

import type { Placement } from "../protocol/surface.ts";
import type { SurfaceSink } from "./surfaces.ts";

interface Item {
  /** Holds the picture at its own size. */
  readonly source: HTMLCanvasElement;
  /** What is shown: the source itself, or a canvas the picture is tiled into. */
  shown: HTMLCanvasElement;
  placement: Placement | null;
  visible: boolean;
  underneath: boolean;
  z: number;
}

export class DomSurfaces implements SurfaceSink {
  readonly #under: HTMLElement;
  readonly #over: HTMLElement;
  readonly #items = new Map<number, Item>();
  readonly #log: (text: string) => void;

  constructor(under: HTMLElement, over: HTMLElement, log: (text: string) => void) {
    this.#under = under;
    this.#over = over;
    this.#log = log;
  }

  create(surface: number, width: number, height: number): void {
    const source = document.createElement("canvas");
    source.width = Math.max(0, width);
    source.height = Math.max(0, height);
    source.className = "surface";
    source.dataset["surface"] = String(surface);
    this.#items.set(surface, {
      source,
      shown: source,
      placement: null,
      visible: false,
      underneath: false,
      z: 0,
    });
    this.#over.append(source);
  }

  pixels(surface: number, width: number, height: number, rgba: Uint8Array): void {
    const item = this.#items.get(surface);
    if (item === undefined) return;
    if (rgba.length !== width * height * 4 || width <= 0 || height <= 0) {
      this.#log(`surface ${surface}: ${rgba.length} bytes of pixels for ${width} by ${height}`);
      return;
    }
    if (item.source.width !== width) item.source.width = width;
    if (item.source.height !== height) item.source.height = height;
    const ctx = item.source.getContext("2d");
    if (ctx === null) return;
    const clamped = new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, rgba.length);
    ctx.putImageData(new ImageData(clamped, width, height), 0, 0);
    if (item.shown !== item.source) this.#tile(item);
  }

  place(surface: number, placement: Placement, width: number, height: number): void {
    const item = this.#items.get(surface);
    if (item === undefined) return;
    item.placement = placement;
    const wantTile = placement.fit === "tile";
    if (wantTile && item.shown === item.source) {
      const tiled = document.createElement("canvas");
      tiled.className = "surface";
      tiled.dataset["surface"] = String(surface);
      item.source.replaceWith(tiled);
      item.shown = tiled;
    } else if (!wantTile && item.shown !== item.source) {
      item.shown.replaceWith(item.source);
      item.shown = item.source;
    }
    const st = item.shown.style;
    st.left = `${placement.left}px`;
    st.top = `${placement.top}px`;
    // "stretch" is supported here but the engine never sends it (MUSHclient does not
    // stretch a miniwindow's picture).
    const w = placement.fit === "none" ? width : placement.width;
    const h = placement.fit === "none" ? height : placement.height;
    st.width = `${w}px`;
    st.height = `${h}px`;
    if (wantTile) this.#tile(item);
    this.#apply(item);
  }

  visible(surface: number, visible: boolean): void {
    const item = this.#items.get(surface);
    if (item === undefined) return;
    item.visible = visible;
    this.#apply(item);
  }

  stack(surface: number, underneath: boolean, z: number): void {
    const item = this.#items.get(surface);
    if (item === undefined) return;
    item.z = z;
    if (item.underneath !== underneath) {
      item.underneath = underneath;
      (underneath ? this.#under : this.#over).append(item.shown);
    }
    this.#apply(item);
  }

  remove(surface: number): void {
    this.#items.get(surface)?.shown.remove();
    this.#items.delete(surface);
  }

  #apply(item: Item): void {
    item.shown.style.zIndex = String(item.z);
    item.shown.hidden = !item.visible;
  }

  #tile(item: Item): void {
    const p = item.placement;
    if (p === null) return;
    const c = item.shown;
    c.width = Math.max(0, Math.round(p.width));
    c.height = Math.max(0, Math.round(p.height));
    const ctx = c.getContext("2d");
    if (ctx === null || item.source.width === 0 || item.source.height === 0) return;
    const pattern = ctx.createPattern(item.source, "repeat");
    if (pattern === null) return;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.fillStyle = pattern;
    ctx.fillRect(0, 0, c.width, c.height);
  }
}
