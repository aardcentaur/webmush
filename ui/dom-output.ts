// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The output's DOM: one element per line, one span per styled segment, real
// text the player can select and copy. A line the engine wrapped at the
// world's wrap column has a <br> where each of its rows begins.
//
// Lines are kept in blocks of BLOCK_LINES. Each block is skipped by the
// browser's layout and painting while it is off screen (`content-visibility:
// auto`), so the cost of a frame and of a scroll stays about the same with a
// hundred thousand lines as with a hundred. A block that has never been drawn
// is given an estimated height from its lines' rows (where the engine broke
// them, and how wide each is) and the width of the view in characters; once drawn, the browser remembers its real height.
//
// Scroll lock: the view follows the newest line unless the player has
// scrolled up (scrolllock.ts). While it does not follow, lines removed above
// the view (the oldest leaving the scrollback) do not move what the player is
// reading: the first line in view is kept at the same place.

import { copyText } from "./copy.ts";
import type { CopiedPiece } from "./copy.ts";
import type { LineView, OutputSink, Segment, SegmentLink } from "./output.ts";
import { drawnSegments, pieceLengths } from "./output.ts";
import { browserMayFollow, linkAttributes } from "./link-element.ts";
import { ScrollLock } from "./scrolllock.ts";

/** How close to the bottom (CSS pixels) still counts as at the bottom. */
const BOTTOM_SLACK = 4;

/** The output's own background, which a run's background of the same colour leaves unpainted. */
const DEFAULT_BACK = "#000000";

/** Lines per block. */
export const BLOCK_LINES = 100;

/**
 * A line's height in rows when the view is `columns` characters wide: each
 * row the engine made (`pieces`, their lengths in characters) takes at least
 * one, and more if it is wider than the view.
 */
export function estimateRows(pieces: readonly number[], columns: number): number {
  let rows = 0;
  for (const length of pieces) {
    rows += columns <= 0 ? 1 : Math.max(1, Math.ceil(length / columns));
  }
  return Math.max(1, rows);
}

export class DomOutput implements OutputSink {
  readonly #scroller: HTMLElement;
  readonly #list: HTMLElement;
  readonly #nodes = new Map<number, HTMLElement>();
  readonly #links = new WeakMap<Element, SegmentLink>();
  /** Estimated rows of each line's element, and of each block. */
  readonly #rows = new WeakMap<Element, number>();
  readonly #touched = new Set<HTMLElement>();
  readonly lock = new ScrollLock();
  #following = true;
  #anchor: { el: HTMLElement; top: number } | null = null;
  #added = 0;
  #columns = 80;
  #lineHeight = 17;
  #onLock: () => void;

