// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The notepads shown as a docked panel of tabs beside the output, one tab per
// notepad, each holding a plain text box that screen readers and the
// keyboard handle as any text field. This file only draws what notepads.ts
// holds and reports what the player does; another presentation (floating
// windows, say, placed where `MoveNotepadWindow` says) can replace it without
// touching the state or the rules.
//
// The panel appears when the first notepad is made and goes with the last;
// it narrows the output rather than covering it. A notepad a script makes
// comes to the front (its tab is selected) without taking the keyboard from
// the input line; `ActivateNotepad` also puts the keyboard in its text box.
// Escape anywhere in the panel returns to the input line, so a script cannot
// hold on to the player's typing. Left and Right (Home and End) move between
// the tabs. Each tab names its notepad, with "changed" while it has unsaved
// changes; Save, Save as… and Close are beside the text box. Closing with
// changes asks as MUSHclient does (Save changes? Yes, No, Cancel), in the
// page's own dialog; a name to save under is asked for in the page's file
// name dialog.

import type { AskMessage, AskRequest } from "../protocol/ask.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import { NOTEPAD_TEXT_LIMIT } from "../protocol/notepads.ts";
import type { DialogResult } from "./dialogs.ts";
import { showDialog } from "./dom-dialogs.ts";
import { button, el } from "./dom-kit.ts";
import type { NotepadEvent, Notepads, PageNotepad } from "./notepads.ts";
import { cssFamily } from "./outputfont.ts";
import { asciiBytes, decodeBytes, encodeText, rgbToCss } from "./text.ts";

interface Shown {
  readonly tab: HTMLButtonElement;
  readonly label: HTMLSpanElement;
  readonly mark: HTMLSpanElement;
  readonly panel: HTMLElement;
  readonly box: HTMLTextAreaElement;
  readonly note: HTMLElement;
  readonly status: HTMLElement;
}

export interface DomNotepadsOptions {
  /** Gives the keyboard back to the input line. */
  readonly focusInput: () => void;
  /** Runs a callback before the next drawn frame. */
  readonly frame: (run: () => void) => void;
}

let nextAsk = -1;

export class DomNotepads {
  readonly element = el("aside", "notepad-panel");
  readonly #model: Notepads;
  readonly #o: DomNotepadsOptions;
  readonly #tabs = el("div", "notepad-tabs");
  readonly #body = el("div", "notepad-body");
  /** The panel's own dialogs, apart from those scripts wait in. */
  readonly #dialogs = el("div", "dialog-layer notepad-dialogs");
  readonly #shown = new Map<number, Shown>();
  #drawQueued = false;
  readonly #dirty = new Set<number>();

