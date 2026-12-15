// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The output's kept selection on the page (keptselection.ts has the rules):
// drawn with the CSS Custom Highlight API, which draws a range without
// touching the browser's one selection or the output's elements. A browser
// without that API (Chromium before 105, Safari before 17.2; Firefox before
// 140, which keeps a field's selection apart anyway) keeps nothing: the
// output's selection is lost as before, rather than kept where the player
// cannot see it.

import type { DomOutput } from "./dom-output.ts";
import { KeptSelection, type ShownSelection } from "./keptselection.ts";

/** The highlight's name; page.css colours `::highlight(webmush-kept)`. */
export const KEPT_HIGHLIGHT = "webmush-kept";

interface HighlightRegistry {
  set(name: string, highlight: unknown): unknown;
  delete(name: string): unknown;
}

function highlights(): {
  registry: HighlightRegistry;
  make: (range: Range) => unknown;
} | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const Ctor = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (css?.highlights === undefined || Ctor === undefined) return null;
  return { registry: css.highlights, make: (range) => new Ctor(range) };
}

export class DomKeptSelection {
  readonly logic: KeptSelection;
  readonly #output: DomOutput;
  readonly #input: HTMLInputElement;
  readonly #report: (selection: ShownSelection | null) => void;
  readonly #api = highlights();
  readonly #watch: MutationObserver;
  readonly #list: HTMLElement;

  /**
   * `list` holds the output's lines and `view` is the output's scrolling
   * box around them (a press anywhere in it counts); `report` tells the
   * engine what is selected in the output (the kept selection included).
   */
  constructor(
    output: DomOutput,
    list: HTMLElement,
    view: HTMLElement,
    input: HTMLInputElement,
    report: (selection: ShownSelection | null) => void,
  ) {
    this.#output = output;
    this.#list = list;
    this.#input = input;
    this.#report = report;
    this.logic = new KeptSelection(this.#api !== null);
    // Lines leaving the output may take the kept selection with them.
    this.#watch = new MutationObserver(() => this.#check());
    document.addEventListener("selectionchange", () => this.changed());
    view.addEventListener("pointerdown", (e) => {
      // A press on the scroll bar selects nothing.
      if (e.target === view && e.offsetX >= view.clientWidth) return;
      if (this.logic.pressed(this.#inside(e.clientX, e.clientY))) this.#draw(null);
    });
    document.addEventListener("copy", (e) => {
      if (e.clipboardData === null) return;
      const own =
        this.#input.selectionStart !== this.#input.selectionEnd &&
        document.activeElement === this.#input;
      const source = this.logic.copySource(this.#output.selectedText() !== null, own);
      if (source !== "kept") return;
      const text = this.#text();
      if (text === null) return;
      e.clipboardData.setData("text/plain", text);
      e.preventDefault();
    });
  }

  /** The browser's selection changed: report it, keeping the output's when it was taken. */
  changed(): void {
    const outcome = this.logic.selectionChanged(this.#output.selectedPoints());
    if (outcome.draw !== undefined) this.#draw(outcome.draw);
    this.#report(outcome.report);
  }

  /** The text the kept selection holds, as a copy would give it; null when nothing is kept. */
  text(): string | null {
    return this.#text();
  }

  #text(): string | null {
    const kept = this.logic.kept;
    if (kept === null) return null;
    const range = this.#output.rangeOf(kept.start, kept.end);
    if (range === null) {
      this.#dropNow();
      return null;
    }
    return this.#output.textOf(range);
  }

  #inside(x: number, y: number): boolean {
    const kept = this.logic.kept;
    if (kept === null) return false;
    const range = this.#output.rangeOf(kept.start, kept.end);
    if (range === null) return false;
    const doc = document as Document & {
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    const at = doc.caretPositionFromPoint?.(x, y);
    if (at) return range.isPointInRange(at.offsetNode, at.offset);
    const r = doc.caretRangeFromPoint?.(x, y);
    return r ? range.isPointInRange(r.startContainer, r.startOffset) : false;
  }

  #check(): void {
    const kept = this.logic.kept;
    if (kept === null) return;
    // A line drawn again is a new element: the highlight follows it.
    if (this.#output.rangeOf(kept.start, kept.end) === null) this.#dropNow();
    else this.#draw(kept);
  }

  #dropNow(): void {
    if (!this.logic.drop()) return;
    this.#draw(null);
    this.#report(this.#output.selectedPoints());
  }

  #draw(selection: ShownSelection | null): void {
    const api = this.#api;
    if (api === null) return;
    const range = selection === null ? null : this.#output.rangeOf(selection.start, selection.end);
    if (range === null) {
      api.registry.delete(KEPT_HIGHLIGHT);
      this.#watch.disconnect();
      return;
    }
    api.registry.set(KEPT_HIGHLIGHT, api.make(range));
    this.#watch.observe(this.#list, { childList: true, subtree: true });
  }
}
