// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The DOM edge of the page's facts (pagefacts.ts): the window and its bars' sizes,
// full-screen mode, the fixed-pitch font, the mouse over the output, the keys
// and buttons held, and the character under a Ctrl+click on the output's text.

import type { PageCore } from "./core.ts";
import { fontAvailable } from "./outputfont.ts";
import {
  type EventKeys,
  fixedFont,
  KeyState,
  menuPoint,
  MouseReport,
  type PageFactsFields,
  toolbarSizes,
  wholeSize,
} from "./pagefacts.ts";

/** What the facts are read from. */
export interface PageFactsParts {
  readonly core: PageCore;
  /**
   * The status bar's and the two toolbars' sizes, as `GetInfo` reports them
   * (a hidden bar keeps the size it had when last shown).
   */
  readonly bars: () => {
    readonly status: { readonly width: number; readonly height: number };
    readonly main: { readonly width: number; readonly height: number };
    readonly game: { readonly width: number; readonly height: number };
  };
  /** The output area (its top left is the mouse's origin). */
  readonly area: HTMLElement;
  /** The output's lines. */
  readonly lines: HTMLElement;
  /** The input line, whose font is the page's fixed-pitch font. */
  readonly input: HTMLElement;
  /** Sends the page state if it changed. */
  readonly push: () => void;
}

const eventKeys = (e: KeyboardEvent | MouseEvent): EventKeys => ({
  shift: e.shiftKey,
  ctrl: e.ctrlKey,
  alt: e.altKey,
  meta: e.metaKey,
  capsOn: e.getModifierState("CapsLock"),
  numOn: e.getModifierState("NumLock"),
  scrollOn: e.getModifierState("ScrollLock"),
});

export class DomPageFacts {
  readonly #p: PageFactsParts;
  readonly #keys = new KeyState();
  readonly #mouse: MouseReport;
  #menuPoint: { readonly line: number; readonly offset: number } | undefined;
  #font: { key: string; value: { readonly name: string; readonly points: number } } | null = null;
  readonly #canvas = document.createElement("canvas").getContext("2d");

  constructor(p: PageFactsParts) {
    this.#p = p;
    this.#mouse = new MouseReport(
      () => performance.now(),
      (run, ms) => void setTimeout(run, ms),
      p.push,
    );
    // Capturing on the window: the state is sent before the event reaches
    // what it was for, so a script it runs reads the keys as they are now.
    // Sent only when the bits changed, so typing sends nothing more.
    const changed = (run: () => void): void => {
      const before = this.#keys.bits;
      run();
      if (this.#keys.bits !== before) p.push();
    };
    const key =
      (down: boolean) =>
      (e: KeyboardEvent): void =>
        changed(() => {
          if (down) this.#keys.down(e.code, eventKeys(e));
          else this.#keys.up(e.code, eventKeys(e));
        });
    addEventListener("keydown", key(true), { capture: true });
    addEventListener("keyup", key(false), { capture: true });
    const pointer = (e: PointerEvent): void =>
      changed(() => this.#keys.pointer(e.buttons, eventKeys(e)));
    addEventListener("pointerdown", pointer, { capture: true });
    addEventListener("pointerup", pointer, { capture: true });
    addEventListener("pointermove", pointer, { capture: true, passive: true });
    addEventListener("blur", () => changed(() => this.#keys.blur()));
    addEventListener("resize", p.push);
    document.addEventListener("fullscreenchange", p.push);
    document.fonts.addEventListener("loadingdone", () => {
      this.#font = null;
      p.push();
    });
    p.area.addEventListener(
      "pointermove",
      (e) => {
        const r = p.area.getBoundingClientRect();
        this.#mouse.moved(e.clientX - r.left, e.clientY - r.top);
      },
      { passive: true },
    );
    p.area.addEventListener("pointerleave", () => this.#mouse.left());
    p.area.addEventListener("pointerdown", (e) => this.#ctrlClick(e), { capture: true });
  }

  /** The facts as they go in the page state. */
  read(): PageFactsFields {
    const root = document.documentElement;
    const bars = this.#p.bars();
    const position = this.#mouse.position;
    return {
      window: wholeSize(root.clientWidth, root.clientHeight),
      fullScreen:
        document.fullscreenElement !== null || matchMedia("(display-mode: fullscreen)").matches,
      bars: {
        status: wholeSize(bars.status.width, bars.status.height),
        ...toolbarSizes(bars.main, bars.game),
      },
      fixedFont: this.#fixedFont(),
      keys: this.#keys.bits,
      ...(position === undefined ? {} : { mouse: position }),
      ...(this.#menuPoint === undefined ? {} : { menuPoint: this.#menuPoint }),
    };
  }

  #fixedFont(): { readonly name: string; readonly points: number } {
    const style = getComputedStyle(this.#p.input);
    const key = `${style.fontSize} ${style.fontFamily}`;
    if (this.#font !== null && this.#font.key === key) return this.#font.value;
    const canvas = this.#canvas;
    const value = fixedFont(
      style.fontFamily,
      parseFloat(style.fontSize) || 0,
      (name) =>
        canvas !== null &&
        fontAvailable(name, (font, sample) => {
          canvas.font = font;
          return canvas.measureText(sample).width;
        }),
    );
    this.#font = { key, value };
    return value;
  }

  /**
   * MUSHclient's Ctrl+click on the output's text (`CMUSHView::OnLButtonDown`
   * calling `AliasMenu`): the place of the character under the pointer, for
   * `GetInfo (86)`. A click a miniwindow takes is not one.
   */
  #ctrlClick(e: PointerEvent): void {
    if (e.button !== 0 || !(e.ctrlKey || e.metaKey)) return;
    const c = this.#p.core;
    const r = this.#p.area.getBoundingClientRect();
    if (c.surfaces.hit(e.clientX - r.left, e.clientY - r.top) !== null) return;
    const at = charAt(this.#p.lines, e.clientX, e.clientY);
    if (at === null) return;
    const line = c.output.byId(at.line);
    if (line === undefined) return;
    this.#menuPoint = menuPoint(line, at.offset, c.view.encoding);
    this.#p.push();
  }
}

/**
 * The output line and the character offset into what it shows of the
 * character under a point of the page: the caret position the browser finds
 * there, less one when the point lies on the character before it (the
 * browser puts the caret at the nearer edge of a character).
 */
function charAt(lines: HTMLElement, x: number, y: number): { line: number; offset: number } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretPositionFromPoint === "function") {
    const p = doc.caretPositionFromPoint(x, y);
    if (p !== null) {
      node = p.offsetNode;
      offset = p.offset;
    }
  } else if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(x, y);
    if (range !== null) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  if (node === null || !lines.contains(node)) return null;
  const el = (node instanceof Element ? node : node.parentElement)?.closest(".line");
  if (!(el instanceof HTMLElement)) return null;
  const id = Number(el.dataset["id"]);
  if (!Number.isFinite(id)) return null;
  if (node.nodeType === Node.TEXT_NODE && offset > 0) {
    const before = document.createRange();
    before.setStart(node, offset - 1);
    before.setEnd(node, offset);
    const box = before.getBoundingClientRect();
    if (x >= box.left && x < box.right) offset -= 1;
  }
  const head = document.createRange();
  head.selectNodeContents(el);
  head.setEnd(node, offset);
  return { line: id, offset: head.toString().length };
}