  constructor(model: Notepads, options: DomNotepadsOptions) {
    this.#model = model;
    this.#o = options;
    this.element.hidden = true;
    this.element.setAttribute("aria-label", "Notepads");
    this.#tabs.setAttribute("role", "tablist");
    this.#tabs.setAttribute("aria-label", "Notepads");
    this.element.append(
      el("header", "notepad-head", el("h2", "", "Notepads"), this.#tabs),
      this.#body,
    );
    this.element.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        this.#o.focusInput();
      }
    });
    this.#tabs.addEventListener("keydown", (e) => this.#tabKey(e));
    model.listen((e) => this.#heard(e));
    for (const p of model.pads) this.#add(p);
  }

  /** The element the panel's dialogs are shown in: put it with the page's dialog layer. */
  get dialogs(): HTMLElement {
    return this.#dialogs;
  }

  #heard(e: NotepadEvent): void {
    switch (e.kind) {
      case "added": {
        const p = this.#model.pad(e.id);
        if (p !== undefined) this.#add(p);
        break;
      }
      case "removed": {
        const s = this.#shown.get(e.id);
        if (s === undefined) break;
        const hadFocus =
          s.tab === document.activeElement || s.panel.contains(document.activeElement);
        s.tab.remove();
        s.panel.remove();
        this.#shown.delete(e.id);
        this.#model.attach(e.id, null);
        this.element.hidden = this.#shown.size === 0;
        // The keyboard was in the closed notepad: to the tab in front, or the input line.
        if (hadFocus) {
          queueMicrotask(() => {
            const front = this.#model.front;
            const next = front === null ? undefined : this.#shown.get(front);
            if (next === undefined) this.#o.focusInput();
            else next.tab.focus();
          });
        }
        break;
      }
      case "look":
        this.#look(e.id);
        break;
      case "text":
        this.#dirty.add(e.id);
        this.#queueDraw();
        break;
      case "front":
        this.#front(e.id, e.focus);
        break;
      case "saved":
        this.#savedNote(e.id);
        break;
    }
  }

  #add(p: PageNotepad): void {
    const id = p.id;
    const tabId = `notepad-tab-${id}`;
    const panelId = `notepad-panel-${id}`;
    const label = el("span", "notepad-title", p.title === "" ? "Untitled" : p.title);
    const mark = el("span", "notepad-changed");
    const tab = el("button", "notepad-tab", label, mark);
    tab.type = "button";
    tab.id = tabId;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", panelId);
    tab.setAttribute("aria-selected", "false");
    tab.tabIndex = -1;
    tab.addEventListener("click", () => this.#model.choose(id));
    const box = el("textarea", "notepad-text");
    box.spellcheck = false;
    box.setAttribute("aria-label", p.title === "" ? "Untitled" : p.title);
    box.maxLength = NOTEPAD_TEXT_LIMIT;
    box.addEventListener("input", () => this.#model.typed(id));
    const note = el("p", "notepad-note");
    const status = el("p", "notepad-status");
    status.setAttribute("role", "status");
    const panel = el(
      "section",
      "notepad-page",
      el(
        "div",
        "notepad-tools",
        button("Save", "notepad-save", () => void this.#save(id, false)),
        button("Save as…", "notepad-save-as", () => void this.#save(id, true)),
        button("Close", "notepad-close", () => void this.#close(id)),
        note,
      ),
      box,
      status,
    );
    panel.id = panelId;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", tabId);
    panel.hidden = true;
    this.#tabs.append(tab);
    this.#body.append(panel);
    const s: Shown = { tab, label, mark, panel, box, note, status };
    this.#shown.set(id, s);
    this.#model.attach(id, () => box.value);
    this.#look(id);
    this.element.hidden = false;
    this.#dirty.add(id);
    this.#queueDraw();
  }

  #look(id: number): void {
    const s = this.#shown.get(id);
    const p = this.#model.pad(id);
    if (s === undefined || p === undefined) return;
    const l = p.look;
    s.mark.textContent = l.modified ? " *" : "";
    const name = p.title === "" ? "Untitled" : p.title;
    s.tab.setAttribute("aria-label", l.modified ? `${name}, changed` : name);
    s.box.readOnly = l.readOnly;
    const st = s.box.style;
    st.fontFamily = l.font.name === "" ? "var(--font)" : `${cssFamily(l.font.name)}, var(--font)`;
    // Points at 96 pixels an inch, as Windows makes the font's height.
    if (l.font.size > 0) st.fontSize = `${Math.round((l.font.size * 96) / 72)}px`;
    st.fontWeight = l.font.weight > 0 ? String(l.font.weight) : "normal";
    st.fontStyle = l.font.italic ? "italic" : "normal";
    st.textDecoration =
      [l.font.underline ? "underline" : "", l.font.strikeout ? "line-through" : ""]
        .filter((d) => d !== "")
        .join(" ") || "none";
    st.color = rgbToCss(l.textColour);
    st.backgroundColor = rgbToCss(l.backColour);
    const notes: string[] = [];
    if (l.readOnly) notes.push("Read-only.");
    if (l.path !== null) notes.push(`Saved as ${l.path}.`);
    if (!l.related) notes.push("The world that made it has closed.");
    s.note.textContent = notes.join(" ");
  }

  /**
   * Edit > Flip To Notepad: the keyboard into the notepad in front (the
   * first, when none is); false when there is no notepad.
   */
  focusFront(): boolean {
    const id = this.#model.front ?? this.#model.pads[0]?.id ?? null;
    if (id === null || !this.#shown.has(id)) return false;
    this.#front(id, true);
    return true;
  }

  #front(id: number | null, focus: boolean): void {
    for (const [n, s] of this.#shown) {
      const on = n === id;
      s.tab.setAttribute("aria-selected", String(on));
      s.tab.tabIndex = on ? 0 : -1;
      s.panel.hidden = !on;
    }
    if (id === null) return;
    const s = this.#shown.get(id);
    if (s === undefined) return;
    this.element.hidden = false;
    if (focus) {
      this.#draw();
      s.box.focus();
    }
  }

  #savedNote(id: number): void {
    const s = this.#shown.get(id);
    const saved = this.#model.pad(id)?.saved;
    if (s === undefined || saved === null || saved === undefined) return;
    s.status.textContent =
      saved.problem === null
        ? `Saved to ${saved.path ?? ""}.`
        : `Not saved${saved.path === null ? "" : ` to ${saved.path}`}: ${saved.problem}`;
  }

  // --- drawing the text, at most once a frame ----------------------------------

  #queueDraw(): void {
    if (this.#drawQueued) return;
    this.#drawQueued = true;
    this.#o.frame(() => this.#draw());
  }

  #draw(): void {
    this.#drawQueued = false;
    for (const id of this.#dirty) {
      const s = this.#shown.get(id);
      const work = this.#model.takeWork(id);
      if (s === undefined || work === null) continue;
      const box = s.box;
      if (work.kind === "set") {
        box.value = work.value;
        const at = work.caret === "start" ? 0 : box.value.length;
        box.setSelectionRange(at, at);
        box.scrollTop = work.caret === "start" ? 0 : box.scrollHeight;
      } else {
        // The edit control appends at a caret placed at the end, which stays there.
        const end = box.value.length;
        box.setRangeText(work.text, end, end, "end");
        box.scrollTop = box.scrollHeight;
      }
    }
    this.#dirty.clear();
  }

  // --- keys ------------------------------------------------------------------------

  #tabKey(e: KeyboardEvent): void {
    const ids = [...this.#shown.keys()];
    const at = ids.indexOf(this.#model.front ?? -1);
    let next: number | undefined;
    if (e.key === "ArrowRight") next = ids[(at + 1) % ids.length];
    else if (e.key === "ArrowLeft") next = ids[(at - 1 + ids.length) % ids.length];
    else if (e.key === "Home") next = ids[0];
    else if (e.key === "End") next = ids[ids.length - 1];
    else return;
    e.preventDefault();
    if (next === undefined) return;
    this.#model.choose(next);
    this.#shown.get(next)?.tab.focus();
  }

  // --- saving and closing ------------------------------------------------------

  /** Shows one of the page's dialogs in the panel's layer; resolves with how it ended. */
  #ask(request: AskRequest, encoding: PageNotepad["encoding"]): Promise<DialogResult> {
    const ask: AskMessage = {
      version: PROTOCOL_VERSION,
      kind: "ask",
      id: nextAsk--,
      from: { plugin: null },
      request,
    };
    return new Promise((resolve) => {
      const remove = showDialog(
        this.#dialogs,
        ask,
        encoding,
        (r) => {
          remove();
          resolve(r);
        },
        { left: 0, top: 0 },
      );
      // The player asked, not a script.
      this.#dialogs.querySelector(".asker")?.remove();
    });
  }

  /** A file name to save under, or null when the player cancelled. */
  async #askName(p: PageNotepad, title: string): Promise<string | null> {
    const r = await this.#ask(
      {
        type: "file",
        title: asciiBytes(title),
        defaultName: encodeText(this.#model.saveName(p.id), p.encoding),
        defaultExtension: asciiBytes("txt"),
        filters: [
          { suffix: asciiBytes("txt"), description: asciiBytes("Text files") },
          { suffix: asciiBytes("*"), description: asciiBytes("All files") },
        ],
        save: true,
      },
      p.encoding,
    );
    if (r.status !== "answered" || !(r.value instanceof Uint8Array)) return null;
    const name = decodeBytes(r.value, p.encoding).trim();
    return name === "" ? null : name;
  }

  async #save(id: number, as: boolean): Promise<void> {
    const p = this.#model.pad(id);
    if (p === undefined) return;
    const path = as ? null : p.look.path;
    const name = path ?? (await this.#askName(p, "Save As"));
    if (name !== null) this.#model.save(id, name);
    this.#shown.get(id)?.box.focus();
  }

  async #close(id: number): Promise<void> {
    const p = this.#model.pad(id);
    if (p === undefined) return;
    const step = this.#model.closeStep(id);
    if (step.kind === "close") {
      this.#model.close(id, null);
      return;
    }
    const r = await this.#ask(
      {
        type: "msgbox",
        message: encodeText(`Save changes to ${step.name}?`, p.encoding),
        title: asciiBytes("WebMUSH"),
        buttons: "yesnocancel",
        icon: "question",
        defaultButton: 1,
        utf8: false,
      },
      p.encoding,
    );
    const word =
      r.status === "answered" && r.value instanceof Uint8Array
        ? decodeBytes(r.value, "windows-1252")
        : "cancel";
    if (word === "no") this.#model.close(id, null);
    else if (word === "yes") {
      const name = p.look.path ?? (await this.#askName(p, "Save As"));
      if (name !== null) this.#model.close(id, name);
    }
    // Back where the player was; once it closes, the keyboard moves on (`removed`).
    this.#shown.get(id)?.tab.focus();
  }
}
