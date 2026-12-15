// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The World panel: the open world's settings, reached through MUSHclient's
// tree of configuration pages (configtree.ts), with the item lists, macros
// and variables at their places in it, then Plugins and the panel's own page
// of options. It sits beside the output, which narrows while it is open, so
// it never covers text the player is reading; it opens only when the player
// asks, and Escape or Close shuts it. Most pages save each edit as it is
// made; a page that waits for its Save button marks itself in the tree while
// it holds unsaved edits, and closing the panel then asks first.

import type { PageCore } from "./core.ts";
import type { PanelPage, PanelSection } from "./commandrun.ts";
import { closeQuestion, CommitQueue, ConfigEdits, FieldDrafts, pageEdited } from "./configform.ts";
import { CONFIG_PAGES, type ConfigPageId, ITEM_PAGE_SWITCHES } from "./configpages.ts";
import {
  openFor,
  pageKey,
  rowLabel,
  rowMark,
  stopRow,
  treeKey,
  type TreeRow,
  treeRows,
} from "./configtree.ts";
import { DomConfigForm, DomSwitches } from "./dom-configform.ts";
import { askModal, button, el } from "./dom-kit.ts";
import { DomInfoPage } from "./dom-infopage.ts";
import { DomColourPage } from "./dom-colourpage.ts";
import { DomItems } from "./dom-items.ts";
import { DomMacros } from "./dom-macros.ts";
import { DomPlugins } from "./dom-plugins.ts";
import { DomPageSettings } from "./dom-pagesettings.ts";
import { keyText, reachability, SEND_TO_WORDS } from "./keys.ts";
import { pagePlatform } from "./platform.ts";
import { decodeBytes } from "./text.ts";
import { replyProblem } from "./requests.ts";
import { storageLine } from "./space.ts";

const isConfigPage = (p: PanelPage): p is ConfigPageId => CONFIG_PAGES.some((c) => c.id === p);

export class DomWorldPanel {
  readonly element = el("aside", "world-panel");
  readonly #core: PageCore;
  readonly #tree = el("ul", "config-tree");
  readonly #body = el("div", "world-panel-body");
  readonly #closed = el("p", "note");
  readonly #items = new Map<PanelSection, DomItems>();
  readonly #plugins: DomPlugins;
  readonly #macros: DomMacros;
  readonly #info: DomInfoPage;
  readonly #ansiColours: DomColourPage;
  readonly #customColours: DomColourPage;
  readonly #options = el("section", "options-section");
  readonly #keys = el("div", "accelerator-list");
  readonly #form: DomConfigForm;
  readonly #edits = new ConfigEdits();
  readonly #drafts = new FieldDrafts();
  readonly #queue = new CommitQueue();
  /** The page's own settings for this browser (not the world's): dots while echo is off, keeping awake. */
  readonly settings = new DomPageSettings();
  /** The plugins' names were asked for to name the plugins that bound keys. */
  #namesAsked = false;
  readonly #onClose: () => void;
  readonly #onOpen: () => void;
  #page: PanelPage = "trigger";
  /** Groups the player closed in the tree. */
  #collapsed = new Set<string>();
  /** The row holding the tree's Tab stop. */
  #focusKey: string | null = null;
  readonly #rowElements = new Map<string, HTMLElement>();

