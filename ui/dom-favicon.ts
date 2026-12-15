// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The tab's icon with the count of new lines drawn on it: the page's
// `<link rel="icon">` keeps its own icon for no count, and for a count it
// is given a canvas's picture of the icon with the badge over it (the rules
// and the shape are in favicon.ts), drawn at the device's pixel ratio. The
// icon is whatever the link names, SVG or a picture of pixels such as an
// .ico; one that cannot be decoded leaves the square blank under the badge.

import { badgeShape, drawsSharp, iconSide } from "./favicon.ts";

export class DomFavicon {
  readonly #link: HTMLLinkElement | null;
  /** The page's own icon, as its link named it. */
  readonly #plain: string;
  /** The type the page's link gives its icon ("" when it gives none). */
  readonly #type: string;
  #image: Promise<HTMLImageElement | null> | null = null;
  /** Changes with each request, so a drawing that finishes late is dropped. */
  #asked = 0;

  constructor(doc: Document) {
    this.#link = doc.querySelector<HTMLLinkElement>('link[rel~="icon"]');
    this.#plain = this.#link?.href ?? "";
    this.#type = this.#link?.type ?? "";
  }

  /** Shows the badge's text over the icon; "" for the plain icon. */
  show(text: string): void {
    const asked = ++this.#asked;
    const link = this.#link;
    if (link === null) return;
    // What the icon shows, for anyone inspecting the page (a tab's icon cannot be read back).
    link.dataset["badge"] = text;
    if (text === "") {
      link.href = this.#plain;
      return;
    }
    void this.#draw(text).then((url) => {
      if (url !== null && asked === this.#asked) link.href = url;
    });
  }

  #load(): Promise<HTMLImageElement | null> {
    this.#image ??= new Promise((resolve) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = this.#plain;
    });
    return this.#image;
  }

  async #draw(text: string): Promise<string | null> {
    const image = await this.#load();
    const side = iconSide(globalThis.devicePixelRatio);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = side;
    const g = canvas.getContext("2d");
    if (g === null) return null;
    // An icon that cannot be loaded leaves the square blank; the badge still shows the count.
    if (image !== null) {
      g.imageSmoothingEnabled = !drawsSharp(this.#type, this.#plain, image.naturalWidth, side);
      g.drawImage(image, 0, 0, side, side);
      g.imageSmoothingEnabled = true;
    }
    const b = badgeShape(text, side);
    g.fillStyle = "#e0201b";
    // A pill: a half disc at each end and the box between them.
    const r = b.radius;
    g.beginPath();
    g.arc(b.x + r, b.y + r, r, Math.PI / 2, Math.PI * 1.5);
    g.arc(b.x + b.width - r, b.y + r, r, Math.PI * 1.5, Math.PI / 2);
    g.closePath();
    g.fill();
    g.fillStyle = "#ffffff";
    g.font = `bold ${b.fontPx}px system-ui, sans-serif`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(text, b.textX, b.textY + b.fontPx * 0.05, b.width - r * 0.5);
    return canvas.toDataURL("image/png");
  }
}
