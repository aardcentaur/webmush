// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The info bar's element: one line of styled text a script wrote, in a text
// area of fixed height that cuts off what does not fit (page.css), which
// can be selected and copied and never keeps the keyboard focus (a click
// that selects nothing puts the focus back in the input line, as a click in
// MUSHclient's bar leaves typing to its command window). Its size goes to
// the engine in the page state.

import { infoBarSize, type InfoBarView } from "./infobar.ts";

export class InfoBarDom {
  readonly element: HTMLElement;
  /** The rich-edit control's stand-in: where the text is drawn and cut off. */
  readonly #text: HTMLElement;

  constructor(element: HTMLElement, focusInput: () => void) {
    this.element = element;
    this.#text = document.createElement("div");
    this.#text.className = "info-text";
    element.replaceChildren(this.#text);
    element.hidden = true;
    element.setAttribute("aria-label", "Info bar");
    element.addEventListener("pointerup", () => {
      const selection = getSelection();
      if (selection === null || selection.isCollapsed) focusInput();
    });
  }

  /** Draws the bar as the engine last described it. */
  render(v: InfoBarView): void {
    const e = this.element;
    e.hidden = !v.visible;
    if (!v.visible) return;
    e.style.backgroundColor = v.background;
    this.#text.replaceChildren(
      ...v.spans.map((s) => {
        const span = document.createElement("span");
        span.textContent = s.text;
        const st = span.style;
        st.color = s.color;
        st.fontFamily = s.fontFamily;
        st.fontSize = s.fontSize;
        st.fontWeight = s.fontWeight;
        st.fontStyle = s.fontStyle;
        st.textDecorationLine = s.decoration;
        return span;
      }),
    );
  }

  /** The bar's size for the page state: its fixed height, across the width it takes. */
  size(): { width: number; height: number } {
    const e = this.element;
    const width = e.hidden ? (e.parentElement?.clientWidth ?? 0) : e.getBoundingClientRect().width;
    return infoBarSize(width);
  }
}