  /**
   * `onClose` runs when the panel shuts (to give the input line the focus
   * back); `onOpen` as it opens (to close what shares its place).
   */
  constructor(core: PageCore, onClose: () => void, onOpen: () => void = () => {}) {
    this.#core = core;
    this.#onClose = onClose;
    this.#onOpen = onOpen;
    this.element.hidden = true;
    this.element.setAttribute("aria-label", "World");
    for (const s of ["trigger", "alias", "timer"] as const) {
      this.#items.set(
        s,
        new DomItems(core, s, new DomSwitches(core, this.#queue, ITEM_PAGE_SWITCHES[s], s)),
      );
    }
    this.#items.set("variable", new DomItems(core, "variable"));
    this.#plugins = new DomPlugins(core);
    this.#macros = new DomMacros(core);
    this.#info = new DomInfoPage(core);
    this.#ansiColours = new DomColourPage(core, this.#queue, "ansi");
    this.#customColours = new DomColourPage(core, this.#queue, "custom");
    this.#form = new DomConfigForm({
      core,
      edits: this.#edits,
      drafts: this.#drafts,
      queue: this.#queue,
      editsChanged: () => this.#drawTree(),
    });
    this.#closed.textContent =
      "Open a world to see its settings, triggers, aliases, timers, " + "variables and plugins.";
    this.#tree.setAttribute("role", "tree");
    this.#tree.setAttribute("aria-label", "Pages");
    this.#tree.addEventListener("click", (e) => this.#clicked(e));
    this.#tree.addEventListener("keydown", (e) => this.#key(e));
    this.element.append(
      el(
        "header",
        "world-panel-head",
        el("h2", "", "World"),
        button("Close", "world-panel-close", () => void this.requestClose()),
      ),
      el("div", "world-panel-main", el("nav", "world-panel-nav", this.#tree), this.#body),
    );
    this.element.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        void this.requestClose();
      }
    });
    this.#drawTree();
  }

  get isOpen(): boolean {
    return !this.element.hidden;
  }

  // --- the tree ---------------------------------------------------------------------------

  /** The pages that wait for their Save button and hold unsaved edits. */
  #unsaved(): ConfigPageId[] {
    const current = this.#core.view.worldOptions;
    if (current === null) return [];
    return CONFIG_PAGES.filter(
      (p) =>
        p.commit === "button" &&
        pageEdited(p, current, this.#edits.of(p.id), this.#core.view.encoding),
    ).map((p) => p.id);
  }

  #rows(): TreeRow[] {
    return treeRows(this.#collapsed);
  }

  #drawTree(): void {
    const hadFocus = this.#tree.contains(document.activeElement);
    const rows = this.#rows();
    const unsaved = new Set<string>(this.#unsaved());
    this.#rowElements.clear();
    const items = (parent: string | null): HTMLElement[] =>
      rows
        .filter((r) => r.parent === parent)
        .map((r) => {
          const changed = r.page !== null && unsaved.has(r.page);
          const item = el("li", `config-tree-item ${r.kind}${r.disabled ? " disabled" : ""}`);
          item.setAttribute("role", "treeitem");
          item.setAttribute("aria-level", String(r.level));
          item.setAttribute("aria-setsize", String(r.setSize));
          item.setAttribute("aria-posinset", String(r.position));
          item.setAttribute("aria-label", rowLabel(r, changed));
          item.dataset["key"] = r.key;
          item.tabIndex = -1;
          const line = el("div", "config-tree-line");
          line.style.paddingInlineStart = `${(r.level - 1) * 1.1 + 0.25}em`;
          const twisty = el(
            "span",
            "config-tree-twisty",
            r.kind === "group" ? (r.expanded ? "▾" : "▸") : "",
          );
          twisty.setAttribute("aria-hidden", "true");
          line.append(twisty, el("span", "config-tree-name", r.name));
          if (changed) line.append(el("span", "config-tree-mark", rowMark(true)));
          item.append(line);
          if (r.kind === "group") {
            item.setAttribute("aria-expanded", String(r.expanded === true));
            if (r.expanded === true) {
              const group = el("ul", "config-tree-group", ...items(r.key));
              group.setAttribute("role", "group");
              item.append(group);
            }
          } else {
            item.setAttribute("aria-selected", String(r.page !== null && r.page === this.#page));
            if (r.disabled) {
              item.setAttribute("aria-disabled", "true");
              // The reason is the row's description, and written out for the pointer's tooltip.
              const why = el("span", "visually-hidden", r.reason ?? "");
              why.id = `config-tree-why-${r.position}-${r.level}-${r.name.replace(/\W/g, "")}`;
              item.append(why);
              item.setAttribute("aria-describedby", why.id);
              item.title = r.reason ?? "";
            }
          }
          this.#rowElements.set(r.key, item);
          return item;
        });
    this.#tree.replaceChildren(...items(null));
    const stop = stopRow(rows, this.#focusKey ?? pageKey(this.#page));
    for (const [key, item] of this.#rowElements) item.tabIndex = key === stop ? 0 : -1;
    if (hadFocus) this.#focusRow(stop);
  }

  #focusRow(key: string | null): void {
    if (key === null) return;
    this.#focusKey = key;
    for (const [k, item] of this.#rowElements) item.tabIndex = k === key ? 0 : -1;
    const item = this.#rowElements.get(key);
    item?.focus();
    item?.scrollIntoView({ block: "nearest" });
  }

  #toggle(key: string): void {
    if (this.#collapsed.has(key)) this.#collapsed.delete(key);
    else this.#collapsed.add(key);
    this.#focusKey = key;
    this.#drawTree();
    this.#focusRow(key);
  }

  #clicked(e: MouseEvent): void {
    const item =
      e.target instanceof Element ? e.target.closest<HTMLElement>("[role=treeitem]") : null;
    const key = item?.dataset["key"];
    const row = this.#rows().find((r) => r.key === key);
    if (row === undefined) return;
    e.stopPropagation();
    if (row.kind === "group") this.#toggle(row.key);
    else if (row.page !== null) void this.open(row.page);
    else this.#focusRow(row.key);
  }

  #key(e: KeyboardEvent): void {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const rows = this.#rows();
    const move = treeKey(rows, stopRow(rows, this.#focusKey ?? pageKey(this.#page)), e.key);
    if (move === null) return;
    e.preventDefault();
    e.stopPropagation();
    const row = rows.find((r) => r.key === move.focus);
    if (move.action === "toggle") this.#toggle(move.focus);
    else if (move.action === "open" && row !== undefined && row.page !== null) {
      void this.open(row.page);
    } else this.#focusRow(move.focus);
  }

  // --- opening and closing ----------------------------------------------------------------

  /**
   * Opens the panel at a page (the last one shown when none is named), with
   * the keyboard on its row in the tree.
   */
  open(page: PanelPage = this.#page): Promise<void> {
    this.#page = page;
    this.#collapsed = openFor(this.#collapsed, page);
    this.#focusKey = pageKey(page);
    this.#onOpen();
    this.element.hidden = false;
    this.#drawTree();
    this.#focusRow(pageKey(page));
    return this.#showPage();
  }

  /** Opens Plugins with the world file's warnings shown. */
  async openWorldWarnings(): Promise<void> {
    await this.open("plugins");
    this.#plugins.showWorldWarnings();
  }

  /**
   * The player closes the panel (Close, Escape): with unsaved edits on a
   * page that waits for its Save button, asks first whether to save them,
   * discard them, or stay.
   */
  async requestClose(): Promise<void> {
    const unsaved = this.#unsaved();
    if (unsaved.length > 0) {
      const names = unsaved.map((id) => CONFIG_PAGES.find((p) => p.id === id)?.name ?? id);
      const answer = await askModal("World", closeQuestion(names), [
        { label: "Save", value: "save" },
        { label: "Discard", value: "discard" },
        { label: "Stay", value: "stay" },
      ]);
      if (answer === "save") {
        for (const id of unsaved) {
          await this.open(id);
          if ((await this.#form.save()) === "stopped") return;
        }
      } else if (answer === "discard") {
        this.#edits.clearAll();
        this.#drawTree();
      } else {
        this.#focusRow(this.#focusKey ?? pageKey(this.#page));
        return;
      }
    }
    this.close();
  }

  /**
   * Closes the panel; `giveBack` false when another panel takes its place
   * and the focus. Unsaved edits are kept for when it opens again.
   */
  close(giveBack = true): void {
    if (this.element.hidden) return;
    this.element.hidden = true;
    if (giveBack) this.#onClose();
  }

  toggle(): void {
    if (this.isOpen) void this.requestClose();
    else void this.open();
  }

  /** The world opened or closed: edits not saved go with it, and the page is drawn again. */
  worldChanged(): void {
    if (this.#core.view.world.state !== "open") {
      this.#edits.clearAll();
      this.#drafts.clear();
    }
    this.#drawTree();
    if (this.isOpen) void this.#showPage();
  }

  /** The world's options changed (a save, a re-read): what shows them follows. */
  optionsChanged(): void {
    for (const items of this.#items.values()) items.switches?.refresh();
    if (this.isOpen && isConfigPage(this.#page)) this.#form.refresh();
    this.#ansiColours.optionsChanged();
    this.#drawTree();
  }

  async #showPage(): Promise<void> {
    const p = this.#page;
    if (this.#core.view.world.state !== "open" && p !== "options") {
      this.#body.replaceChildren(this.#closed);
      return;
    }
    if (isConfigPage(p)) {
      const page = CONFIG_PAGES.find((c) => c.id === p);
      if (page === undefined) return;
      this.#body.replaceChildren(this.#form.element);
      await this.#form.show(page);
      return;
    }
    if (p === "macro") {
      this.#body.replaceChildren(this.#macros.element);
      await this.#macros.refresh();
      return;
    }
    if (p === "info") {
      // Read again each time it is shown, as MUSHclient's page reads them as it opens.
      this.#body.replaceChildren(this.#info.element);
      await this.#info.show();
      return;
    }
    if (p === "ansiColour" || p === "customColour") {
      // Read again each time it is shown: scripts change the colours unannounced.
      const page = p === "ansiColour" ? this.#ansiColours : this.#customColours;
      this.#body.replaceChildren(page.element);
      await page.show();
      return;
    }
    if (p === "plugins") {
      this.#body.replaceChildren(this.#plugins.element);
      await this.#plugins.refresh();
      return;
    }
    if (p === "options") {
      await this.#showOptions();
      return;
    }
    const items = this.#items.get(p);
    if (items === undefined) return;
    this.#body.replaceChildren(items.element);
    // The switches above the list show the engine's values as they are now.
    if (items.switches !== null) await this.#core.loadWorldOptions();
    await items.refresh();
  }

  // --- the page of options ----------------------------------------------------------------

  /**
   * The keys scripts bound (`Accelerator`, `AcceleratorTo`), with what each
   * does, which plugin bound it, and a note on any a browser cannot send.
   */
  acceleratorsChanged(): void {
    const v = this.#core.view;
    const bound = v.accelerators;
    if (bound.length === 0) {
      this.#keys.replaceChildren(el("p", "note", "No script has bound a key."));
      return;
    }
    const names = new Map([...this.#pluginNames].map(([id, n]) => [id.toLowerCase(), n] as const));
    // A plugin not yet in the plugins list: read the list once, then draw again.
    const unknown = bound.some((a) => a.plugin !== null && !names.has(a.plugin.toLowerCase()));
    if (unknown && !this.#namesAsked && v.world.state === "open") {
      this.#namesAsked = true;
      void this.#plugins.refresh().then(() => this.acceleratorsChanged());
    } else if (!unknown) this.#namesAsked = false;
    const platform = pagePlatform();
    const rows = bound.map((a) => {
      const why = reachability(a.key, platform);
      return el(
        "tr",
        why === null ? "" : "unreachable",
        el("td", "key", keyText(a.key, platform)),
        el("td", "", decodeBytes(a.send, v.encoding)),
        el("td", "", SEND_TO_WORDS[a.sendTo] ?? String(a.sendTo)),
        el("td", "", a.plugin === null ? "the world" : (names.get(a.plugin) ?? a.plugin)),
        el("td", "note", why === null ? "" : `Cannot be pressed here: ${why}.`),
      );
    });
    this.#keys.replaceChildren(
      el(
        "table",
        "accelerators",
        el(
          "thead",
          "",
          el("tr", "", ...["Key", "Sends", "To", "Bound by", ""].map((h) => el("th", "", h))),
        ),
        el("tbody", "", ...rows),
      ),
      el("p", "note", "These keys work while the output or the command line has the focus."),
    );
  }

  /** Plugin names by id, as the plugins section last read them. */
  get #pluginNames(): ReadonlyMap<string, string> {
    return this.#plugins.names;
  }

  async #showOptions(): Promise<void> {
    const storage = el("p", "storage", "Asking how much storage is used…");
    this.acceleratorsChanged();
    this.#options.replaceChildren(
      el("h3", "", "Scripts"),
      el(
        "p",
        "note",
        "A bar offers to stop a script that has kept the page waiting for over a second. If it has " +
          `not appeared, these stop the script now (${keyText(
            "Ctrl+.",
            pagePlatform(),
          )} does too).`,
      ),
      el(
        "div",
        "stop-controls",
        button("Stop the script", "options-stop", () => this.#core.stop(false)),
        button("Stop and disable what started it", "options-stop-disable", () =>
          this.#core.stop(true),
        ),
      ),
      el("h3", "", "Keys bound by scripts"),
      this.#keys,
      el("h3", "", "Storage"),
      storage,
      this.settings.element,
    );
    this.#body.replaceChildren(this.#options);
    const u = await this.#core.requests.request<"storageUsage">({ op: "storageUsage" });
    storage.textContent = storageLine(
      u.outcome === "ok" ? { ok: u.result } : { problem: replyProblem(u) },
    );
  }
}
