// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The ANSI Colour and Custom Colour pages in the World panel, laid out as
// MUSHclient lays them out: a swatch for each colour, which opens the
// browser's own colour control and saves the colour chosen at once; the
// custom colours' names in text fields, saved when the player leaves one or
// presses Enter; MUSHclient's buttons, which ask its questions first where
// it asks them (colourpages.ts holds the rules); and on the ANSI page
// Load... and Save... of a colours file through the file dialog the Browse
// buttons use. The colours are read from the engine each time a page is
// shown. Nothing is said after a change the page shows; a refusal, or a
// world that could not be saved, is said.

import type { ColourChange, ColourNameChange, WorldColours } from "../protocol/requests.ts";
import {
  adjustInput,
  adjustOutput,
  ANSI_CAPTION,
  ANSI_COLUMN,
  ANSI_ROW_LABELS,
  ANSI_SWITCHES,
  ANSI_UNDER_BOLD,
  ANSI_UNDER_NORMAL,
  BOX_TITLE,
  BUTTONS,
  type ColourButton,
  colourChanges,
  type ColourFileButton,
  colourSet,
  coloursFileDialog,
  coloursFileStart,
  type ColourTable,
  CUSTOM_CAPTION,
  CUSTOM_COLUMN,
  FILE_BUTTONS,
  messageBoxes,
  NAME_MAX,
  nameEdit,
  nameFieldName,
  swatchChange,
  swatchName,
  swatchText,
  swatchTextColour,
  WORDS,
} from "./colourpages.ts";
import type { CommitQueue } from "./configform.ts";
import { savedWords } from "./configform.ts";
import type { PageCore } from "./core.ts";
import { DomSwitches } from "./dom-configform.ts";
import { askModal, button, el } from "./dom-kit.ts";
import { chooseFile } from "./dom-filechooser.ts";
import { MessageLine } from "./dom-message.ts";
import { INSTALL_FOLDER } from "./installpath.ts";
import { replaceQuestion } from "./logsession.ts";
import { replyProblem } from "./requests.ts";
import { cssToRgb, decodeBytes, encodeText, rgbToCss } from "./text.ts";

/** The colours file last chosen, whose folder the next dialog starts in. */
let lastColoursFile: string | null = null;

/** Where the dialog starts the first time: the worlds folder. */
const FIRST_FOLDER = `${INSTALL_FOLDER}worlds\\`;

/** A swatch on the page: shows one colour of the world's. */
interface Swatch {
  readonly element: HTMLElement;
  set(rgb: number): void;
}

export class DomColourPage {
  readonly element: HTMLElement;
  readonly #core: PageCore;
  readonly #queue: CommitQueue;
  readonly #which: "ansi" | "custom";
  readonly #message = new MessageLine("config-message");
  /** The colours as the engine last gave them; null until read. */
  #colours: WorldColours | null = null;
  /** Changes with each showing, so that a stale reply to another showing is dropped. */
  #showing = 0;
  readonly #swatches = new Map<string, Swatch>();
  readonly #names: HTMLInputElement[] = [];
  readonly #switches: DomSwitches | null;

  constructor(core: PageCore, queue: CommitQueue, which: "ansi" | "custom") {
    this.#core = core;
    this.#queue = queue;
    this.#which = which;
    this.element = el("section", `colour-page colour-page-${which}`);
    this.#switches =
      which === "ansi" ? new DomSwitches(core, queue, ANSI_SWITCHES, "ansi-colours") : null;
  }

