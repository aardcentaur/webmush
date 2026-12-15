// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The input line's place on the page (maskline.ts holds the rules): in the
// layout at the height a script set; out of sight but focused and typing
// when a script set 0; and, while it is out of sight and masked for a
// password, shown over the bottom of the output, as wide as the output, where
// a script's own input bar is drawn. Shown there it is out of the layout, so
// the output keeps its size and nothing a script reads changes.

import type { LinePlacement } from "./maskline.ts";
import { MaskedLinePlacement } from "./maskline.ts";

type Style = Partial<Record<"position" | "width" | "height" | "overflow" | "clipPath", string>> &
  Partial<Record<"whiteSpace" | "left" | "bottom" | "zIndex" | "boxShadow" | "background", string>>;

const RESET: Style = {
  position: "",
  width: "",
  height: "",
  overflow: "",
  clipPath: "",
  whiteSpace: "",
  left: "",
  bottom: "",
  zIndex: "",
  boxShadow: "",
  background: "",
};

// Out of sight and out of the layout, still focusable and still typing, and
// found by screen readers by its label.
const OFFSCREEN: Style = {
  ...RESET,
  position: "absolute",
  width: "1px",
  height: "1px",
  overflow: "hidden",
  clipPath: "inset(50%)",
  whiteSpace: "nowrap",
};

export class DomLinePlace {
  readonly #state = new MaskedLinePlacement();
  readonly #form: HTMLElement;
  readonly #input: HTMLElement;
  readonly #area: HTMLElement;
  /** The height a script set, or null while the line has the page's own. */
  #height: number | null = null;

  /** `area`: the output, over whose bottom a borrowed line is drawn. */
  constructor(form: HTMLElement, input: HTMLElement, area: HTMLElement) {
    this.#form = form;
    this.#input = input;
    this.#area = area;
    const follow = (): void => {
      if (this.#state.placement === "borrowed") this.#apply("borrowed");
    };
    new ResizeObserver(follow).observe(area);
    addEventListener("resize", follow);
  }

  get placement(): LinePlacement {
    return this.#state.placement;
  }

  /** `SetCommandWindowHeight`: the line that many CSS pixels tall, 0 out of sight. */
  setHeight(height: number): void {
    this.#height = height;
    // Measured out of sight first, so that a line borrowed at once reports that size.
    if (height === 0) this.#keepHiddenSize();
    this.#apply(this.#state.setHeight(height));
  }

  /** The line was masked for a password, or no longer is. */
  setMasked(on: boolean): void {
    if (on && this.#state.placement === "hidden") this.#keepHiddenSize();
    this.#apply(this.#state.setMasked(on));
  }

  /** The line's height to report to the engine, from what was measured now. */
  reportedHeight(measured: number): number {
    return this.#state.reportedHeight(measured);
  }

  #keepHiddenSize(): void {
    Object.assign(this.#form.style, OFFSCREEN);
    this.#state.reportedHeight(this.#form.getBoundingClientRect().height);
  }

  #apply(placement: LinePlacement): void {
    const form = this.#form;
    form.hidden = false;
    form.classList.toggle("borrowed", placement === "borrowed");
    if (placement === "hidden") {
      Object.assign(form.style, OFFSCREEN);
      this.#input.style.height = "";
      return;
    }
    if (placement === "shown") {
      const h = this.#height;
      Object.assign(form.style, { ...RESET, height: h === null ? "" : `${h}px` });
      this.#input.style.height = h === null ? "" : "100%";
      return;
    }
    // Over the bottom of the output, at the line's own height.
    const r = this.#area.getBoundingClientRect();
    const below = document.documentElement.clientHeight - r.bottom;
    Object.assign(form.style, {
      ...RESET,
      position: "fixed",
      left: `${r.left}px`,
      width: `${r.width}px`,
      bottom: `${Math.max(0, below)}px`,
      zIndex: "20",
      boxShadow: "0 -2px 6px rgba(0, 0, 0, 0.35)",
      // Opaque, so the script's bar beneath does not show through beside the line.
      background: "var(--panel)",
    });
    this.#input.style.height = "";
  }
}
