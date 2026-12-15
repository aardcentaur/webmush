// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The menu bar on the page: MUSHclient's menus drawn from `shownMenuBar`
// (menus.ts) as the ARIA menubar pattern, with every key, click, tap and
// hover handed to the reducer `menuKey` (menukeys.ts) and its answer applied
// here. Nothing in this file decides what a key does.
//
// One element of the bar takes part in the Tab order (the top menu with the
// roving focus). Items that cannot be used now take the focus and show the
// reason they are there, and never run. The bar is drawn afresh from the
// page's state whenever that changes while no menu is open, and again as a
// menu opens, so what it shows is current; while a menu is open it stays as
// it is. Escape, or running a command, closes the menus and puts the focus
// back where it was.
//
// On a narrow page the bar is one "Menu" button that opens the top menus as
// a vertical list, each with its own menu beside it.

import type { CommandId } from "./commands.ts";
import { el, icon } from "./dom-kit.ts";
import type { MenuInput, ShownEntry, ShownItem, ShownMenu } from "./menus.ts";
import { parseLabel, shownMenuBar } from "./menus.ts";
import type { MenuKey, MenuKeyEvent, MenuKeyState, MenuOrientation } from "./menukeys.ts";
import {
  altOpensMenus,
  clampState,
  commandKeyShortcut,
  MENU_CLOSED,
  menuKey,
  menuKeyText,
  underlinedLabel,
} from "./menukeys.ts";
import { pagePlatform } from "./platform.ts";

/** What the menu bar needs from the page. */
export interface MenuBarDeps {
  /** The page's state for the menus; null until the page has it. */
  readonly input: () => MenuInput | null;
  /** Carries out a command (after the menus closed and the focus went back). */
  readonly run: (id: CommandId) => void;
  /** The status line's fly-by text for the item with the focus; null for none. */
  readonly flyBy: (text: string | null) => void;
  /** Where the focus goes when the element it came from is gone (the input line). */
  readonly fallbackFocus: () => void;
}

/** The keys the reducer takes by name. */
const MENU_KEYS: ReadonlySet<string> = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "Enter",
  " ",
  "Escape",
  "Tab",
]);

/** Below this width the bar is one "Menu" button (CSS pixels). */
export const NARROW_QUERY = "(max-width: 599.98px)";

/** A letter or digit from a key's place on the keyboard, for Alt with a mnemonic. */
export function mnemonicOf(code: string): string | null {
  const m = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(code);
  if (m === null) return null;
  return (m[1] ?? m[2] ?? "").toLowerCase();
}

interface EntryDom {
  readonly el: HTMLElement;
  readonly entry: ShownEntry;
  /** A submenu's popup and its items, by entry index (null for a separator). */
  readonly sub: { readonly popup: HTMLElement; readonly items: (EntryDom | null)[] } | null;
}

interface TopDom {
  readonly item: HTMLElement;
  readonly popup: HTMLElement;
  readonly entries: (EntryDom | null)[];
}

let made = 0;

/** A label's text with its mnemonic underlined (not on a Mac). */
function labelled(text: string, index: number): (Node | string)[] {
  const parts = underlinedLabel(text, index, pagePlatform());
  if (parts === null) return [text];
  return [parts[0], el("u", "mnemonic", parts[1]), parts[2]];
}

export class DomMenuBar {
  readonly element = el("div", "menu-bar");
  readonly #button = el("button", "menu-button");
  readonly #bar = el("div", "menubar");
  readonly #deps: MenuBarDeps;
  readonly #narrow: MediaQueryList;
  readonly #id = `menubar-${++made}`;
  #shown: ShownMenu[] = [];
  #key = "";
  #tops: TopDom[] = [];
  #state: MenuKeyState = MENU_CLOSED;
  /** Where the focus was before the bar took it. */
  #returnTo: Element | null = null;
  /** Set while the bar changes itself: focus leaving then is not the player's doing. */
  #applying = false;
  /** A press noted the focus before it moved; the click that follows keeps that. */
  #pressed = false;