  /** Reads the colours (and, on the ANSI page, its two options) again and draws the page. */
  async show(): Promise<void> {
    const showing = ++this.#showing;
    this.#message.clear();
    const caption = this.#which === "ansi" ? ANSI_CAPTION : CUSTOM_CAPTION;
    const options = this.#switches === null ? null : this.#core.loadWorldOptions();
    const reply = await this.#core.requests.request<"worldColours">({ op: "worldColours" });
    await options;
    if (showing !== this.#showing) return;
    if (reply.outcome !== "ok") {
      this.element.replaceChildren(
        el("h3", "", caption),
        el("p", "note", replyProblem(reply) ?? ""),
      );
      return;
    }
    this.#colours = reply.result.colours;
    this.#swatches.clear();
    this.#names.length = 0;
    const body = this.#which === "ansi" ? this.#ansiPage() : this.#customPage();
    this.element.replaceChildren(el("h3", "", caption), body, this.#message.element);
    this.#switches?.refresh();
    this.#update();
  }

  /** The world's options changed: the ANSI page's ticks follow. */
  optionsChanged(): void {
    this.#switches?.refresh();
  }

  // --- drawing --------------------------------------------------------------------------------

  #ansiPage(): HTMLElement {
    const rows = (table: ColourTable): HTMLElement[] =>
      ANSI_ROW_LABELS.map((_, i) => this.#swatch(table, i));
    const labels = el(
      "div",
      "colour-ansi-labels",
      ...ANSI_ROW_LABELS.map((l) => el("span", "colour-row-label", l)),
    );
    labels.setAttribute("aria-hidden", "true");
    const notes = el(
      "div",
      "colour-ansi-notes",
      ...ANSI_ROW_LABELS.map((_, i) =>
        el("span", "colour-row-note", i === 0 ? WORDS.background : i === 7 ? WORDS.text : ""),
      ),
    );
    const normal = el(
      "fieldset",
      "config-group colour-column",
      el("legend", "", WORDS.normal),
      ...rows("normal"),
    );
    const bold = el(
      "fieldset",
      "config-group colour-column",
      el("legend", "", WORDS.bold),
      ...rows("bold"),
    );
    const swatches = el("div", "colour-ansi-swatches", labels, normal, bold, notes);
    const under = el(
      "div",
      "colour-ansi-under",
      el("div", "colour-stack", ...ANSI_UNDER_NORMAL.map((b) => this.#button(b))),
      el("div", "colour-stack", ...ANSI_UNDER_BOLD.map((b) => this.#button(b))),
      el("div", "colour-swap", this.#button("ansiSwap")),
    );
    const column = el(
      "div",
      "colour-buttons",
      ...ANSI_COLUMN.map((b) =>
        b === "loadColours" || b === "saveColours" ? this.#fileButton(b) : this.#button(b),
      ),
    );
    const left = el("div", "colour-left", swatches, under);
    const switches = this.#switches?.element ?? el("div", "");
    switches.classList.add("colour-switches");
    return el("div", "colour-layout", el("div", "colour-main", left, column), switches);
  }

  #customPage(): HTMLElement {
    const grid = el(
      "div",
      "colour-custom-grid",
      el("span", "colour-heading", WORDS.customName),
      el("span", "colour-heading colour-heading-swatches", WORDS.textBackground),
    );
    for (let i = 0; i < 16; i++) {
      const name = el("input", "colour-name");
      name.type = "text";
      name.maxLength = NAME_MAX;
      name.spellcheck = false;
      name.setAttribute("aria-label", nameFieldName(i));
      name.addEventListener("change", () => void this.#rename(i));
      name.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          const was = this.#nameOf(i);
          if (name.value !== was) {
            e.preventDefault();
            e.stopPropagation();
            name.value = was;
          }
        }
      });
      this.#names.push(name);
      grid.append(name, this.#swatch("customText", i), this.#swatch("customBack", i));
    }
    grid.append(el("span", ""), el("div", "colour-swap", this.#button("customSwap")));
    const column = el("div", "colour-buttons", ...CUSTOM_COLUMN.map((b) => this.#button(b)));
    const compare = (table: ColourTable): HTMLElement =>
      el(
        "div",
        "colour-compare-row",
        ...ANSI_ROW_LABELS.map((_, i) => this.#swatch(table, i, true)),
      );
    const comparison = el(
      "div",
      "colour-comparison",
      el(
        "fieldset",
        "config-group",
        el("legend", "", WORDS.comparison),
        compare("normal"),
        compare("bold"),
      ),
      el("p", "colour-comparison-note", WORDS.comparisonNote),
    );
    return el(
      "div",
      "colour-layout",
      el("div", "colour-main", grid, el("div", "colour-right", column, comparison)),
    );
  }

  /**
   * One swatch: the browser's colour control, with MUSHclient's letter
   * drawn on it; `shown` only, a disabled one (the custom page's
   * comparison row).
   */
  #swatch(table: ColourTable, index: number, shown = false): HTMLElement {
    const letter = el("span", "colour-swatch-text", swatchText(table, index));
    letter.setAttribute("aria-hidden", "true");
    let element: HTMLElement;
    let set: (rgb: number) => void;
    if (shown) {
      const face = el("span", "colour-swatch-face");
      element = el("span", "colour-swatch shown", face, letter);
      element.setAttribute("role", "img");
      element.setAttribute("aria-label", swatchName(table, index));
      set = (rgb) => (face.style.backgroundColor = rgbToCss(rgb));
    } else {
      const input = el("input", "colour-swatch-input");
      input.type = "color";
      input.setAttribute("aria-label", swatchName(table, index));
      input.addEventListener("change", () => {
        void this.#queue.run(() =>
          this.#send([swatchChange(table, index, cssToRgb(input.value))], []),
        );
      });
      element = el("span", "colour-swatch", input, letter);
      set = (rgb) => {
        if (input.value !== rgbToCss(rgb)) input.value = rgbToCss(rgb);
      };
    }
    const swatch: Swatch = {
      element,
      set: (rgb) => {
        set(rgb);
        letter.style.color = swatchTextColour(rgb);
      },
    };
    this.#swatches.set(`${shown ? "shown:" : ""}${table}:${index}`, swatch);
    return element;
  }

  #button(b: ColourButton): HTMLButtonElement {
    const rule = BUTTONS[b];
    const node = button(rule.label, `colour-button colour-button-${b}`, () => void this.#press(b));
    if (rule.question !== null) node.setAttribute("aria-haspopup", "dialog");
    return node;
  }

  #fileButton(b: ColourFileButton): HTMLButtonElement {
    const node = button(
      FILE_BUTTONS[b],
      `colour-button colour-button-${b}`,
      () => void (b === "loadColours" ? this.#load() : this.#save()),
    );
    node.setAttribute("aria-haspopup", "dialog");
    return node;
  }

  /** Every swatch and name shows the colours as the engine last gave them. */
  #update(): void {
    const c = this.#colours;
    if (c === null) return;
    for (const [key, s] of this.#swatches) {
      const [table, index] = key.replace(/^shown:/, "").split(":") as [ColourTable, string];
      s.set(c[table][Number(index)] ?? 0);
    }
    this.#names.forEach((input, i) => {
      const name = this.#nameOf(i);
      if (input.value !== name) input.value = name;
    });
  }

  #nameOf(i: number): string {
    const n = this.#colours?.customNames[i];
    return n === undefined ? "" : decodeBytes(n, this.#core.view.encoding);
  }

  // --- changing ---------------------------------------------------------------------------

  /** A button pressed: its question first, then its change, after any change still out. */
  async #press(b: ColourButton): Promise<void> {
    const rule = BUTTONS[b];
    if (rule.question !== null) {
      const answer = await askModal(BOX_TITLE, rule.question, [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
      ]);
      if (answer !== "yes") return;
    }
    await this.#queue.run(async () => {
      const now = this.#colours;
      if (now === null) return;
      const before = colourSet(now);
      const effect = rule.effect;
      if (effect.kind === "set") {
        await this.#send(colourChanges(before, effect.next(before, Math.random)), []);
        return;
      }
      const reply = await this.#core.requests.request<"adjustColours">({
        op: "adjustColours",
        colours: adjustInput(before, effect.tables),
        method: effect.method,
      });
      if (reply.outcome !== "ok") {
        this.#say(savedWords({ problem: replyProblem(reply), saved: false }));
        return;
      }
      const next = adjustOutput(before, effect.tables, reply.result.colours);
      await this.#send(colourChanges(before, next), []);
    });
  }

