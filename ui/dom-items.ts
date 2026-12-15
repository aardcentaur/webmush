// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// One section of the World panel: the triggers, aliases, timers or
// variables of the world or of one plugin. A list with MUSHclient's columns
// (click a heading to sort by it), a text filter and a group filter, a tick
// to enable or disable each item, and an editor with MUSHclient's fields
// for adding and changing one. Deleting asks first, naming the item. Every
// change to the world's items saves the world. A plugin's items are shown
// read-only. Above the triggers', aliases' and timers' lists, MUSHclient's
// switches for the whole list, saved at once. The decisions are in items.ts
// and itemlists.ts.

import type { ItemType, Owner } from "../protocol/requests.ts";
import type { PageCore } from "./core.ts";
import type { DomSwitches } from "./dom-configform.ts";
import { button, el } from "./dom-kit.ts";
import { MessageLine } from "./dom-message.ts";
import type { EditorValues, FieldSpec } from "./items.ts";
import {
  describeTest,
  editorValues,
  ITEM_FIELDS,
  ITEM_WORDS,
  itemChanges,
  newItemValues,
  patternErrorText,
  patternFields,
} from "./items.ts";
import type { ItemRow, ListView } from "./itemlists.ts";
import {
  COLUMNS,
  DEFAULT_VIEW,
  deleteItemQuestion,
  groupsOf,
  loadRows,
  NO_GROUP,
  removeItem,
  sentence,
  sortBy,
  storeItem,
  switchItem,
  visibleRows,
} from "./itemlists.ts";
import { changeMessage, type MessageTone } from "./notices.ts";
import { replyProblem } from "./requests.ts";
import { decodeBytes, encodeText } from "./text.ts";

/** The value a tri-state box moves to when clicked: either, then must, then must not. */
const NEXT_TRISTATE: Record<string, string> = { any: "on", on: "off", off: "any" };

function setTristate(input: HTMLInputElement, state: string): void {
  input.dataset["state"] = state;
  input.checked = state === "on";
  input.indeterminate = state === "any";
}

export class DomItems {
  readonly element: HTMLElement;
  readonly #core: PageCore;
  readonly #type: ItemType;
  #owner: Owner = null;
  #rows: ItemRow[] = [];
  #view: ListView = DEFAULT_VIEW;
  readonly #ownerSelect = el("select", "item-owner");
  readonly #filter = el("input", "item-filter");
  readonly #group = el("select", "item-group");
  readonly #add: HTMLButtonElement;
  readonly #message = new MessageLine("item-message");
  readonly #confirm = el("div", "confirm-delete");
  readonly #table = el("table", "item-list");
  readonly #editor = el("form", "item-editor");
  readonly #readOnly = el("p", "note");
  /** MUSHclient's switches above the list (Enable Triggers, ...), saved at once; null for none. */
  readonly switches: DomSwitches | null;

