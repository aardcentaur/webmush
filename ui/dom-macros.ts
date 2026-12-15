// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The World panel's Macros tab: the world's 69 macros as MUSHclient's macro
// page lists them (the key, the type, what it sends), with a note beside a
// key that may be reserved by the browser or the system on the page's
// platform (keys as that platform writes them), and an editor for one (the type as
// MUSHclient's dialog offers it: replace, send now, insert; and the text),
// saved with the world. The list and the editor look as the items' do.

import type { PageCore } from "./core.ts";
import { button, el } from "./dom-kit.ts";
import { type Macro, MACRO_TYPE_WORDS, macroKeyLabel, macroKeyNote, macrosFrom } from "./macros.ts";
import { pagePlatform } from "./platform.ts";
import { encodeText } from "./text.ts";

export class DomMacros {
  readonly element: HTMLElement;
  readonly #core: PageCore;
  readonly #table = el("table", "item-list macro-list");
  readonly #editor = el("form", "item-editor macro-editor");
  readonly #message = el("p", "item-message");

  constructor(core: PageCore) {
    this.#core = core;
    this.#editor.hidden = true;
    this.#message.setAttribute("role", "status");
    this.element = el(
      "section",
      "items macros",
      el(
        "p",
        "note",
        "Macros send a text when their key is pressed in the command line or the output (a key a " +
          "script bound comes first). The named ones are commands, run by scripts with DoCommand.",
      ),
      this.#message,
      this.#editor,
      el("div", "item-table-wrap", this.#table),
    );
  }

  get #macros(): Macro[] {
    const v = this.#core.view;
    return macrosFrom(v.worldOptions, v.encoding);
  }

  /** Draws the list from the world's options (asked for again when not yet read). */
  async refresh(): Promise<void> {
    if (this.#core.view.worldOptions === null) await this.#core.loadWorldOptions();
    this.#draw();
  }

  #draw(): void {
    const platform = pagePlatform();
    const rows = this.#macros.map((m) => {
      const note = macroKeyNote(m.name, platform);
      const row = el(
        "tr",
        "",
        el("td", "key", macroKeyLabel(m.name, platform)),
        el("td", "", MACRO_TYPE_WORDS[m.type] ?? String(m.type)),
        el("td", "send", m.send),
        el("td", "note", note === null ? "" : `May not reach the page: ${note}.`),
        el(
          "td",
          "",
          button("Edit", "macro-edit", () => this.#open(m)),
        ),
      );
      return row;
    });
    this.#table.replaceChildren(
      el("thead", "", el("tr", "", ...["Key", "Type", "Send", "", ""].map((h) => el("th", "", h)))),
      el("tbody", "", ...rows),
    );
  }

  #open(m: Macro): void {
    const send = el("textarea", "macro-send");
    send.value = m.send;
    send.rows = 3;
    send.spellcheck = false;
    send.setAttribute("aria-label", "Send");
    const types = MACRO_TYPE_WORDS.map((word, i) => {
      const r = el("input", "");
      r.type = "radio";
      r.name = "macro-type";
      r.value = String(i);
      r.checked = i === m.type;
      return el("label", "", r, ` ${word}`);
    });
    const save = el("button", "item-save", "Save");
    save.type = "submit";
    this.#editor.onsubmit = (e) => {
      e.preventDefault();
      const picked = this.#editor.querySelector<HTMLInputElement>("input[name=macro-type]:checked");
      const type = Number(picked?.value ?? m.type);
      save.disabled = true;
      void this.#core
        .changeOptions({
          [`macro:${m.name}`]: encodeText(send.value, this.#core.view.encoding),
          [`macro_type:${m.name}`]: type,
        })
        .then(({ problem, saved }) => {
          save.disabled = false;
          if (problem !== null) {
            this.#message.textContent = `The macro was not changed: ${problem}`;
            return;
          }
          // The list shows the new macro; only a world that could not be saved is said.
          this.#message.textContent = saved
            ? ""
            : `The macro ${macroKeyLabel(m.name, pagePlatform())} was changed.`;
          this.#editor.hidden = true;
          this.#draw();
        });
    };
    const platform = pagePlatform();
    const note = macroKeyNote(m.name, platform);
    this.#editor.replaceChildren(
      el("h3", "", `Macro: ${macroKeyLabel(m.name, platform)}`),
      ...(note === null ? [] : [el("p", "note", `This key may not reach the page: ${note}.`)]),
      el("fieldset", "macro-types", el("legend", "", "Type"), ...types),
      el("label", "item-field", "Send ", send),
      el(
        "div",
        "form-buttons",
        save,
        button("Cancel", "item-cancel", () => (this.#editor.hidden = true)),
      ),
    );
    this.#editor.hidden = false;
    send.focus();
  }
}