  /** A custom colour's name edited: trimmed, refused when empty, saved when changed. */
  #rename(i: number): Promise<void> {
    const input = this.#names[i];
    if (input === undefined) return Promise.resolve();
    const edit = nameEdit(input.value);
    if ("problem" in edit) {
      input.value = this.#nameOf(i);
      this.#message.say(edit.problem, "problem");
      return Promise.resolve();
    }
    input.value = edit.name;
    if (edit.name === this.#nameOf(i)) return Promise.resolve();
    const name = encodeText(edit.name, this.#core.view.encoding);
    return this.#queue.run(() => this.#send([], [{ which: i + 1, name }]));
  }

  /** Sends changes (inside the queue), shows what the engine now holds, and saves the world. */
  async #send(colours: ColourChange[], names: ColourNameChange[]): Promise<void> {
    if (colours.length === 0 && names.length === 0) {
      this.#update();
      return;
    }
    const reply = await this.#core.requests.request<"setColours">({
      op: "setColours",
      colours,
      names,
    });
    if (reply.outcome !== "ok") {
      this.#update();
      this.#say(savedWords({ problem: replyProblem(reply), saved: false }));
      return;
    }
    this.#colours = reply.result.colours;
    this.#update();
    const saved = await this.#core.saveWorld();
    this.#say(savedWords({ problem: null, saved }));
  }

  // --- colours files ------------------------------------------------------------------------

  /** The open world's name, as the dialog's suggested file name begins. */
  #worldName(): string {
    const w = this.#core.view.world;
    return w.state === "open" ? decodeBytes(w.name, this.#core.view.encoding) : "";
  }

  /** The file dialog for a colours file; null when cancelled. */
  async #choose(save: boolean): Promise<string | null> {
    const start = coloursFileStart(lastColoursFile, FIRST_FOLDER, this.#worldName(), save);
    const path = await chooseFile(this.#core, coloursFileDialog(save), start);
    if (path !== null) lastColoursFile = path;
    return path;
  }

  /** MUSHclient's message boxes for a refusal, one after another. */
  async #boxes(message: string): Promise<void> {
    for (const m of messageBoxes(message)) {
      await askModal(BOX_TITLE, m, [{ label: "OK", value: "ok" }]);
    }
  }

  /**
   * Save...: the world's colours written to the file chosen, after asking
   * before a file already there is replaced, as the save dialog asks.
   */
  async #save(): Promise<void> {
    const path = await this.#choose(true);
    if (path === null) return;
    const name = encodeText(path, this.#core.view.encoding);
    const ask = (replace: boolean) =>
      this.#core.requests.request<"saveColours">({ op: "saveColours", name, replace });
    // After any change still out, so the file holds it.
    await this.#queue.run(async () => {
      let reply = await ask(false);
      if (reply.outcome === "ok" && !reply.result.saved) {
        const shown = decodeBytes(reply.result.path, this.#core.view.encoding);
        const answer = await askModal(
          BOX_TITLE,
          replaceQuestion(shown),
          [
            { label: "Yes", value: "yes" },
            { label: "No", value: "no" },
          ],
          1,
        );
        if (answer !== "yes") return;
        reply = await ask(true);
      }
      if (reply.outcome !== "ok") await this.#boxes(replyProblem(reply) ?? "");
    });
  }

  /**
   * Load...: the colours file chosen read into the world's colours; the
   * swatches show the result and the world is saved, as after any change.
   * A refusal is MUSHclient's message boxes, and the colours are read
   * again, since what loaded before a failure stays.
   */
  async #load(): Promise<void> {
    const path = await this.#choose(false);
    if (path === null) return;
    await this.#queue.run(async () => {
      const reply = await this.#core.requests.request<"loadColours">({
        op: "loadColours",
        name: encodeText(path, this.#core.view.encoding),
      });
      if (reply.outcome !== "ok") {
        await this.#boxes(replyProblem(reply) ?? "");
        await this.show();
        return;
      }
      this.#colours = reply.result.colours;
      this.#update();
      const saved = await this.#core.saveWorld();
      this.#say(savedWords({ problem: null, saved }));
    });
  }

  #say(words: { readonly text: string; readonly ok: boolean } | null): void {
    if (words === null) this.#message.clear();
    else this.#message.say(words.text, words.ok ? "done" : "problem");
  }
}