  constructor(core: PageCore, type: ItemType, switches: DomSwitches | null = null) {
    this.#core = core;
    this.#type = type;
    this.switches = switches;
    const words = ITEM_WORDS[type];
    this.#confirm.hidden = true;
    this.#confirm.setAttribute("role", "alertdialog");
    this.#editor.hidden = true;
    this.#readOnly.hidden = true;
    this.#readOnly.textContent =
      `A plugin's ${words.many.toLowerCase()} are shown here but not ` +
      "changed: the plugin's file sets them each time it loads.";
    this.#filter.type = "search";
    this.#filter.placeholder = "Filter";
    this.#filter.setAttribute("aria-label", `Show only ${words.many.toLowerCase()} containing`);
    this.#filter.spellcheck = false;
    this.#filter.addEventListener("input", () => {
      this.#view = { ...this.#view, text: this.#filter.value };
      this.#drawList();
    });
    this.#group.setAttribute("aria-label", "Group");
    this.#group.addEventListener("change", () => {
      this.#view = { ...this.#view, group: this.#group.value };
      this.#drawList();
    });
    this.#ownerSelect.setAttribute("aria-label", "Whose");
    this.#ownerSelect.addEventListener("change", () => {
      this.#owner = this.#ownerSelect.value === "" ? null : this.#ownerSelect.value;
      this.#closeEditor();
      void this.refresh();
    });
    this.#add = button(`Add ${words.one}…`, "item-add", () => this.#openEditor(null));
    const tools = el("div", "item-tools", this.#ownerSelect, this.#filter);
    if (type !== "variable") tools.append(el("label", "", "Group ", this.#group));
    tools.append(
      this.#add,
      button("Refresh", "item-refresh", () => void this.refresh()),
    );
    this.element = el(
      "section",
      `items ${type}`,
      ...(switches === null ? [] : [switches.element]),
      tools,
      this.#readOnly,
      this.#message.element,
      this.#confirm,
      this.#editor,
      el("div", "item-table-wrap", this.#table),
    );
  }

  get #writable(): boolean {
    return this.#owner === null;
  }

  /** Reads the owners and the items again, and draws them. */
  async refresh(): Promise<void> {
    this.switches?.refresh();
    const enc = this.#core.view.encoding;
    const plugins = await this.#core.requests.request<"listPlugins">({ op: "listPlugins" });
    const owners: [string, string][] = [["", "World"]];
    if (plugins.outcome === "ok") {
      for (const p of plugins.result.plugins) {
        owners.push([p.id, `Plugin: ${decodeBytes(p.name, enc)}`]);
      }
    }
    if (!owners.some(([id]) => id === (this.#owner ?? ""))) this.#owner = null;
    this.#ownerSelect.replaceChildren(
      ...owners.map(([id, label]) => {
        const o = el("option", "", label);
        o.value = id;
        o.selected = id === (this.#owner ?? "");
        return o;
      }),
    );
    this.#ownerSelect.hidden = owners.length === 1;
    this.#readOnly.hidden = this.#writable;
    this.#add.hidden = !this.#writable;
    const loaded = await loadRows(this.#core.requests, this.#type, this.#owner, enc);
    if ("problem" in loaded) {
      this.#rows = [];
      this.#message.say(
        `The ${ITEM_WORDS[this.#type].many.toLowerCase()} could not be read. ${sentence(
          loaded.problem,
        )}`,
        "problem",
      );
    } else this.#rows = loaded.rows;
    this.#drawGroups();
    this.#drawList();
  }

  #drawGroups(): void {
    const groups = groupsOf(this.#rows);
    if (
      this.#view.group !== "" &&
      this.#view.group !== NO_GROUP &&
      !groups.includes(this.#view.group)
    ) {
      this.#view = { ...this.#view, group: "" };
    }
    const option = (value: string, label: string) => {
      const o = el("option", "", label);
      o.value = value;
      o.selected = value === this.#view.group;
      return o;
    };
    this.#group.replaceChildren(
      option("", "(all)"),
      option(NO_GROUP, "(no group)"),
      ...groups.map((g) => option(g, g)),
    );
  }

  #drawList(): void {
    const type = this.#type;
    const columns = COLUMNS[type];
    const head = el(
      "tr",
      "",
      ...columns.map((c) => {
        const mark = this.#view.sort === c.key ? (this.#view.reverse ? " ▲" : " ▼") : "";
        const sort = button(`${c.title}${mark}`, "sort", () => {
          this.#view = sortBy(this.#view, c.key);
          this.#drawList();
        });
        const th = el("th", "", sort);
        th.setAttribute(
          "aria-sort",
          this.#view.sort === c.key ? (this.#view.reverse ? "descending" : "ascending") : "none",
        );
        return th;
      }),
      el("th", "", ""),
    );
    const shown = visibleRows(this.#rows, this.#view);
    const body = shown.map((r) => {
      const cells = columns.map((c) => {
        if (c.key === "enabled") {
          const tick = el("input", "item-enabled");
          tick.type = "checkbox";
          tick.checked = r.enabled === true;
          tick.disabled = !this.#writable;
          tick.setAttribute("aria-label", `Enabled: ${r.label || r.what}`);
          tick.addEventListener("change", () => void this.#switch(r, tick));
          return el("td", "enabled", tick);
        }
        const v = c.key === "sequence" ? String(r.sequence ?? "") : r[c.key];
        return el("td", c.key, v.length > 120 ? `${v.slice(0, 120)}…` : v);
      });
      const actions = el("td", "item-actions");
      actions.append(
        button(this.#writable ? "Edit…" : "View…", "item-edit", () => this.#openEditor(r)),
      );
      if (this.#writable) {
        actions.append(button("Delete…", "item-delete", () => this.#askDelete(r)));
      }
      const tr = el("tr", `item-row${r.enabled === false ? " disabled" : ""}`, ...cells, actions);
      tr.addEventListener("dblclick", () => this.#openEditor(r));
      return tr;
    });
    const total = this.#rows.length;
    const caption = el(
      "caption",
      "",
      shown.length === total
        ? `${total} ${total === 1 ? ITEM_WORDS[type].one : ITEM_WORDS[type].many.toLowerCase()}`
        : `${shown.length} of ${total} shown`,
    );
    this.#table.replaceChildren(caption, el("thead", "", head), el("tbody", "", ...body));
  }

  async #switch(r: ItemRow, tick: HTMLInputElement): Promise<void> {
    if (this.#type === "variable") return;
    tick.disabled = true;
    const o = await switchItem(this.#core, this.#type, this.#owner, r.name, tick.checked);
    tick.disabled = false;
    const name = r.label || r.what;
    this.#tell(changeMessage(`${tick.checked ? "Enabled" : "Disabled"} “${name}”`, o));
    if (!o.ok) tick.checked = !tick.checked;
    await this.refresh();
  }

  #askDelete(r: ItemRow): void {
    const yes = button("Delete", "confirm-yes", () => void go());
    const no = button("Keep it", "confirm-no", () => close());
    const close = () => {
      this.#confirm.hidden = true;
      this.#confirm.replaceChildren();
    };
    const go = async () => {
      close();
      const o = await removeItem(this.#core, this.#type, this.#owner, r.name);
      this.#tell(changeMessage(`Deleted “${r.label || r.what}”`, o));
      if (o.ok) this.#closeEditor();
      await this.refresh();
    };
    this.#confirm.replaceChildren(el("p", "", deleteItemQuestion(this.#type, r)), yes, no);
    this.#confirm.hidden = false;
    no.focus();
  }

  /** A change's result on the message line; nothing (the line cleared) when it shows itself. */
  #tell(m: { readonly text: string; readonly tone: MessageTone } | null): void {
    if (m === null) this.#message.clear();
    else this.#message.say(m.text, m.tone);
  }

  #closeEditor(): void {
    this.#editor.hidden = true;
    this.#editor.replaceChildren();
  }

  /** Opens the editor for an item, or for a new one when `row` is null. */
  #openEditor(row: ItemRow | null): void {
    const type = this.#type;
    const enc = this.#core.view.encoding;
    const before = row === null ? null : editorValues(type, row.fields, enc);
    const values: EditorValues = before === null ? newItemValues(type, enc) : { ...before };
    const readOnly = !this.#writable;
    const inputs = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
    const sections = new Map<string, HTMLFieldSetElement>();
    for (const f of ITEM_FIELDS[type]) {
      let set = sections.get(f.section);
      if (set === undefined) {
        set = el("fieldset", "item-fields", el("legend", "", f.section));
        sections.set(f.section, set);
      }
      const control = this.#control(
        f,
        values[f.key],
        readOnly || (f.fixed === true && row !== null),
      );
      inputs.set(f.key, control);
      const hint = f.hint === undefined ? [] : [el("span", "hint", f.hint)];
      set.append(
        f.kind === "flag" || f.kind === "tristate"
          ? el("label", `field ${f.kind} field-${f.key}`, control, f.label, ...hint)
          : el(
              "label",
              `field ${f.kind} field-${f.key}`,
              el("span", "field-label", f.label),
              control,
              ...hint,
            ),
      );
    }
    const refusal = el("div", "refusal");
    refusal.hidden = true;
    refusal.setAttribute("role", "alert");
    const title =
      row === null
        ? `New ${ITEM_WORDS[type].one}`
        : `${readOnly ? "" : "Edit "}${ITEM_WORDS[type].one} ${
            row.label !== "" ? `“${row.label}”` : `“${row.what}”`
          }`;
    const readValues = (): void => {
      for (const f of ITEM_FIELDS[type]) {
        const c = inputs.get(f.key);
        if (c === undefined) continue;
        values[f.key] =
          f.kind === "flag"
            ? (c as HTMLInputElement).checked
            : f.kind === "tristate"
              ? (c.dataset["state"] ?? "any")
              : f.kind === "choice"
                ? Number(c.value)
                : c.value;
      }
    };
    const tester =
      type === "trigger" || type === "alias"
        ? [
            this.#testRow(type, () => {
              readValues();
              return values;
            }),
          ]
        : [];
    const save = el("button", "item-save", row === null ? "Add" : "Save");
    save.type = "submit";
    save.hidden = readOnly;
    this.#editor.replaceChildren(
      el("h3", "", title.charAt(0).toUpperCase() + title.slice(1)),
      ...sections.values(),
      ...tester,
      refusal,
      el(
        "div",
        "form-buttons",
        save,
        button(readOnly ? "Close" : "Cancel", "item-cancel", () => this.#closeEditor()),
      ),
    );
    this.#editor.onsubmit = (e) => {
      e.preventDefault();
      if (readOnly) return;
      readValues();
      const changes = itemChanges(type, values, before, enc);
      const show = (text: string) => {
        refusal.replaceChildren(el("p", "", text));
        refusal.hidden = false;
      };
      if ("problem" in changes) {
        show(changes.problem);
        return;
      }
      if (row !== null && Object.keys(changes.fields).length === 0) {
        this.#message.clear();
        this.#closeEditor();
        return;
      }
      save.disabled = true;
      void storeItem(this.#core, type, this.#owner, row?.name ?? null, changes.fields).then(
        async (o) => {
          save.disabled = false;
          if (!o.ok) {
            show(`The engine refused this. ${sentence(o.problem)}`);
            if (o.pattern !== undefined) {
              refusal.append(
                el(
                  "pre",
                  "pattern-error",
                  patternErrorText(
                    o.pattern.message,
                    o.pattern.offset,
                    String(values["match"] ?? ""),
                    values["regexp"] === true,
                  ).join("\n"),
                ),
              );
            }
            return;
          }
          this.#tell(
            changeMessage(
              row === null ? `Added the ${ITEM_WORDS[type].one}` : "Saved the change",
              o,
            ),
          );
          this.#closeEditor();
          await this.refresh();
        },
      );
    };
    this.#editor.onkeydown = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        this.#closeEditor();
      }
    };
    this.#editor.hidden = false;
    this.#editor.scrollIntoView({ block: "nearest" });
    inputs
      .get(
        type === "timer"
          ? "at_time"
          : type === "variable" && row !== null
            ? "contents"
            : (ITEM_FIELDS[type][0]?.key ?? ""),
      )
      ?.focus();
  }

  /**
   * The editor's Test row: a line tried against the pattern and flags as the
   * editor holds them now (saved or not), by the engine's own matcher.
   */
  #testRow(type: "trigger" | "alias", current: () => EditorValues): HTMLElement {
    const line = el("input", "pattern-test-line");
    line.type = "text";
    line.spellcheck = false;
    line.setAttribute("aria-label", type === "trigger" ? "A line to test" : "A command to test");
    const result = el("pre", "pattern-test-result");
    result.setAttribute("role", "status");
    const run = (): void => {
      const enc = this.#core.view.encoding;
      const values = current();
      result.textContent = "Trying…";
      void this.#core.requests
        .request<"testPattern">({
          op: "testPattern",
          type,
          fields: patternFields(type, values, enc),
          line: encodeText(line.value, enc),
        })
        .then((reply) => {
          if (reply.outcome === "ok") {
            result.textContent = describeTest(reply.result, enc).join("\n");
            return;
          }
          const p = reply.outcome === "error" ? reply.error.pattern : undefined;
          result.textContent =
            p === undefined
              ? sentence(replyProblem(reply) ?? "")
              : patternErrorText(
                  p.message,
                  p.offset,
                  String(values["match"] ?? ""),
                  values["regexp"] === true,
                ).join("\n");
        });
    };
    line.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        run();
      }
    });
    return el(
      "fieldset",
      "item-fields pattern-test",
      el("legend", "", "Test"),
      el(
        "label",
        "field text",
        el("span", "field-label", type === "trigger" ? "Line:" : "Command:"),
        line,
      ),
      button("Test", "pattern-test-run", run),
      result,
    );
  }

  #control(
    f: FieldSpec,
    value: EditorValues[string] | undefined,
    disabled: boolean,
  ): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
    const id = `item-${this.#type}-${f.key}`;
    let c: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    switch (f.kind) {
      case "multiline": {
        const t = el("textarea", "");
        t.rows = 4;
        t.value = String(value ?? "");
        c = t;
        break;
      }
      case "choice": {
        const s = el("select", "");
        (f.choices ?? []).forEach((label, i) => {
          const o = el("option", "", label);
          o.value = String(i);
          o.selected = i === Number(value);
          s.append(o);
        });
        c = s;
        break;
      }
      case "flag": {
        const i = el("input", "");
        i.type = "checkbox";
        i.checked = value === true;
        c = i;
        break;
      }
      case "tristate": {
        const i = el("input", "");
        i.type = "checkbox";
        setTristate(i, String(value ?? "any"));
        i.addEventListener("click", () =>
          setTristate(i, NEXT_TRISTATE[i.dataset["state"] ?? "any"] ?? "any"),
        );
        c = i;
        break;
      }
      case "colour": {
        const i = el("input", "");
        i.type = "color";
        i.value = String(value ?? "#000000");
        c = i;
        break;
      }
      case "number": {
        const i = el("input", "");
        i.type = "number";
        i.min = String(f.min ?? "");
        i.max = String(f.max ?? "");
        i.step = f.fraction ? "any" : "1";
        i.value = String(value ?? "");
        c = i;
        break;
      }
      case "text": {
        const i = el("input", "");
        i.type = "text";
        i.value = String(value ?? "");
        c = i;
        break;
      }
    }
    c.id = id;
    c.name = f.key;
    c.setAttribute("aria-label", f.label.replace(/:$/, ""));
    c.disabled = disabled;
    if (!(c instanceof HTMLSelectElement)) c.spellcheck = false;
    return c;
  }
}
