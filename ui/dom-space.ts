// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The notices about where the worlds are kept: the question that asks the
// browser to keep them (and what it answered), and the warning when storage
// is running low or full. The words are in space.ts.

import type { PageCore } from "./core.ts";
import { KEEP_BUTTON, persistenceNotice, spaceNotice } from "./space.ts";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls !== "") e.className = cls;
  e.append(...children);
  return e;
}

function button(label: string, cls: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

/** The browser's own question, or null when this browser has none. */
function browserPersist(): (() => Promise<boolean>) | null {
  const storage = navigator.storage as StorageManager | undefined;
  if (storage === undefined || typeof storage.persist !== "function") return null;
  return () => storage.persist();
}

export class DomSpace {
  readonly element = el("div", "space-notices");
  readonly #keep = el("div", "keep-notice");
  readonly #space = el("div", "space-notice");
  readonly #core: PageCore;
  readonly #downloadEverything: () => void;
  /** The level the player dismissed the storage notice at; it returns when the level changes. */
  #dismissedLevel: string | null = null;

  constructor(core: PageCore, downloadEverything: () => void) {
    this.#core = core;
    this.#downloadEverything = downloadEverything;
    this.#keep.setAttribute("role", "status");
    this.#space.setAttribute("role", "alert");
    this.element.append(this.#keep, this.#space);
    this.render();
  }

  render(): void {
    const v = this.#core.view;
    const p = v.persistence;
    this.#keep.hidden = p === null;
    if (p !== null) {
      const n = persistenceNotice(p);
      this.#keep.className = `keep-notice ${n.tone} ${p.state}`;
      this.#keep.replaceChildren(
        el("span", "", n.text),
        ...n.actions.map((a) =>
          a === "ask"
            ? button(
                KEEP_BUTTON,
                "keep-ask",
                () => void this.#core.askPersistence(browserPersist()),
              )
            : a === "download"
              ? button("Download everything", "keep-download", () => this.#downloadEverything())
              : button(p.state === "ask" ? "Not now" : "Close", "keep-dismiss", () =>
                  this.#core.dismissPersistence(),
                ),
        ),
      );
    }
    const s = spaceNotice(v.space);
    const level = v.space?.level ?? null;
    if (level !== this.#dismissedLevel) this.#dismissedLevel = null;
    this.#space.hidden = s === null || level === this.#dismissedLevel;
    if (s !== null) {
      this.#space.className = `space-notice ${s.tone} ${level ?? ""}`;
      const dismiss = button("Dismiss", "space-dismiss", () => {
        this.#dismissedLevel = level;
        this.render();
      });
      dismiss.setAttribute("aria-label", "Dismiss the storage notice");
      this.#space.replaceChildren(
        el("span", "", s.text),
        button("Download everything", "space-download", () => this.#downloadEverything()),
        dismiss,
      );
    }
  }
}
