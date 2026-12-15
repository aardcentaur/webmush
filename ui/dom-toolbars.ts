// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// MUSHclient's toolbar and world toolbar on the page: each bar drawn from
// `shownToolbar` (toolbars.ts) as the ARIA toolbar pattern, one tab stop per
// bar with the arrow keys, Home and End moving along it (`toolbarKey`). A
// button that cannot be used now is marked so (`aria-disabled`), keeps its
// tooltip and does nothing. A press with the mouse leaves the focus where it
// was, as Windows' toolbar buttons do, so Cut, Copy and Paste act on the
// input line or the output the player was in.
//
// Where each bar is drawn follows the place a script gave it
// (`SetToolBarPosition`, `barPlacement` in pagefacts.ts): the top row, a row
// under the output, either side of the output (its buttons running down), or
// floating over the page. The player cannot drag a bar.

import type { CommandId } from "./commands.ts";
import { el, icon } from "./dom-kit.ts";
import type { MenuInput } from "./menus.ts";
import type { BarPlacement } from "./pagefacts.ts";
import type { ShownButton, Toolbar } from "./toolbars.ts";
import { pagePlatform } from "./platform.ts";
import { shownToolbar, toolbarKey, TOOLBARS } from "./toolbars.ts";

/** What the toolbars need from the page. */
export interface ToolbarsDeps {
  /** The page's state for the buttons; null until the page has it. */
  readonly input: () => MenuInput | null;
  readonly run: (id: CommandId) => void;
  /** The status line's fly-by text for the button pointed at or focused; null for none. */
  readonly flyBy: (text: string | null) => void;
}

export type BarId = Toolbar["id"];

interface BarDom {
  readonly bar: Toolbar;
  readonly element: HTMLElement;
  buttons: { readonly command: CommandId; readonly el: HTMLButtonElement }[];
  /** The commands and separators drawn, to tell when the bar must be drawn again. */
  key: string;
  /** The button with the bar's tab stop. */
  active: number;
  vertical: boolean;
}

export class DomToolbars {
  /** The top row, under the menu bar: the bars docked at the top, in their order. */
  readonly top = el("div", "toolbar-row toolbar-row-top");
  /** The row under the output, above the input line: bars docked at the bottom. */
  readonly bottom = el("div", "toolbar-row toolbar-row-bottom");
  /** Either side of the output: bars docked there, their buttons running down. */
  readonly left = el("div", "toolbar-dock toolbar-dock-left");
  readonly right = el("div", "toolbar-dock toolbar-dock-right");
  /** Over the page: floating bars, each at its place. */
  readonly floating = el("div", "toolbar-float-layer");
  readonly #deps: ToolbarsDeps;
  readonly #bars: BarDom[];