  /**
   * `scroller` scrolls; `list` holds the lines; `onLink` gets a clicked link;
   * `onLock` is told whenever the scroll lock or its count of unseen lines changes.
   */
  constructor(
    scroller: HTMLElement,
    list: HTMLElement,
    onLink: (link: SegmentLink) => void,
    onLock: () => void = () => {},
  ) {
    this.#scroller = scroller;
    this.#list = list;
    this.#onLock = onLock;
    scroller.addEventListener(
      "scroll",
      () => {
        const was = this.lock.following;
        const unseen = this.lock.unseen;
        this.lock.scrolled(this.#atBottom());
        if (was !== this.lock.following || unseen !== this.lock.unseen) this.#onLock();
      },
      { passive: true },
    );
    list.addEventListener("click", (e) => {
      const target = e.target instanceof Element ? e.target.closest("a.link") : null;
      if (target === null) return;
      const link = this.#links.get(target);
      if (link === undefined) return;
      e.preventDefault();
      onLink(link);
    });
    // A middle click (or any button but the first) opens a link in a new tab
    // without a click event. Only an address the shared rule allows has an
    // `href` for the browser to follow; the rest are stopped here as well.
    list.addEventListener("auxclick", (e) => {
      const link = this.#linkAt(e.target);
      if (link !== undefined && !browserMayFollow(link)) e.preventDefault();
    });
    // A link with no `href` is reached through `tabindex`; Enter acts on it
    // as a click would. (A link with an `href` gets a click event from Enter.)
    list.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const target = e.target instanceof Element ? e.target.closest("a.link") : null;
      if (target === null || target.hasAttribute("href")) return;
      const link = this.#links.get(target);
      if (link === undefined) return;
      e.preventDefault();
      onLink(link);
    });
    list.addEventListener("dragstart", (e) => {
      const link = this.#linkAt(e.target);
      if (link !== undefined && !browserMayFollow(link)) e.preventDefault();
    });
    // Copying is handled for the whole document: the event goes to wherever
    // the focus is, which need not be inside the output.
    document.addEventListener("copy", (e) => {
      const text = this.selectedText();
      if (text === null || e.clipboardData === null) return;
      e.clipboardData.setData("text/plain", text);
      e.preventDefault();
    });
  }

  #linkAt(target: EventTarget | null): SegmentLink | undefined {
    const el = target instanceof Element ? target.closest("a.link") : null;
    return el === null ? undefined : this.#links.get(el);
  }

  /** The view's width in characters and its line height, for estimating block heights. */
  setMetrics(columns: number, lineHeight: number): void {
    if (columns > 0) this.#columns = columns;
    if (lineHeight > 0) this.#lineHeight = lineHeight;
  }

  #atBottom(): boolean {
    const s = this.#scroller;
    return s.scrollTop + s.clientHeight >= s.scrollHeight - BOTTOM_SLACK;
  }

  /**
   * Whether the view shows the end of the output: following the newest line
   * (a block's estimated height may leave the last pixels short of the end
   * until the next line pins it there again), or scrolled as far as it goes.
   */
  get atEnd(): boolean {
    return this.lock.following || this.#atBottom();
  }

  /** Whether the view keeps to the newest line. */
  get following(): boolean {
    return this.lock.following;
  }

  begin(): void {
    this.#following = this.lock.following;
    this.#anchor = null;
    this.#added = 0;
  }

  insert(view: LineView, before: number | null): void {
    const el = this.#render(view);
    const ref = before === null ? null : (this.#nodes.get(before) ?? null);
    if (ref !== null && ref.parentElement !== null) {
      ref.parentElement.insertBefore(el, ref);
      this.#count(ref.parentElement, this.#rows.get(el) ?? 1);
    } else {
      let block = this.#list.lastElementChild as HTMLElement | null;
      if (block === null || block.childElementCount >= BLOCK_LINES) {
        block = document.createElement("div");
        block.className = "block";
        this.#rows.set(block, 0);
        this.#list.append(block);
      }
      block.append(el);
      this.#count(block, this.#rows.get(el) ?? 1);
    }
    this.#nodes.set(view.id, el);
    this.#added++;
  }

  replace(view: LineView): void {
    const old = this.#nodes.get(view.id);
    if (old === undefined) {
      this.insert(view, null);
      return;
    }
    const el = this.#render(view);
    const block = old.parentElement;
    if (block !== null) this.#count(block, (this.#rows.get(el) ?? 1) - (this.#rows.get(old) ?? 1));
    old.replaceWith(el);
    this.#nodes.set(view.id, el);
  }

  remove(id: number): void {
    const el = this.#nodes.get(id);
    this.#nodes.delete(id);
    if (el === undefined) return;
    if (!this.#following && this.#anchor === null) this.#anchor = this.#firstInView();
    const block = el.parentElement;
    el.remove();
    if (block !== null) {
      if (block.childElementCount === 0) {
        block.remove();
        this.#touched.delete(block);
      } else this.#count(block, -(this.#rows.get(el) ?? 1));
    }
  }

  clear(): void {
    this.#list.replaceChildren();
    this.#nodes.clear();
    this.#touched.clear();
  }

  end(): void {
    for (const block of this.#touched) {
      const rows = this.#rows.get(block) ?? 0;
      block.style.containIntrinsicSize = `auto ${Math.max(1, rows) * this.#lineHeight}px`;
    }
    this.#touched.clear();
    if (this.#following) {
      this.#scroller.scrollTop = this.#scroller.scrollHeight;
      this.lock.bottom();
    } else {
      const a = this.#anchor;
      if (a !== null && a.el.isConnected) this.#scroller.scrollTop = a.el.offsetTop - a.top;
      if (this.#added > 0) {
        this.lock.added(this.#added);
        this.#onLock();
      }
    }
    this.#anchor = null;
  }

  /** Scrolls to the newest line and follows it again. */
  toBottom(): void {
    this.#scroller.scrollTop = this.#scroller.scrollHeight;
    const changed = !this.lock.following || this.lock.unseen > 0;
    this.lock.bottom();
    if (changed) this.#onLock();
  }

  /** Scrolls by pages (negative: up). */
  page(pages: number): void {
    const s = this.#scroller;
    s.scrollTop += pages * Math.max(this.#lineHeight, s.clientHeight - this.#lineHeight);
  }

  /** Scrolls by lines (negative: up). */
  lines(count: number): void {
    this.#scroller.scrollTop += count * this.#lineHeight;
  }

  /** The pixel row of the whole output at the top of the view. */
  get scrollTop(): number {
    return this.#scroller.scrollTop;
  }

  /**
   * `SetScroll`: `position` the pixel row to show at the top (kept within
   * the output), -1 the end, -2 where it is; the scroll bar shown or hidden.
   */
  scrollTo(position: number, visible: boolean): void {
    this.#scroller.classList.toggle("no-scroll-bar", !visible);
    if (position === -2) return;
    if (position === -1) {
      this.toBottom();
      return;
    }
    this.#scroller.scrollTop = Math.max(0, position);
  }

  /**
   * `Pause`: the view stops following new lines where it is, or goes to the
   * newest line and follows again.
   */
  pause(paused: boolean): void {
    if (!paused) {
      this.toBottom();
      return;
    }
    if (!this.lock.following) return;
    this.lock.scrolled(false);
    this.#onLock();
  }

  /** Selects from one place to another, each a line id and a character offset into what it shows. */
  select(start: { line: number; offset: number }, end: { line: number; offset: number }): boolean {
    const range = this.rangeOf(start, end);
    const sel = getSelection();
    if (sel === null || range === null) return false;
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  }

  /**
   * A range from one place to another, each a line id and a character
   * offset into what it shows; null when either line has left the output.
   */
  rangeOf(
    start: { line: number; offset: number },
    end: { line: number; offset: number },
  ): Range | null {
    const a = this.#nodes.get(start.line);
    const b = this.#nodes.get(end.line);
    if (a === undefined || b === undefined) return null;
    const from = textPoint(a, start.offset);
    const to = textPoint(b, end.offset);
    if (from === null || to === null) return null;
    const range = document.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    return range;
  }

  /**
   * The selection inside the output as two places (a line's id and a
   * character offset into what it shows, the end exclusive), or null when
   * nothing in the output is selected.
   */
  selectedPoints(): {
    start: { line: number; offset: number };
    end: { line: number; offset: number };
  } | null {
    const sel = getSelection();
    if (sel === null || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    if (!this.#list.contains(range.commonAncestorContainer)) return null;
    const place = (node: Node, offset: number): { line: number; offset: number } | null => {
      const el = (node instanceof Element ? node : node.parentElement)?.closest(".line");
      if (!(el instanceof HTMLElement)) return null;
      const id = Number(el.dataset["id"]);
      if (!Number.isFinite(id)) return null;
      const before = document.createRange();
      before.selectNodeContents(el);
      before.setEnd(node, offset);
      return { line: id, offset: before.toString().length };
    };
    const start = place(range.startContainer, range.startOffset);
    const end = place(range.endContainer, range.endOffset);
    return start === null || end === null ? null : { start, end };
  }

  /** Scrolls a line into view and selects characters `start` to `end` of its text. */
  reveal(id: number, start: number, end: number): boolean {
    const el = this.#nodes.get(id);
    if (el === undefined) return false;
    this.#list.querySelector(".line.found")?.classList.remove("found");
    el.classList.add("found");
    el.scrollIntoView({ block: "center" });
    const from = textPoint(el, start);
    const to = textPoint(el, end);
    const sel = getSelection();
    if (sel !== null && from !== null && to !== null) {
      const range = document.createRange();
      range.setStart(from.node, from.offset);
      range.setEnd(to.node, to.offset);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return true;
  }

  /** The selection inside the output as MUSHclient would copy it, or null if there is none. */
  selectedText(): string | null {
    const sel = getSelection();
    if (sel === null || sel.rangeCount === 0 || sel.isCollapsed) return null;
    return this.textOf(sel.getRangeAt(0));
  }

  /** A range inside the output as MUSHclient would copy it, or null if it is not in the output. */
  textOf(range: Range): string | null {
    if (range.collapsed || !this.#list.contains(range.commonAncestorContainer)) return null;
    const lineOf = (n: Node): Element | null =>
      (n instanceof Element ? n : n.parentElement)?.closest(".line") ?? null;
    const pieces: CopiedPiece[] = [];
    const first = lineOf(range.startContainer);
    const last = lineOf(range.endContainer);
    const lines = this.#list.querySelectorAll(".line");
    let inside = false;
    for (const line of lines) {
      if (!inside && (line === first || range.intersectsNode(line))) inside = true;
      if (!inside) continue;
      const part = document.createRange();
      part.selectNodeContents(line);
      if (line.contains(range.startContainer)) {
        part.setStart(range.startContainer, range.startOffset);
      }
      if (line.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
      pieces.push({ text: part.toString(), ended: (line as HTMLElement).dataset["ended"] === "1" });
      if (line === last || !range.intersectsNode(line)) break;
    }
    return pieces.length === 0 ? null : copyText(pieces);
  }

  #count(block: HTMLElement, rows: number): void {
    this.#rows.set(block, (this.#rows.get(block) ?? 0) + rows);
    this.#touched.add(block);
  }

  /**
   * The first block at least partly in view, and how far its top is from
   * the view's top. Blocks, not lines, because a block off screen may not
   * have been laid out (and so cannot be hit), but always has its height.
   */
  #firstInView(): { el: HTMLElement; top: number } | null {
    const blocks = this.#list.children;
    const top = this.#scroller.scrollTop;
    let lo = 0;
    let hi = blocks.length - 1;
    let found: HTMLElement | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const b = blocks[mid] as HTMLElement;
      if (b.offsetTop + b.offsetHeight > top) {
        found = b;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    return found === null ? null : { el: found, top: found.offsetTop - top };
  }

  #render(view: LineView): HTMLElement {
    const div = document.createElement("div");
    div.className = `line ${view.kind}${view.open ? " open" : ""}`;
    div.dataset["id"] = String(view.id);
    if (view.ended) div.dataset["ended"] = "1";
    // A row break where the engine wrapped the line is a <br>, never a
    // newline in the text: the line's text nodes hold exactly its text, so
    // selection offsets, copying, find and the kept selection need no
    // allowance for the breaks (a range's text leaves a <br> out).
    for (const drawn of drawnSegments(view)) {
      if (drawn.breakBefore) div.append(document.createElement("br"));
      div.append(this.#segment(drawn.segment, drawn.parts));
    }
    this.#rows.set(div, estimateRows(pieceLengths(view), this.#columns));
    return div;
  }

  #segment(seg: Segment, parts: readonly string[]): HTMLElement {
    const el = document.createElement(seg.link === null ? "span" : "a");
    parts.forEach((part, i) => {
      if (i > 0) el.append(document.createElement("br"));
      if (part !== "") el.append(part);
    });
    // The default background is not painted, as MUSHclient leaves it, so a
    // background image shows through behind the text.
    let style =
      seg.back === DEFAULT_BACK
        ? `color:${seg.fore}`
        : `color:${seg.fore};background-color:${seg.back}`;
    if (seg.bold) style += ";font-weight:bold";
    if (seg.italic) style += ";font-style:italic";
    if (seg.underline || seg.strike) {
      style += `;text-decoration:${seg.underline ? "underline" : ""}${
        seg.strike ? " line-through" : ""
      }`;
    }
    el.setAttribute("style", style);
    if (seg.link !== null) {
      el.className = `link ${seg.link.type}`;
      // A press on a link that moves is a text selection, not a drag of the link.
      el.draggable = false;
      for (const [name, value] of Object.entries(linkAttributes(seg.link))) {
        el.setAttribute(name, value);
      }
      this.#links.set(el, seg.link);
    }
    return el;
  }
}

/** The text node and offset at character `at` of an element's text. */
function textPoint(el: Element, at: number): { node: Node; offset: number } | null {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let left = at;
  let last: Text | null = null;
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    const t = n as Text;
    if (left <= t.data.length) return { node: t, offset: left };
    left -= t.data.length;
    last = t;
  }
  return last === null ? null : { node: last, offset: last.data.length };
}