  constructor(deps: MenuBarDeps) {
    this.#deps = deps;
    this.#narrow = matchMedia(NARROW_QUERY);
    this.#bar.id = this.#id;
    this.#button.type = "button";
    this.#button.id = `${this.#id}-button`;
    this.#button.setAttribute("aria-label", "Menu");
    this.#button.title = "Menu";
    this.#button.setAttribute("aria-haspopup", "menu");
    this.#button.setAttribute("aria-controls", this.#id);
    this.#button.setAttribute("aria-expanded", "false");
    this.#button.append(icon("menu-2"));
    this.element.append(this.#button, this.#bar);

    this.#bar.addEventListener("keydown", (e) => this.#onKey(e));
    this.#bar.addEventListener("focusout", (e) => {
      // The bar drawn afresh takes away the element that had the focus: not the player's doing.
      if (this.#applying || !(e.target instanceof Node && e.target.isConnected)) return;
      const to = e.relatedTarget;
      if (to instanceof Node && this.element.contains(to)) return;
      if (this.active) this.#dispatch({ type: "blur" });
    });
    // The focus before a press on the bar, to go back to.
    this.#bar.addEventListener("pointerdown", () => this.#press(), { capture: true });
    // A press anywhere else closes the menus.
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (!this.active) return;
        if (e.target instanceof Node && this.element.contains(e.target)) return;
        this.#dispatch({ type: "blur" });
      },
      { capture: true },
    );
    this.#button.addEventListener("pointerdown", () => this.#press());
    this.#button.addEventListener("click", () => this.#dispatch({ type: "f10" }));
    this.#button.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" || this.active) return;
      e.preventDefault();
      this.#remember();
      this.#dispatch({ type: "f10" });
    });
    this.#narrow.addEventListener("change", () => {
      this.#orient();
      this.#render(this.active);
    });
    this.#orient();
  }

  /** A menu is open, or the bar has the focus. */
  get active(): boolean {
    return this.#state.focused || this.#state.open;
  }

  /** The page's state changed: drawn afresh unless a menu is open. */
  refresh(): void {
    if (!this.#state.open) this.#rebuild();
  }

  /**
   * Alt with a key from the input line or the output; true when it opened a
   * menu. Never on a Mac, where Option with a letter or digit types a character.
   */
  altKey(code: string): boolean {
    if (!altOpensMenus(pagePlatform())) return false;
    const char = mnemonicOf(code);
    if (char === null) return false;
    return this.#dispatch({ type: "alt", char });
  }

  /** F10 from the input line or the output: the focus on the bar. */
  f10(): boolean {
    return this.#dispatch({ type: "f10" });
  }

  get #orientation(): MenuOrientation {
    return this.#narrow.matches ? "vertical" : "horizontal";
  }

  /** The bar's role for the page's width: a menubar, or the Menu button's vertical menu. */
  #orient(): void {
    const narrow = this.#narrow.matches;
    this.element.classList.toggle("narrow", narrow);
    this.#button.hidden = !narrow;
    if (narrow) {
      this.#bar.setAttribute("role", "menu");
      this.#bar.setAttribute("aria-orientation", "vertical");
      this.#bar.removeAttribute("aria-label");
      this.#bar.setAttribute("aria-labelledby", this.#button.id);
    } else {
      this.#bar.setAttribute("role", "menubar");
      this.#bar.setAttribute("aria-orientation", "horizontal");
      this.#bar.removeAttribute("aria-labelledby");
      this.#bar.setAttribute("aria-label", "Menu bar");
    }
  }

  /** A press on the bar or the Menu button, before its click. */
  #press(): void {
    this.#remember();
    this.#pressed = !this.active;
  }

  #remember(): void {
    if (this.active) return;
    const a = document.activeElement;
    this.#returnTo = a !== null && !this.element.contains(a) ? a : null;
  }

  #onKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    let ev: MenuKeyEvent | null = null;
    const bare = !e.altKey && !e.ctrlKey && !e.metaKey;
    if (e.key === "F10" && bare && !e.shiftKey) {
      ev = { type: "f10" };
    } else if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const char = mnemonicOf(e.code);
      if (char !== null) ev = { type: "alt", char };
    } else if (!bare) {
      return;
    } else if (MENU_KEYS.has(e.key)) {
      ev = { type: "key", key: e.key as MenuKey };
    } else if (e.key.length === 1) {
      ev = { type: "char", char: e.key };
    }
    if (ev === null) return;
    if (this.#dispatch(ev)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  /** Hands an event to the reducer and applies its answer; true when the event was the bar's. */
  #dispatch(ev: MenuKeyEvent): boolean {
    const was = this.active;
    // Drawn afresh as a menu opens, so its items' states are current.
    if (!this.#state.open) this.#rebuild();
    const r = menuKey(this.#state, ev, this.#shown, this.#orientation);
    // A press on the bar or the button noted where the focus was before it moved.
    if (!was && !this.#pressed) this.#remember();
    this.#pressed = false;
    this.#state = r.state;
    const now = this.active;
    this.#render(now && r.restoreFocus !== true);
    if (r.restoreFocus === true) this.#restore();
    else if (!now) this.#returnTo = null;
    if (r.run !== undefined) this.#deps.run(r.run);
    return r.handled;
  }

  #restore(): void {
    const to = this.#returnTo;
    this.#returnTo = null;
    if (to instanceof HTMLElement && to.isConnected && to !== document.body) {
      to.focus({ preventScroll: true });
      if (document.activeElement === to) return;
    }
    this.#deps.fallbackFocus();
  }

  /** The bar drawn from the page's state, if it changed. */
  #rebuild(): void {
    const input = this.#deps.input();
    if (input === null) return;
    const shown = shownMenuBar(input);
    const key = JSON.stringify(shown);
    if (key === this.#key) return;
    this.#key = key;
    this.#shown = shown;
    const hadFocus = this.#bar.contains(document.activeElement);
    this.#applying = true;
    this.#tops = shown.map((m, t) => this.#top(m, t));
    this.#bar.replaceChildren(
      ...this.#tops.map((t) => {
        const slot = el("div", "menubar-slot", t.item, t.popup);
        slot.setAttribute("role", "none");
        return slot;
      }),
    );
    this.#applying = false;
    this.#state = clampState(this.#state, shown);
    this.#render(hadFocus);
  }

  #top(m: ShownMenu, t: number): TopDom {
    const item = el("div", "menubar-top", ...labelled(m.text, parseLabel(m.label).index));
    // The name is the text without the mnemonic's mark, whatever a reader makes of the underline.
    item.setAttribute("aria-label", m.text);
    item.id = `${this.#id}-${t}`;
    item.setAttribute("role", "menuitem");
    item.setAttribute("aria-haspopup", "menu");
    item.setAttribute("aria-expanded", "false");
    item.tabIndex = -1;
    const popup = el("div", "menu-popup");
    popup.id = `${this.#id}-${t}-menu`;
    popup.setAttribute("role", "menu");
    popup.setAttribute("aria-labelledby", item.id);
    popup.hidden = true;
    item.setAttribute("aria-controls", popup.id);
    // A top menu opens as it is pressed, as Windows' do (the bar may be drawn
    // afresh before the press ends); a click with no press before it (assistive
    // technology clicks) opens it too.
    let pressed = false;
    item.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      pressed = true;
      this.#press();
      this.#dispatch({ type: "pointerTop", top: t });
    });
    item.addEventListener("click", () => {
      if (pressed) pressed = false;
      else this.#dispatch({ type: "pointerTop", top: t });
    });
    item.addEventListener("pointerenter", (e) => {
      if (e.pointerType === "mouse") this.#dispatch({ type: "hoverTop", top: t });
    });
    const entries = m.entries.map((e, i) => this.#entry(e, t, i, undefined));
    for (const d of entries) popup.append(d === null ? separator() : slotOf(d));
    return { item, popup, entries };
  }

  #entry(e: ShownEntry, t: number, i: number, sub: number | undefined): EntryDom | null {
    if (e.kind === "separator") return null;
    const node = el("div", "menu-item");
    node.tabIndex = -1;
    const check = el("span", "menu-check");
    const label = el("span", "menu-label", ...labelled(e.text, parseLabel(e.label).index));
    const accel = el("span", "menu-accel");
    const arrow = el("span", "menu-arrow");
    for (const s of [check, accel, arrow]) s.setAttribute("aria-hidden", "true");
    node.append(check, label, accel, arrow);
    node.setAttribute("aria-label", e.text);
    const at = sub === undefined ? { item: i } : { item: i, sub };
    node.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.#dispatch({ type: "pointerItem", ...at });
    });
    node.addEventListener("pointerenter", (ev) => {
      if (ev.pointerType === "mouse") this.#dispatch({ type: "hoverItem", ...at });
    });
    if (e.kind === "submenu") {
      node.setAttribute("role", "menuitem");
      node.setAttribute("aria-haspopup", "menu");
      node.setAttribute("aria-expanded", "false");
      arrow.append(icon("chevron-right"));
      const popup = el("div", "menu-popup submenu");
      popup.setAttribute("role", "menu");
      popup.hidden = true;
      node.id = `${this.#id}-${t}-${i}`;
      popup.id = `${node.id}-menu`;
      popup.setAttribute("aria-labelledby", node.id);
      node.setAttribute("aria-controls", popup.id);
      const items = e.entries.map((x, k) => this.#entry(x, t, i, k));
      for (const d of items) popup.append(d === null ? separator() : slotOf(d));
      return { el: node, entry: e, sub: { popup, items } };
    }
    this.#itemState(node, e, check, accel);
    return { el: node, entry: e, sub: null };
  }

  #itemState(node: HTMLElement, e: ShownItem, check: HTMLElement, accel: HTMLElement): void {
    node.dataset["command"] = e.command;
    if (e.checked === null) {
      node.setAttribute("role", "menuitem");
    } else {
      node.setAttribute("role", "menuitemcheckbox");
      node.setAttribute("aria-checked", String(e.checked));
      if (e.checked) check.append(icon("check"));
    }
    if (!e.enabled) {
      node.setAttribute("aria-disabled", "true");
      node.classList.add("disabled");
    }
    // The key as the platform has it: MUSHclient's on Windows and Linux, the Mac's on a Mac.
    const platform = pagePlatform();
    accel.textContent = menuKeyText(e.command, platform) ?? "";
    const shortcut = e.enabled ? commandKeyShortcut(e.command, platform) : null;
    if (shortcut !== null) node.setAttribute("aria-keyshortcuts", shortcut);
  }

  /** The state applied to the elements: which menus show, which entry is current, the focus. */
  #render(focus: boolean): void {
    const s = this.#state;
    this.#applying = true;
    const active = this.active;
    const narrow = this.#narrow.matches;
    this.#bar.classList.toggle("shown", !narrow || active);
    this.#button.setAttribute("aria-expanded", String(narrow && active));
    this.#tops.forEach((t, i) => {
      t.item.tabIndex = i === s.top ? 0 : -1;
      const isOpen = s.open && i === s.top;
      t.item.setAttribute("aria-expanded", String(isOpen));
      t.item.classList.toggle("open", isOpen);
      t.popup.hidden = !isOpen;
      t.entries.forEach((d, j) => {
        if (d === null) return;
        const current = isOpen && s.item === j;
        d.el.classList.toggle("current", current);
        if (d.sub === null) return;
        const subOpen = current && s.subOpen;
        d.el.setAttribute("aria-expanded", String(subOpen));
        d.sub.popup.hidden = !subOpen;
        d.sub.items.forEach((x, k) =>
          x?.el.classList.toggle("current", subOpen && s.subItem === k),
        );
      });
    });
    if (!narrow) this.#fit();
    const target = this.#target();
    if (focus && target !== null && document.activeElement !== target) {
      target.focus({ preventScroll: true });
    }
    this.#deps.flyBy(this.#flyBy());
    this.#applying = false;
  }

  /** A menu that would run past the right edge of the window opens to the left instead. */
  #fit(): void {
    for (const t of this.#tops) {
      for (const p of [t.popup, ...t.entries.map((d) => d?.sub?.popup ?? null)]) {
        if (p === null || p.hidden) continue;
        p.classList.remove("flip");
        if (p.getBoundingClientRect().right > document.documentElement.clientWidth) {
          p.classList.add("flip");
        }
      }
    }
  }

  /** The element that should have the focus now, or null when the bar should have none. */
  #target(): HTMLElement | null {
    const s = this.#state;
    if (!this.active) return null;
    const top = this.#tops[s.top];
    if (top === undefined) return null;
    if (!s.open || s.item === null) return top.item;
    const d = top.entries[s.item];
    if (d === null || d === undefined) return top.item;
    if (s.subOpen && s.subItem !== null && d.sub !== null) {
      return d.sub.items[s.subItem]?.el ?? d.el;
    }
    return d.el;
  }

  /** The status line's text for the current entry; null when no entry is current. */
  #flyBy(): string | null {
    const s = this.#state;
    if (!s.open || s.item === null) return null;
    const e = this.#shown[s.top]?.entries[s.item];
    if (e === undefined || e.kind === "separator") return null;
    if (e.kind === "submenu") {
      if (!s.subOpen || s.subItem === null) return "";
      const x = e.entries[s.subItem];
      return x !== undefined && x.kind === "item" ? x.status : "";
    }
    return e.status;
  }
}

function separator(): HTMLElement {
  const s = el("div", "menu-separator");
  s.setAttribute("role", "separator");
  return s;
}

/** An entry in its slot: a submenu's item with its popup beside it, or the item alone. */
function slotOf(d: EntryDom): HTMLElement {
  if (d.sub === null) return d.el;
  const slot = el("div", "menu-slot", d.el, d.sub.popup);
  slot.setAttribute("role", "none");
  return slot;
}