  constructor(deps: ToolbarsDeps) {
    this.#deps = deps;
    this.#bars = TOOLBARS.map((bar) => {
      const element = el("div", `toolbar-bar toolbar-${bar.id}`);
      element.setAttribute("role", "toolbar");
      element.setAttribute("aria-label", bar.title);
      element.dataset["bar"] = bar.id;
      const d: BarDom = { bar, element, buttons: [], key: "", active: 0, vertical: false };
      element.addEventListener("keydown", (e) => this.#key(d, e));
      element.addEventListener("focusin", (e) => {
        const i = d.buttons.findIndex((b) => b.el === e.target);
        if (i !== -1) this.#roving(d, i);
      });
      return d;
    });
    for (const c of [this.top, this.bottom, this.left, this.right]) c.hidden = true;
  }

  /** A bar's element, for its size. */
  element(id: BarId): HTMLElement {
    const d = this.#bars.find((b) => b.bar.id === id);
    if (d === undefined) throw new Error(`no bar ${id}`);
    return d.element;
  }

  /** Each bar drawn for the page's state: new buttons when its set changed, states always. */
  render(): void {
    const v = this.#deps.input();
    if (v === null) return;
    for (const d of this.#bars) {
      const shown = shownToolbar(d.bar, v, pagePlatform());
      const key = JSON.stringify(shown.map((e) => (e.kind === "separator" ? "-" : e.command)));
      if (key !== d.key) this.#build(d, shown, key);
      for (const e of shown) {
        if (e.kind !== "button") continue;
        const b = d.buttons.find((x) => x.command === e.command);
        if (b !== undefined) this.#state(b.el, e);
      }
    }
  }

  /**
   * Shows or hides each bar and puts it where its placement says. Bars on the
   * same side keep their order.
   */
  place(shown: Readonly<Record<BarId, boolean>>, at: Readonly<Record<BarId, BarPlacement>>): void {
    for (const d of this.#bars) {
      const p = at[d.bar.id];
      const vertical = p.vertical;
      d.vertical = vertical;
      d.element.hidden = !shown[d.bar.id];
      d.element.classList.toggle("vertical", vertical);
      d.element.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
      for (const s of d.element.querySelectorAll(".toolbar-separator")) {
        s.setAttribute("aria-orientation", vertical ? "horizontal" : "vertical");
      }
      const style = d.element.style;
      if (p.dock === "float") {
        style.top = `${p.top}px`;
        style.left = `${p.left}px`;
      } else {
        style.top = "";
        style.left = "";
      }
      const into = p.dock === "float" ? this.floating : this[p.dock];
      if (d.element.parentElement !== into) into.append(d.element);
    }
    // Each place's bars in the bars' own order.
    for (const c of [this.top, this.bottom, this.left, this.right, this.floating]) {
      for (const d of this.#bars) if (d.element.parentElement === c) c.append(d.element);
      c.classList.toggle(
        "empty",
        ![...c.children].some((x) => x instanceof HTMLElement && !x.hidden),
      );
    }
    for (const c of [this.top, this.bottom, this.left, this.right]) {
      c.hidden = c.classList.contains("empty");
    }
  }

  #build(d: BarDom, shown: ReturnType<typeof shownToolbar>, key: string): void {
    const had = d.buttons.find((b) => b.el === document.activeElement)?.command;
    d.key = key;
    d.buttons = [];
    const gripper = el("span", "toolbar-gripper");
    gripper.setAttribute("aria-hidden", "true");
    const children: HTMLElement[] = [gripper];
    for (const e of shown) {
      if (e.kind === "separator") {
        const s = el("span", "toolbar-separator");
        s.setAttribute("role", "separator");
        s.setAttribute("aria-orientation", d.vertical ? "horizontal" : "vertical");
        children.push(s);
        continue;
      }
      const b = el("button", "tool-button");
      b.type = "button";
      b.dataset["command"] = e.command;
      b.addEventListener("pointerdown", (ev) => {
        // The mouse leaves the focus where it was; a keyboard or a touch has it here.
        if (ev.pointerType === "mouse") ev.preventDefault();
      });
      b.addEventListener("click", () => {
        if (b.getAttribute("aria-disabled") === "true") return;
        this.#deps.run(e.command);
      });
      b.addEventListener("pointerenter", (ev) => {
        if (ev.pointerType === "mouse") this.#deps.flyBy(b.dataset["status"] ?? "");
      });
      b.addEventListener("pointerleave", () => this.#deps.flyBy(null));
      b.addEventListener("focus", () => this.#deps.flyBy(b.dataset["status"] ?? ""));
      b.addEventListener("blur", () => this.#deps.flyBy(null));
      d.buttons.push({ command: e.command, el: b });
      children.push(b);
    }
    d.element.replaceChildren(...children);
    const at = d.buttons.findIndex((b) => b.command === had);
    this.#roving(d, at === -1 ? Math.min(d.active, d.buttons.length - 1) : at);
    if (at !== -1) d.buttons[at]?.el.focus();
  }

  #state(b: HTMLButtonElement, e: ShownButton): void {
    if (b.dataset["icon"] !== e.icon) {
      b.dataset["icon"] = e.icon;
      b.replaceChildren(icon(e.icon));
    }
    b.title = e.tooltip;
    b.setAttribute("aria-label", e.tooltip);
    b.dataset["status"] = e.status;
    if (e.enabled) b.removeAttribute("aria-disabled");
    else b.setAttribute("aria-disabled", "true");
    if (e.pressed === null) b.removeAttribute("aria-pressed");
    else b.setAttribute("aria-pressed", String(e.pressed));
  }

  /** The bar's tab stop on one button. */
  #roving(d: BarDom, index: number): void {
    d.active = Math.max(0, index);
    d.buttons.forEach((b, i) => {
      b.el.tabIndex = i === d.active ? 0 : -1;
    });
  }

  #key(d: BarDom, e: KeyboardEvent): void {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const next = toolbarKey(d.active, d.buttons.length, e.key, d.vertical);
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    this.#roving(d, next);
    d.buttons[next]?.el.focus();
  }
}
