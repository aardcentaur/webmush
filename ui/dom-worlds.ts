// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The worlds panel's DOM: the notice about the client's state, the list of
// worlds with what can be done to each (open, connect, download, delete with
// a question first), the new-world form, and import and download. The
// decisions are in worlds.ts, newworld.ts and files.ts; this file draws them
// and wires the buttons.
//
// The proxy's list of MUDs is fetched once when the panel is built, so the
// list can flag a world whose MUD this server does not offer; the form asks
// again if that first fetch failed.
//
// A client for one MUD shows no list, no new-world form, no deleting and no
// choice of MUD: it plays the one MUD it was built for with one world file,
// and the engine refuses those requests anyway. The code for them stays,
// working as before for a client that keeps any number of worlds, because a
// client with a different setup (one installed on the player's own machine,
// say) may want them again. What remains here is import and download.

import type { SingleClient } from "./client.ts";
import type { PageCore } from "./core.ts";
import { DomFiles } from "./dom-files.ts";
import { MessageLine } from "./dom-message.ts";
import type { Target } from "./newworld.ts";
import type { MessageTone } from "./notices.ts";
import { checkNewWorld, parseTargets } from "./newworld.ts";
import type { TargetChoice, WorldAction, WorldsInput } from "./worlds.ts";
import {
  banner,
  cannotDelete,
  deleteQuestion,
  panelWanted,
  sameFile,
  worldRows,
} from "./worlds.ts";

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

const ACTION_LABELS: Record<WorldAction, string> = {
  open: "Open",
  close: "Close",
  connect: "Connect",
  disconnect: "Disconnect",
  download: "Download",
  delete: "Delete…",
};

export interface WorldsPanelOptions {
  /** Where the proxy lists its targets; without one the page offers no new-world form. */
  readonly targetsUrl: URL | null;
  /** A client for one MUD: no list, no new world, no deleting. Null or absent: any number. */
  readonly single?: SingleClient | null;
  /** The player closed the panel. */
  readonly closed?: () => void;
}

export class DomWorlds {
  readonly banner = el("div", "banner");
  readonly panel = el("section", "worlds-panel");
  readonly files: DomFiles;
  readonly #list = el("ul", "world-list");
  readonly #heading = el("h2", "");
  readonly #message = new MessageLine("worlds-message");
  readonly #confirm = el("div", "confirm-delete");
  readonly #tools = el("div", "worlds-tools");
  readonly #newButton: HTMLButtonElement;
  readonly #form = el("form", "new-world");
  readonly #name = el("input", "new-world-name");
  readonly #target = el("select", "new-world-target");
  readonly #nameProblem = el("p", "problem");
  readonly #targetProblem = el("p", "problem");
  readonly #formMessage = el("p", "form-message");
  readonly #core: PageCore;
  readonly #options: WorldsPanelOptions;
  #targets: Target[] | null = null;
  #targetsProblem: string | null = null;
  #loadingTargets: Promise<void> | null = null;
  #making = false;
  /** Worlds whose MUD chooser is open (by file name), and those the player closed. */
  readonly #choosing = new Set<string>();
  readonly #declined = new Set<string>();

