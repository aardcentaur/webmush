// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The notices area's DOM. It sits between the bars and the output, in the
// page's flow: it never covers the output's text, a miniwindow, the prompt
// or the input line, and because the output keeps its newest line at the
// bottom, the line it takes when it appears is the oldest one showing.
// Nothing is drawn when there is no notice; otherwise one line (the newest
// notice, how many more, and its controls), opened on request into a list
// of bounded height. Escape or the same control folds it again. The rules
// (lifetimes, counting, grouping) are in notices.ts.

import type { PageCore } from "./core.ts";
import { button, copyBox, el, missingBox } from "./dom-kit.ts";
import { MISSING_HEADING } from "./missing.ts";
import type { NoticeAction, NoticePart, ShownNotice } from "./notices.ts";
import { actionLabel, folded, noticeTimes, timesText } from "./notices.ts";

/** What the area's controls open elsewhere on the page. */
export interface NoticeHooks {
  /** Opens the World panel's Plugins page; `warnings`: with the world file's warnings shown. */
  showPlugins(warnings: boolean): void;
  /** Gives the input line the focus back. */
  focusInput(): void;
}

/** How long a notice that goes by itself waits while the player reads the area. */
const READING_MS = 2000;

export class DomNotices {
  readonly element = el("section", "notices");
  readonly #line = el("div", "notices-line");
  readonly #text = el("span", "notice-text");
  readonly #times = el("span", "notice-times");
  readonly #action = button("", "notice-action", () => this.#act(this.#newest()?.action ?? null));
  readonly #more = button("", "notices-more", () => this.#setOpen(!this.#open));
  readonly #dismiss = button("Dismiss", "notice-dismiss", () => {
    const n = this.#newest();
    if (n !== undefined) this.#core.dismissNotice(n.id);
  });
  readonly #clear = button("Clear all", "notices-clear", () => this.#core.dismissAllNotices());
  readonly #list = el("ul", "notices-list");
  readonly #core: PageCore;
  readonly #hooks: NoticeHooks;
  #open = false;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(core: PageCore, hooks: NoticeHooks) {
    this.#core = core;
    this.#hooks = hooks;
    this.element.setAttribute("aria-label", "Notices");
    this.element.hidden = true;
    this.#list.id = "notices-list";
    this.#list.hidden = true;
    this.#more.setAttribute("aria-controls", this.#list.id);
    this.#more.setAttribute("aria-expanded", "false");
    // The newest notice is read out as it comes; the rest are there to be read on request.
    this.#text.setAttribute("aria-live", "polite");
    this.#line.append(
      this.#text,
      this.#times,
      this.#action,
      this.#more,
      this.#dismiss,
      this.#clear,
    );
    this.element.append(this.#line, this.#list);
    this.element.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      this.#setOpen(false);
      this.#hooks.focusInput();
    });
    // A dismissal leaves the focus where the player can go on: the next
    // notice's Dismiss when the keyboard was used, otherwise the input line.
    this.element.addEventListener("click", (e) => {
      const t = e.target;
      if (!(t instanceof HTMLButtonElement)) return;
      if (!t.matches(".notice-dismiss, .notices-clear")) return;
      queueMicrotask(() => {
        if (e.detail === 0 && !this.element.hidden) this.#dismiss.focus();
        else this.#hooks.focusInput();
      });
    });
  }

  #newest(): ShownNotice | undefined {
    const v = this.#core.view.notices;
    return v[v.length - 1];
  }

  #act(action: NoticeAction | null): void {
    if (action === null) return;
    this.#setOpen(false);
    this.#hooks.showPlugins(action === "worldWarnings");
  }

  #setOpen(open: boolean): void {
    this.#open = open;
    this.render();
  }

  render(): void {
    const v = this.#core.view;
    const f = folded(v.notices);
    this.element.hidden = f === null;
    if (f === null) {
      this.#open = false;
      this.#list.replaceChildren();
      this.#schedule();
      return;
    }
    const n = f.newest;
    const open = this.#open;
    this.element.classList.toggle("open", open);
    this.element.classList.toggle("lasting", n.lasting);
    const label = open ? `${v.notices.length} notice${v.notices.length === 1 ? "" : "s"}` : n.text;
    if (this.#text.textContent !== label) this.#text.textContent = label;
    this.#text.title = open ? "" : n.text;
    const times = open ? "" : noticeTimes(n);
    this.#times.textContent = times;
    this.#times.hidden = times === "";
    const act = open ? null : actionLabel(n.action);
    this.#action.hidden = act === null;
    this.#action.textContent = act ?? "";
    const expandable =
      f.more > 0 || n.detail !== null || n.parts.length > 1 || v.pastNotices.length > 0;
    this.#more.hidden = !open && !expandable;
    this.#more.textContent = open ? "Fold" : f.more > 0 ? f.moreText : "More";
    this.#more.setAttribute("aria-expanded", String(open));
    this.#dismiss.hidden = open;
    this.#dismiss.setAttribute("aria-label", `Dismiss: ${n.text}`);
    this.#clear.hidden = !open && f.more === 0;
    this.#list.hidden = !open;
    if (open) this.#drawList();
    else this.#list.replaceChildren();
    this.#schedule();
  }

  #drawList(): void {
    const v = this.#core.view;
    const items = [...v.notices].reverse().map((n) => this.#item(n, false));
    const past = [...v.pastNotices].reverse().map((n) => this.#item(n, true));
    this.#list.replaceChildren(...items, ...past);
  }

  #item(n: ShownNotice, past: boolean): HTMLLIElement {
    // `at` is the page's clock (milliseconds since the page loaded): shown as the time of day.
    const time = new Date(Date.now() - (this.#core.env.now() - n.at)).toLocaleTimeString();
    const li = el(
      "li",
      `notice${n.lasting ? " lasting" : ""}${past ? " past" : ""}`,
      el("span", "notice-when", past ? `Earlier, ${time}` : time),
      el("span", "notice-item-text", n.text),
    );
    const times = noticeTimes(n);
    if (times !== "") li.append(el("span", "notice-times", times));
    const act = actionLabel(n.action);
    if (act !== null && !past) {
      li.append(button(act, "notice-action", () => this.#act(n.action)));
    }
    if (!past) {
      const d = button("Dismiss", "notice-dismiss", () => this.#core.dismissNotice(n.id));
      d.setAttribute("aria-label", `Dismiss: ${n.text}`);
      li.append(d);
    }
    if (n.parts.length > 1) {
      li.append(el("ul", "notice-parts", ...n.parts.map((part) => this.#part(part))));
    } else {
      if (n.detail !== null) li.append(copyBox("notice-detail", n.detail));
      li.append(...missingBox(MISSING_HEADING, n.missing));
    }
    return li;
  }

  /** One part of a group: its sentence, its count, and its detail in a box to copy. */
  #part(part: NoticePart): HTMLLIElement {
    const li = el("li", "notice-part", el("span", "notice-item-text", part.text));
    const times = timesText(part.count);
    if (times !== "") li.append(el("span", "notice-times", times));
    if (part.detail !== null) li.append(copyBox("notice-detail", part.detail));
    li.append(...missingBox(MISSING_HEADING, part.missing));
    return li;
  }

  /** Wakes when the next notice that goes by itself is due; waits while the player reads the area. */
  #schedule(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    const due = this.#core.nextNoticeExpiry;
    if (due === null) return;
    const wait = Math.max(0, due - this.#core.env.now());
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#open || this.element.matches(":hover, :focus-within")) {
        this.#timer = setTimeout(() => this.#schedule(), READING_MS);
        return;
      }
      this.#core.expireNotices();
      this.#schedule();
    }, wait);
  }
}
