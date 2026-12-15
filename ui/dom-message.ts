// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A message line inside a panel: one sentence about what the player just
// did. A confirmation goes away by itself after a short time (it waits while
// the pointer or the keyboard is on it); a failure stays; both have a Close
// button, and a line with nothing to say takes no room. The rules are in
// notices.ts.

import { button, detailsBox, el } from "./dom-kit.ts";
import type { MessageTone } from "./notices.ts";
import { messageLifetime } from "./notices.ts";

/** How long a confirmation waits again while the player is reading it. */
const READING_MS = 2000;

export class MessageLine {
  readonly element: HTMLElement;
  readonly #text = el("span", "message-text");
  /** What the engine logged about a failure, behind a closed "Details". */
  readonly #detail = el("div", "message-detail");
  readonly #close = button("Close", "message-close", () => this.clear());
  #timer: ReturnType<typeof setTimeout> | null = null;

  /** `cls` is the line's own class name (the panel's styles and tests know it by that). */
  constructor(cls: string) {
    this.#close.setAttribute("aria-label", "Close this message");
    this.element = el("div", `message-line ${cls}`, this.#text, this.#close, this.#detail);
    this.element.setAttribute("role", "status");
    this.element.hidden = true;
  }

  /** The sentence now showing (empty when none). */
  get text(): string {
    return this.#text.textContent ?? "";
  }

  /**
   * Shows a sentence, replacing the one showing; an empty sentence clears
   * the line. `detail` (what the engine logged about a failure) goes under it,
   * behind a closed "Details".
   */
  say(text: string, tone: MessageTone = "done", detail: string | null = null): void {
    this.#stop();
    if (text === "") {
      this.clear();
      return;
    }
    this.#text.textContent = text;
    this.#detail.replaceChildren(...detailsBox(detail));
    this.element.dataset["tone"] = tone;
    this.element.hidden = false;
    // A sentence that is still being worked on has nothing to close yet.
    this.#close.hidden = tone === "working";
    const ms = messageLifetime(tone);
    if (ms !== null) this.#wait(ms);
  }

  clear(): void {
    this.#stop();
    this.#text.textContent = "";
    this.#detail.replaceChildren();
    this.element.hidden = true;
    delete this.element.dataset["tone"];
  }

  #wait(ms: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.element.matches(":hover, :focus-within")) this.#wait(READING_MS);
      else this.clear();
    }, ms);
  }

  #stop(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