  constructor(core: PageCore, options: WorldsPanelOptions) {
    this.#core = core;
    this.#options = options;
    this.banner.hidden = true;
    this.banner.setAttribute("role", "status");
    // Shown when `panelWanted` says so, or when the player asks for it.
    this.panel.hidden = true;
    this.#confirm.hidden = true;
    this.#confirm.setAttribute("role", "alertdialog");
    this.files = new DomFiles(
      core,
      (t, tone, detail) => this.say(t, tone, detail),
      () => void this.#refresh(),
    );
    this.#newButton = button("New world…", "new-world-button", () => this.openForm());
    this.#newButton.hidden = !this.#canMake;
    this.#tools.append(
      this.#newButton,
      button("Import…", "import-button", () => this.files.pick()),
      button("Choose a folder…", "import-folder-button", () => this.files.pickFolder()),
      button("Download everything", "export-all", () => void this.files.downloadEverything()),
      this.files.input,
      this.files.folderInput,
    );
    this.#form.hidden = true;
    this.#name.id = "new-world-name";
    this.#name.autocomplete = "off";
    this.#name.spellcheck = false;
    this.#name.maxLength = 200;
    this.#target.id = "new-world-target";
    const make = el("button", "make", "Make the world");
    make.type = "submit";
    this.#form.append(
      el("h3", "", "New world"),
      label("Name", this.#name),
      this.#nameProblem,
      label("MUD", this.#target),
      this.#targetProblem,
      el(
        "p",
        "note",
        "The server decides which MUDs you can reach. No password is saved; you type it " +
          "when the MUD asks.",
      ),
      this.#formMessage,
      el(
        "div",
        "form-buttons",
        make,
        button("Cancel", "cancel", () => this.closeForm()),
      ),
    );
    this.#form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.#submit();
    });
    this.#form.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.closeForm();
    });
    const single = options.single ?? null;
    this.#list.hidden = single !== null;
    this.#heading.textContent = single === null ? "Your worlds" : `${single.title}: files`;
    const close = button("Close", "worlds-close", () => {
      this.panel.hidden = true;
      options.closed?.();
    });
    this.panel.append(
      el("div", "worlds-head", this.#heading, close),
      this.#list,
      this.#confirm,
      this.#message.element,
      this.#tools,
      el(
        "p",
        "note drop-note",
        "You can also drop world files, folders or a zip here to import them. A folder keeps " +
          "its folders; the plan shows where each file would go.",
      ),
      this.#form,
      this.files.section,
    );
    this.files.acceptDrops(this.panel);
    if (this.#canMake) void this.#loadTargets();
  }

  /**
   * Whether the page offers to make worlds: it knows the server's MUDs and
   * keeps any number of worlds (by the core's view of the settings, which
   * becomes the engine's own once it is ready).
   */
  get #canMake(): boolean {
    return this.#options.targetsUrl !== null && this.#core.view.client.mode !== "single";
  }

  /** Whether the panel is to be shown now without being asked for (`panelWanted`). */
  get wanted(): boolean {
    return panelWanted(this.#input());
  }

  get formOpen(): boolean {
    return !this.#form.hidden || !this.files.section.hidden || !this.#confirm.hidden;
  }

  /** A sentence in the panel's message line (empty to clear it). */
  say(text: string, tone: MessageTone = "done", detail: string | null = null): void {
    this.#message.say(text, tone, detail);
  }

  #input(): WorldsInput {
    const v = this.#core.view;
    return {
      phase: v.phase,
      failure: v.failure,
      failureReason: v.failureReason,
      worlds: v.worlds,
      targets: this.#targets,
      world: v.world,
      worldText: v.worldText,
      connection: v.connection,
      restarting: v.restarting,
      restarted: v.restarted,
      canMake: this.#canMake,
      opening: v.opening,
      single:
        v.client.mode === "single"
          ? {
              title: v.client.title,
              world:
                v.clientWorld === null ? v.client.world : decodeFile(v.clientWorld.world, false),
              exists: v.clientWorld?.exists ?? true,
            }
          : null,
    };
  }

  render(): void {
    const input = this.#input();
    // The engine's reading of the settings wins over the page's: drawn again if they differ.
    this.#list.hidden = input.single !== null && input.single !== undefined;
    // The button to make a world follows the settings too: they may arrive after it was built.
    this.#newButton.hidden = !this.#canMake || !this.#form.hidden;
    if (!this.#canMake && !this.#form.hidden) this.closeForm();
    this.#heading.textContent =
      input.single === null || input.single === undefined
        ? "Your worlds"
        : `${input.single.title}: files`;
    const b = banner(input);
    this.banner.hidden = b === null;
    if (b !== null) {
      this.banner.className = `banner ${b.tone} ${b.id}`;
      const parts: (Node | string)[] = [el("span", "banner-text", b.text)];
      if (b.action === "reload") parts.push(button("Reload", "reload", () => location.reload()));
      if (b.action === "connect") {
        parts.push(button("Connect", "reconnect", () => this.#core.connect()));
      }
      if (b.action === "dismiss") {
        parts.push(button("Dismiss", "dismiss", () => this.#core.dismissRestarted()));
      }
      if (b.action === "new-world") parts.push(button("New world…", "", () => this.openForm()));
      if (b.action === "import") {
        parts.push(button("Import…", "import-world-file", () => this.files.pick()));
      }
      this.banner.replaceChildren(...parts);
    }
    const rows = input.single === null || input.single === undefined ? worldRows(input) : [];
    this.#list.replaceChildren(
      ...rows.map((r) => {
        const li = el(
          "li",
          `world${r.current ? " current" : ""}${r.targetProblem === null ? "" : " unreachable"}`,
          el("span", "world-name", r.name),
          el("span", "world-mud", r.mud),
          el("span", "world-state", r.state),
        );
        const actions = el("span", "world-actions");
        for (const a of r.actions) {
          actions.append(
            button(ACTION_LABELS[a], `world-${a}`, () => this.#act(a, r.file, r.name)),
          );
        }
        if (r.unavailable !== null) actions.append(el("span", "unavailable", r.unavailable));
        const manage = el("span", "world-manage");
        for (const a of r.manage) {
          manage.append(button(ACTION_LABELS[a], `world-${a}`, () => this.#act(a, r.file, r.name)));
        }
        const key = decodeFile(r.file);
        if (r.choice !== null) {
          manage.prepend(
            button("Choose MUD…", "world-choose", () => {
              this.#choosing.add(key);
              this.render();
            }),
          );
        }
        li.append(actions, manage);
        if (r.targetProblem !== null) li.append(el("p", "world-problem", r.targetProblem));
        if (r.address !== null) li.append(el("p", "note world-address", r.address));
        const open =
          r.choice !== null &&
          (this.#choosing.has(key) || (r.choice.atOnce && !this.#declined.has(key)));
        if (open && r.choice !== null) li.append(this.#chooser(r.file, r.name, r.choice));
        return li;
      }),
    );
    const ready = input.phase === "ready";
    for (const b of this.#tools.querySelectorAll("button")) b.disabled = !ready;
  }

  /** The MUD chooser of one world: the server's MUDs, Save and Cancel. */
  #chooser(file: Uint8Array, name: string, choice: TargetChoice): HTMLElement {
    const key = decodeFile(file);
    const select = el("select", "world-target-choice");
    const none = el("option", "", "Choose…");
    none.value = "";
    select.append(
      none,
      ...choice.targets.map((t) => {
        const o = el("option", "", t.title === t.name ? t.name : `${t.title} (${t.name})`);
        o.value = t.name;
        return o;
      }),
    );
    select.value = choice.preselect;
    select.setAttribute("aria-label", `The MUD “${name}” connects to`);
    const said = el("span", "world-choose-said");
    const save = button("Save", "world-choose-save", () => {
      if (select.value === "") {
        said.textContent = "Choose one of the MUDs first.";
        return;
      }
      save.disabled = true;
      said.textContent = "Saving…";
      void this.#core.chooseTarget(file, select.value).then((problem) => {
        save.disabled = false;
        if (problem !== null) {
          said.textContent = `Not saved: ${problem}.`;
          return;
        }
        this.#choosing.delete(key);
        this.#declined.delete(key);
        // The list shows the world's new MUD beside it.
        this.say("");
        this.render();
      });
    });
    return el(
      "div",
      "world-chooser",
      el(
        "p",
        "",
        choice.atOnce && !this.#choosing.has(key)
          ? `This server does not offer the MUD this world names. Connect it to:`
          : "Connect this world to:",
      ),
      select,
      save,
      button("Cancel", "world-choose-cancel", () => {
        this.#choosing.delete(key);
        this.#declined.add(key);
        this.render();
      }),
      said,
    );
  }

  #act(action: WorldAction, file: Uint8Array, name: string): void {
    const c = this.#core;
    switch (action) {
      case "open":
        c.chooseWorld(file);
        break;
      case "close":
        c.closeWorld();
        break;
      case "connect":
        c.connect();
        break;
      case "disconnect":
        c.disconnect();
        break;
      case "download":
        void this.files.downloadWorld(file, name);
        break;
      case "delete":
        this.#askDelete(file, name);
        break;
    }
  }

  #askDelete(file: Uint8Array, name: string): void {
    const why = cannotDelete(this.#input(), file);
    if (why !== null) {
      this.say(why, "problem");
      return;
    }
    this.say("");
    const keep = button("Keep it", "keep-world", () => close());
    const close = (): void => {
      this.#confirm.hidden = true;
      this.#confirm.replaceChildren();
    };
    this.#confirm.replaceChildren(
      el("p", "", deleteQuestion(name)),
      el(
        "div",
        "form-buttons",
        button(`Delete “${name}”`, "delete-world", () => {
          close();
          void this.#delete(file, name);
        }),
        keep,
      ),
    );
    this.#confirm.onkeydown = (e) => {
      if (e.key === "Escape") close();
    };
    this.#confirm.hidden = false;
    // The safe answer is the default, as in MUSHclient's own questions.
    keep.focus();
  }

  async #delete(file: Uint8Array, name: string): Promise<void> {
    this.say(`Deleting “${name}”…`, "working");
    const problem = await this.#core.deleteWorld(file);
    const still = this.#core.view.worlds.some((w) => sameFile(w.file, file));
    if (problem !== null) this.say(`“${name}” was not deleted: ${problem}.`, "problem");
    else if (still) this.say(`“${name}” was deleted, but is still listed.`, "problem");
    else this.say("");
  }

  async #refresh(): Promise<void> {
    await this.#core.refreshClientWorld();
    const problem = await this.#core.refreshWorlds();
    if (problem !== null) {
      this.say(`The list of worlds could not be read again: ${problem}.`, "problem");
    }
  }

  openForm(): void {
    if (!this.#canMake) return;
    this.panel.hidden = false;
    this.#form.hidden = false;
    this.#newButton.hidden = true;
    this.#nameProblem.textContent = "";
    this.#targetProblem.textContent = "";
    this.#formMessage.textContent = "";
    this.#name.focus();
    if (this.#targets === null && this.#loadingTargets === null) void this.#loadTargets();
    this.#fillTargets();
  }

  closeForm(): void {
    this.#form.hidden = true;
    this.#newButton.hidden = !this.#canMake;
    this.#form.reset();
    this.#fillTargets();
  }

  #loadTargets(): Promise<void> {
    const load = async (): Promise<void> => {
      const url = this.#options.targetsUrl;
      let result: Target[] | string;
      if (url === null) result = "This page does not know where to ask for the list of MUDs.";
      else {
        try {
          const response = await fetch(url, { cache: "no-store" });
          result = response.ok
            ? parseTargets(await response.json())
            : `The server did not give its list of MUDs (status ${response.status}).`;
        } catch (e) {
          result = `The list of MUDs could not be fetched: ${e instanceof Error ? e.message : e}`;
        }
      }
      if (typeof result === "string") this.#targetsProblem = result;
      else {
        this.#targets = result;
        this.#targetsProblem = null;
      }
    };
    this.#targetsProblem = null;
    this.#fillTargets();
    this.#loadingTargets = load().finally(() => {
      this.#loadingTargets = null;
      this.#fillTargets();
      this.render();
    });
    return this.#loadingTargets;
  }

  /** The form's list of MUDs as things stand: asking, failed with a retry, or the list. */
  #fillTargets(): void {
    const targets = this.#targets;
    if (targets === null) {
      this.#target.disabled = true;
      if (this.#targetsProblem === null) {
        this.#target.replaceChildren(el("option", "", "Asking the server…"));
        return;
      }
      this.#target.replaceChildren(el("option", "", "No list"));
      this.#targetProblem.replaceChildren(
        `${this.#targetsProblem} `,
        button("Try again", "retry", () => void this.#loadTargets()),
      );
      return;
    }
    if (this.#target.options.length === targets.length + 1 && !this.#target.disabled) return;
    this.#target.disabled = false;
    const choose = el("option", "", targets.length === 0 ? "The server offers no MUDs" : "Choose…");
    choose.value = "";
    this.#target.replaceChildren(
      choose,
      ...targets.map((t) => {
        const o = el("option", "", t.title === t.name ? t.name : `${t.title} (${t.name})`);
        o.value = t.name;
        return o;
      }),
    );
    if (targets.length === 1 && targets[0] !== undefined) this.#target.value = targets[0].name;
    this.#targetProblem.textContent = "";
  }

  async #submit(): Promise<void> {
    if (this.#targets === null || this.#making) return;
    const check = checkNewWorld(
      { name: this.#name.value, target: this.#target.value },
      this.#targets,
      this.#core.view.worlds.map((w) => w.name),
    );
    this.#nameProblem.textContent = "";
    this.#targetProblem.textContent = "";
    this.#formMessage.textContent = "";
    if (!check.ok) {
      for (const p of check.problems) {
        (p.field === "name" ? this.#nameProblem : this.#targetProblem).textContent = p.text;
      }
      (check.problems[0]?.field === "target" ? this.#target : this.#name).focus();
      return;
    }
    this.#making = true;
    this.#formMessage.textContent = "Making the world…";
    try {
      const problem = await this.#core.makeWorld(check.name, check.target);
      if (problem !== null) {
        this.#formMessage.textContent = `The world was not made: ${problem}.`;
        return;
      }
    } finally {
      this.#making = false;
    }
    this.closeForm();
    this.say("");
  }
}

/** A world's file as a key for the page's own bookkeeping (lower case), or as shown. */
function decodeFile(file: Uint8Array, key = true): string {
  const s = String.fromCharCode(...file);
  return key ? s.toLowerCase() : s;
}

function label(text: string, control: HTMLInputElement | HTMLSelectElement): HTMLLabelElement {
  const l = el("label", "field", el("span", "", text), control);
  l.htmlFor = control.id;
  return l;
}
