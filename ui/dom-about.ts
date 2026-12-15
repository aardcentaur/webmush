// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The About box: a modal `<dialog>` drawing the texts the build fixed into
// the page (about-text.ts): the heading, the lead paragraphs, each text box
// under its heading (scrollable, selectable, with a Copy button), and the
// build line last. Nothing is read from the server when it opens. The
// keyboard stays inside it, Escape and the Close button close it, and the
// focus goes back where it was.

import type { AboutText } from "./about.ts";
import { openableUrl } from "../protocol/openable.ts";
import { ABOUT_TEXT } from "./about-text.ts";
import { button, copyBox, el } from "./dom-kit.ts";

/** "Source code: <address>", the address a link when the page's rule allows opening it. */
function sourceLine(address: string): HTMLElement {
  const p = el("p", "about-source", "Source code: ");
  if (openableUrl(address)) {
    const a = el("a", "", address);
    a.setAttribute("href", address);
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
    p.append(a);
  } else {
    p.append(address);
  }
  return p;
}

export class DomAbout {
  readonly element = el("dialog", "about");

  /** `text` is the build's About text; a page built without one shows an empty box. */
  constructor(text: AboutText | null = ABOUT_TEXT) {
    this.element.setAttribute("aria-labelledby", "about-heading");
    const body = el("div", "about-body");
    if (text !== null) {
      const heading = el("h2", "", text.heading);
      heading.id = "about-heading";
      body.append(
        heading,
        ...text.lead.map((t) => el("p", "about-license", t)),
        ...(text.source === null ? [] : [sourceLine(text.source)]),
        ...text.boxes.flatMap((b) => [el("h3", "", b.heading), copyBox("about-text", b.text)]),
        el("p", "about-version", text.build),
      );
      for (const area of body.querySelectorAll("textarea")) area.rows = 14;
    }
    const close = button("Close", "about-close", () => this.element.close());
    this.element.append(body, el("div", "form-buttons", close));
    // A click on the backdrop (outside the box) closes it too.
    this.element.addEventListener("click", (e) => {
      if (e.target === this.element) this.element.close();
    });
  }

  /** Opens the box, each text box scrolled to its start. */
  open(): void {
    if (this.element.open) return;
    this.element.showModal();
    for (const area of this.element.querySelectorAll("textarea")) {
      area.scrollTop = 0;
      area.setSelectionRange(0, 0);
    }
    // The box opens at its top, where the heading and the lead are.
    this.element.querySelector<HTMLElement>(".about-close")?.focus({ preventScroll: true });
    this.element.scrollTop = 0;
  }
}
