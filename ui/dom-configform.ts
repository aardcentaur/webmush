// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The shared configuration form: any page of configpages.ts drawn from its
// table, in MUSHclient's group boxes with MUSHclient's labels, each field by
// its kind. A stored or fixed field is disabled with its reason written
// beside it (and given as its description); a field whose option the
// engine did not give is an error line in its place. Most pages save each
// edit as the player makes it (a tick, a choice, a colour or a font at
// once; a number or text when the player leaves the field or presses Enter
// in a one-line field), one send after another; a page holding script
// keeps its edits until Save. The rules are in configform.ts. A page may
// place some fields in a grid (the Keypad page's keys, laid out as a
// numeric keypad) and have a tick that is not an option but swaps which
// fields show in those places (the keypad's Ctrl strings).

import type { PageCore } from "./core.ts";
import type { BrowseSpec, ConfigField, ConfigValue, FontValue } from "./configfields.ts";
import { chooseFile } from "./dom-filechooser.ts";
import {
  type CommitQueue,
  commitsOn,
  type ConfigEdits,
  fieldCommit,
  type FieldDrafts,
  fieldSavedWords,
  type FieldShow,
  type FormBlock,
  formLayout,
  pageWarning,
  sameValue,
  savedWords,
  savePlan,
  showField,
  switchChange,
  switchWords,
} from "./configform.ts";
import {
  type ConfigDialog,
  type ConfigPage,
  namesCustomColours,
  pageFields,
  type PageGrid,
  type PageView,
  shownFields,
  valueGetter,
  withCustomColourNames,
} from "./configpages.ts";
import { button, el } from "./dom-kit.ts";
import { browserMonospace, fontChoices, MONOSPACE_CANDIDATES } from "./fontlist.ts";
import { MessageLine } from "./dom-message.ts";
import { decodeBytes } from "./text.ts";

/** What the form shares with the rest of the World panel. */
export interface ConfigFormHost {
  readonly core: PageCore;
  /** The edits of pages that wait for their Save button. */
  readonly edits: ConfigEdits;
  /** Values typed and not yet saved on pages that save as they go. */
  readonly drafts: FieldDrafts;
  /** Every send of an option from the panel, one after another. */
  readonly queue: CommitQueue;
  /** A waiting page's edits changed: the tree's marks are drawn again. */
  editsChanged(): void;
}

interface FieldView {
  readonly field: ConfigField;
  readonly element: HTMLElement;
  readonly isError: boolean;
  /** Shows the field's state; the value only when `value` is true. */
  update(show: FieldShow, problem: string | null, value: boolean): void;
}

interface FieldHandlers {
  /** The player typed (text and numbers): not saved yet. */
  typed(value: ConfigValue): void;
  /** The player finished with the field, or changed one saved at once. */
  finished(value: ConfigValue): void;
  /** Escape: put back the engine's value; true when there was something to put back. */
  escape(): boolean;
}

/** What a field may need from the form beyond its handlers. */
interface FieldExtras {
  /** The font names a font field offers, given the font the world holds now. */
  readonly fonts?: (current: string) => readonly string[];
  /** Browse...: the file dialog, settling with the full path chosen or null. */
  readonly browse?: (spec: BrowseSpec, current: string) => Promise<string | null>;
}

/** MUSHclient's value for an activity sound set to none ("No sound"). */
const NO_SOUND = "(No sound)";

/** The browser's fixed-pitch fonts among the well-known ones, measured once per page load. */
let browserFonts: readonly string[] | null = null;
function measuredBrowserFonts(): readonly string[] {
  if (browserFonts !== null) return browserFonts;
  const ctx = document.createElement("canvas").getContext("2d");
  if (ctx === null) return (browserFonts = []);
  const measure = (font: string, text: string): number => {
    ctx.font = font;
    return ctx.measureText(text).width;
  };
  browserFonts = MONOSPACE_CANDIDATES.filter((name) => browserMonospace(name, measure));
  return browserFonts;
}

/** The text a label shows: MUSHclient's, without the "..." of a button that opened a dialog. */
const labelText = (f: ConfigField): string => f.label.replace(/\.\.\.$/, "");

/**
 * One field: its control or controls, MUSHclient's label and words after
 * it, and the line for a problem. Nothing else is written beside it: a
 * stored or fixed field is only disabled.
 */
function fieldView(
  f: ConfigField,
  id: string,
  on: FieldHandlers,
  extras: FieldExtras = {},
): FieldView {
  const fonts = extras.fonts ?? ((current: string) => [current]);
  /** Buttons after the control (Browse..., No sound), and how each is enabled. */
  const after: HTMLButtonElement[] = [];
  let afterState: (disabled: boolean) => void = () => {};
  const problem = el("span", "config-problem");
  problem.id = `${id}-problem`;
  const describe = (c: HTMLElement): void => {
    if (problem.textContent === "") c.removeAttribute("aria-describedby");
    else c.setAttribute("aria-describedby", problem.id);
  };
  const suffix = f.suffix === undefined ? [] : [el("span", "config-suffix", f.suffix)];
  const name = (c: HTMLElement): void => {
    if (f.accessibleName !== undefined) c.setAttribute("aria-label", f.accessibleName);
  };
  const keys = (c: HTMLInputElement | HTMLTextAreaElement, oneLine: boolean): void => {
    (c as HTMLElement).addEventListener("keydown", (e) => {
      if (e.key === "Escape" && on.escape()) {
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === "Enter" && oneLine && !e.isComposing) {
        e.preventDefault();
        on.finished(read());
      }
    });
  };
  let read: () => ConfigValue;
  let write: (v: ConfigValue) => void;
  let controls: HTMLElement[];
  let element: HTMLElement;

  if (f.kind === "font") {
    // A list of fixed-pitch fonts, the world's own always among them and chosen.
    const fontName = el("select", "config-font-name");
    const size = el("input", "config-font-size");
    size.type = "number";
    size.min = "1";
    size.max = "1000";
    const weight = el("input", "config-font-weight");
    weight.type = "number";
    weight.min = "0";
    weight.max = "1000";
    weight.step = "100";
    const italic = el("input", "config-font-italic");
    italic.type = "checkbox";
    let charset = "1";
    read = () => ({
      name: fontName.value,
      height: size.value,
      weight: weight.value,
      italic: italic.checked,
      charset,
    });
    write = (v) => {
      const font = v as FontValue;
      const names = fonts(font.name);
      const now = [...fontName.options].map((o) => o.value);
      if (now.length !== names.length || now.some((n, i) => n !== names[i])) {
        fontName.replaceChildren(
          ...names.map((n) => {
            const o = el("option", "", n);
            o.value = n;
            return o;
          }),
        );
      }
      if (fontName.value !== font.name) fontName.value = font.name;
      if (size.value !== font.height) size.value = font.height;
      if (weight.value !== font.weight) weight.value = font.weight;
      italic.checked = font.italic;
      charset = font.charset;
    };
    // MUSHclient's page shows only the font's button, which opens Windows'
    // font dialog; here the dialog's parts are on the page, each with a
    // visible label that is also its name. The label "Font:" takes the place
    // of the field's own word, so it is not shown twice.
    const part = (label: string, box: HTMLElement): HTMLElement =>
      el("label", "config-font-part", label, box);
    const parts: HTMLElement[] = [
      part("Font:", fontName),
      part("Size:", size),
      part("Weight:", weight),
    ];
    if (f.font?.italic !== undefined) parts.push(el("label", "config-font-part", italic, "Italic"));
    controls = [fontName, size, weight, ...(f.font?.italic !== undefined ? [italic] : [])];
    for (const c of controls) {
      c.addEventListener("change", () => on.finished(read()));
      if (c instanceof HTMLInputElement && c.type !== "checkbox") keys(c, true);
      else if (c instanceof HTMLSelectElement) {
        c.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && on.escape()) {
            e.preventDefault();
            e.stopPropagation();
          }
        });
      }
    }
    const group = el("span", "config-font", ...parts);
    group.setAttribute("role", "group");
    // The group keeps the field's word (MUSHclient's button) as its name.
    group.setAttribute("aria-label", f.accessibleName ?? labelText(f));
    element = el("span", "config-field kind-font", group, problem);
    controls.push(group);
  } else {
    let c: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    switch (f.kind) {
      case "flag": {
        const i = el("input", "");
        i.type = "checkbox";
        c = i;
        read = () => i.checked;
        write = (v) => (i.checked = v === true);
        break;
      }
      case "choice": {
        const s = el("select", "");
        (f.choices ?? []).forEach((label, n) => {
          const o = el("option", "", label);
          o.value = String(n);
          s.append(o);
        });
        c = s;
        read = () => Number(s.value);
        write = (v) => (s.value = String(v));
        break;
      }
      case "colour": {
        const i = el("input", "");
        i.type = "color";
        c = i;
        read = () => i.value;
        write = (v) => (i.value = String(v));
        break;
      }
      case "number": {
        const i = el("input", "");
        i.type = "number";
        if (f.min !== undefined) i.min = String(f.min);
        if (f.max !== undefined) i.max = String(f.max);
        i.step = "1";
        c = i;
        read = () => i.value;
        write = (v) => {
          if (i.value !== String(v)) i.value = String(v);
        };
        keys(i, true);
        break;
      }
      case "multiline": {
        const t = el("textarea", "");
        t.rows = f.key === "notes" ? 18 : 4;
        c = t;
        read = () => t.value;
        write = (v) => {
          if (t.value !== String(v)) t.value = String(v);
        };
        keys(t, false);
        break;
      }
      case "text": {
        const i = el("input", "");
        i.type = "text";
        if (f.maxLength !== undefined) i.maxLength = f.maxLength;
        c = i;
        read = () => i.value;
        write = (v) => {
          if (i.value !== String(v)) i.value = String(v);
        };
        keys(i, true);
        const spec = f.browse;
        const browse = extras.browse;
        if (spec !== undefined && browse !== undefined) {
          // MUSHclient's Browse... puts the chosen file's path in the field,
          // saved as any edit of the field is.
          const b = button("Browse...", "config-browse", () => {
            void browse(spec, i.value).then((path) => {
              i.focus();
              if (path === null) return;
              i.value = path;
              on.finished(path);
            });
          });
          b.setAttribute("aria-haspopup", "dialog");
          after.push(b);
          if (spec.noSound === true) {
            const none = button("No sound", "config-no-sound", () => {
              i.value = NO_SOUND;
              on.finished(NO_SOUND);
            });
            after.push(none);
            // Disabled while there is no sound, as MUSHclient's is.
            afterState = (disabled) => {
              b.disabled = disabled;
              none.disabled = disabled || i.value === NO_SOUND || i.value === "";
            };
          } else afterState = (disabled) => (b.disabled = disabled);
        }
        break;
      }
    }
    c.id = id;
    if (!(c instanceof HTMLSelectElement)) c.spellcheck = false;
    name(c);
    if (commitsOn(f) === "finish") c.addEventListener("input", () => on.typed(read()));
    c.addEventListener("change", () => on.finished(read()));
    controls = [c];
    const label = labelText(f);
    const labelled =
      f.kind === "flag"
        ? el("label", "config-label flag", c, label)
        : label === ""
          ? c
          : el("label", "config-label", el("span", "config-label-text", label), c);
    element = el("span", `config-field kind-${f.kind}`, labelled, ...suffix, ...after, problem);
  }

  return {
    field: f,
    element,
    isError: false,
    update(show, said, value) {
      if (show.kind !== "control") return;
      if (value) write(show.value);
      for (const c of controls) {
        if ("disabled" in c) (c as HTMLInputElement).disabled = show.disabled;
      }
      afterState(show.disabled);
      problem.textContent = said ?? "";
      element.classList.toggle("invalid", said !== null);
      for (const c of controls) {
        if (said !== null) c.setAttribute("aria-invalid", "true");
        else c.removeAttribute("aria-invalid");
        describe(c);
      }
    },
  };
}

/** A field whose option the engine did not give: its sentence in its place. */
function errorView(f: ConfigField, problem: string): FieldView {
  return {
    field: f,
    element: el("span", "config-field config-error problem", problem),
    isError: true,
    update() {},
  };
}

/** The panel's page that draws one configuration page at a time. */
export class DomConfigForm {
  readonly element = el("section", "config-page");
  readonly #host: ConfigFormHost;
  readonly #message = new MessageLine("config-message");
  /** Where a save is said: the page's line, or an open dialog's (the page is inert behind it). */
  #live: MessageLine = this.#message;
  #page: ConfigPage | null = null;
  readonly #views = new Map<string, FieldView>();
  /** The engine's refusals, shown beside each field until it is sent again. */
  readonly #refused = new Map<string, string>();
  readonly #warning = el("p", "config-warning");
  readonly #refusal = el("div", "refusal");
  #actions: { button: HTMLButtonElement; enabledWhen: string | undefined }[] = [];
  /** The grid's places, by field key, shown or hidden by the page's view switch. */
  readonly #cells = new Map<string, HTMLElement>();
  /** The page's view switch is ticked (it starts unticked each time a page is shown). */
  #viewOn = false;
  /** The font families the engine holds, read each time a page with a font is shown. */
  #engineFonts: readonly { readonly name: string; readonly fixedPitch: boolean }[] = [];

  constructor(host: ConfigFormHost) {
    this.#host = host;
    this.#refusal.setAttribute("role", "alert");
    this.#refusal.hidden = true;
  }

  get #core(): PageCore {
    return this.#host.core;
  }

  /** The page shown, or null. */
  get page(): ConfigPage | null {
    return this.#page;
  }

  /** Shows a page: the options are read again first, since scripts change them unannounced. */
  async show(page: ConfigPage): Promise<void> {
    this.#page = page;
    this.#viewOn = false;
    this.#views.clear();
    this.#refused.clear();
    this.#message.clear();
    this.element.replaceChildren(el("p", "note", "Reading the world's options…"));
    const fonts = pageFields(page).some((f) => f.kind === "font")
      ? this.#core.requests.request<"fontFamilies">({ op: "fontFamilies" })
      : null;
    // The colour lists name the custom colours as the world now names them.
    const colours = namesCustomColours(page)
      ? this.#core.requests.request<"worldColours">({ op: "worldColours" })
      : null;
    await this.#core.loadWorldOptions();
    if (fonts !== null) {
      const reply = await fonts;
      // Without the engine's list, the browser's fonts and the world's own are still offered.
      this.#engineFonts = reply.outcome === "ok" ? reply.result.families : [];
    }
    let shown = page;
    if (colours !== null) {
      const reply = await colours;
      // Without the names, the lists keep the names a new world has.
      if (reply.outcome === "ok") {
        const enc = this.#core.view.encoding;
        const names = reply.result.colours.customNames.map((n) => decodeBytes(n, enc));
        shown = withCustomColourNames(page, names);
      }
    }
    if (this.#page === page) {
      this.#page = shown;
      this.#build();
    }
  }

  /** The engine's options changed (a save, a re-read): every field shows them, keeping typing. */
  refresh(): void {
    const page = this.#page;
    const current = this.#core.view.worldOptions;
    if (page === null) return;
    if (current === null) {
      this.#build();
      return;
    }
    const enc = this.#core.view.encoding;
    const fields = [...this.#views.values()].map((v) => v.field);
    const edits = this.#editsFor(page, fields);
    const value = valueGetter(pageFields(page), current, edits, enc);
    for (const v of this.#views.values()) {
      const show = showField(v.field, current, edits, enc, value);
      if ((show.kind === "error") !== v.isError) {
        this.#build();
        return;
      }
      const key = v.field.key;
      const drafted = page.commit === "field" && this.#host.drafts.has(page.id, key);
      const problem =
        page.commit === "field"
          ? (this.#host.drafts.problem(page.id, key) ?? this.#refused.get(key) ?? null)
          : (this.#refused.get(key) ?? null);
      v.update(show, problem, !drafted);
    }
    for (const a of this.#actions) {
      a.button.disabled = a.enabledWhen !== undefined && value(a.enabledWhen) !== true;
    }
    const warning = pageWarning(page, current, enc);
    this.#warning.textContent = warning ?? "";
    this.#warning.hidden = warning === null;
  }

  #editsFor(page: ConfigPage, fields: readonly ConfigField[]) {
    return page.commit === "button"
      ? this.#host.edits.of(page.id)
      : this.#host.drafts.of(
          page.id,
          fields.map((f) => f.key),
        );
  }

  #build(): void {
    const page = this.#page;
    if (page === null) return;
    this.#views.clear();
    this.#cells.clear();
    this.#actions = [];
    const current = this.#core.view.worldOptions;
    if (current === null) {
      this.element.replaceChildren(el("p", "note", "Open a world to change its settings."));
      return;
    }
    const enc = this.#core.view.encoding;
    const edits = this.#editsFor(page, pageFields(page));
    const value = valueGetter(pageFields(page), current, edits, enc);
    const draw = (blocks: readonly FormBlock[]): HTMLElement[] =>
      blocks.map((b) => {
        if (b.kind === "group") {
          return el("fieldset", "config-group", el("legend", "", b.name), ...draw(b.blocks));
        }
        return el(
          "div",
          "config-row",
          ...b.fields.map((f) => this.#view(page, f, current, edits, value)),
        );
      });
    const form = el("form", "config-form");
    form.noValidate = true;
    form.append(...(page.lead ?? []).map((n) => el("p", "note config-note", n)));
    const grid = page.grid;
    if (grid !== undefined) form.append(this.#grid(page, grid, current, edits, value));
    const lined = page.fields.filter((f) => grid?.cells[f.key] === undefined);
    form.append(...draw(formLayout(lined, page.groupParents)));
    if (page.view !== undefined) form.append(this.#viewSwitch(page, page.view));
    if ((page.dialogs ?? []).length > 0) {
      form.append(
        el(
          "div",
          "config-buttons",
          ...(page.dialogs ?? []).map((d) => {
            const b = button(d.button, "config-dialog-open", () => this.#openDialog(page, d, b));
            b.setAttribute("aria-haspopup", "dialog");
            return b;
          }),
        ),
      );
    }
    for (const a of page.actions ?? []) {
      const b = button(a.label, "config-action", () => this.#fill(page, a.fills));
      this.#actions.push({ button: b, enabledWhen: a.enabledWhen });
      form.append(el("div", "config-buttons", b));
    }
    form.append(...(page.notes ?? []).map((n) => el("p", "note config-note", n)));
    this.#warning.hidden = true;
    form.append(this.#warning, this.#refusal);
    if (page.commit === "button") {
      const save = el("button", "config-save", "Save");
      save.type = "submit";
      form.append(
        el(
          "div",
          "form-buttons",
          save,
          button("Discard changes", "config-discard", () => this.#discard(page)),
        ),
      );
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        void this.save();
      });
    } else {
      form.addEventListener("submit", (e) => e.preventDefault());
    }
    this.#refusal.hidden = true;
    this.element.replaceChildren(el("h3", "", page.caption), form, this.#message.element);
    this.refresh();
  }

  /** The page's fields that sit in a grid, each in its place, and the group box drawn round some. */
  #grid(
    page: ConfigPage,
    grid: PageGrid,
    current: NonNullable<PageCore["view"]["worldOptions"]>,
    edits: ReturnType<ConfigEdits["of"]>,
    value: ReturnType<typeof valueGetter>,
  ): HTMLElement {
    const box = el("div", "config-grid");
    if (grid.box !== undefined) {
      const b = grid.box;
      const frame = el("div", "config-grid-box", el("span", "config-grid-box-label", b.label));
      frame.style.gridRow = `${b.rows[0]} / ${b.rows[1] + 1}`;
      frame.style.gridColumn = `${b.columns[0]} / ${b.columns[1] + 1}`;
      box.append(frame);
    }
    for (const f of page.fields) {
      const cell = grid.cells[f.key];
      if (cell === undefined) continue;
      const place = el("div", "config-grid-cell", this.#view(page, f, current, edits, value));
      place.style.gridRow = String(cell.row);
      place.style.gridColumn = `${cell.column} / span ${cell.span ?? 1}`;
      this.#cells.set(f.key, place);
      box.append(place);
    }
    this.#showView(page);
    return box;
  }

  /** The tick that swaps which fields show; it changes no option. */
  #viewSwitch(page: ConfigPage, view: PageView): HTMLElement {
    const tick = el("input", "config-view");
    tick.type = "checkbox";
    tick.checked = this.#viewOn;
    tick.addEventListener("change", () => {
      this.#viewOn = tick.checked;
      this.#showView(page);
    });
    return el("div", "config-row", el("label", "config-label flag", tick, view.label));
  }

  /** Shows the grid's fields the view switch asks for, and hides the others. */
  #showView(page: ConfigPage): void {
    const shown = new Set(shownFields(page, this.#viewOn).map((f) => f.key));
    for (const [key, place] of this.#cells) place.hidden = !shown.has(key);
  }

  #view(
    page: ConfigPage,
    f: ConfigField,
    current: NonNullable<PageCore["view"]["worldOptions"]>,
    edits: ReturnType<ConfigEdits["of"]>,
    value: ReturnType<typeof valueGetter>,
  ): HTMLElement {
    const show = showField(f, current, edits, this.#core.view.encoding, value);
    const view =
      show.kind === "error"
        ? errorView(f, show.problem)
        : fieldView(f, `config-${page.id}-${f.key}`, this.#handlers(page, f), {
            fonts: (current) => fontChoices(this.#engineFonts, measuredBrowserFonts(), current),
            browse: (spec, current) => chooseFile(this.#core, spec, current),
          });
    this.#views.set(f.key, view);
    return view.element;
  }

  #handlers(page: ConfigPage, f: ConfigField): FieldHandlers {
    const h = this.#host;
    if (page.commit === "button") {
      return {
        typed: (v) => {
          h.edits.set(page.id, f.key, v);
          h.editsChanged();
        },
        finished: (v) => {
          h.edits.set(page.id, f.key, v);
          h.editsChanged();
          this.refresh();
        },
        escape: () => false,
      };
    }
    return {
      typed: (v) => h.drafts.typed(page.id, f.key, v),
      finished: (v) => void this.#commit(page, f, v),
      escape: () => {
        const had = h.drafts.has(page.id, f.key) || this.#refused.has(f.key);
        h.drafts.drop(page.id, f.key);
        this.#refused.delete(f.key);
        this.refresh();
        return had;
      },
    };
  }

  /** Saves one field of a page that saves as it goes, after any send before it. */
  #commit(page: ConfigPage, f: ConfigField, v: ConfigValue): Promise<void> {
    const h = this.#host;
    if (commitsOn(f) === "change") h.drafts.typed(page.id, f.key, v);
    return h.queue.run(async () => {
      const current = this.#core.view.worldOptions;
      if (current === null) return;
      this.#refused.delete(f.key);
      const c = fieldCommit(page, { [f.key]: v }, current, this.#core.view.encoding);
      const settled = (): void => {
        // Typing that went on while the send was out stays in the field.
        const now = h.drafts.value(page.id, f.key);
        if (now === undefined || sameValue(now, v)) h.drafts.drop(page.id, f.key);
      };
      if (c.kind === "nothing") settled();
      else if (c.kind === "invalid") {
        h.drafts.invalid(page.id, f.key, v, c.problem);
        this.#live.say(c.problem, "problem");
      } else {
        const o = await this.#core.changeOptions(c.changes);
        settled();
        if (o.problem !== null) this.#refused.set(f.key, `Not changed: ${o.problem}`);
        this.#tell(this.#live, fieldSavedWords(f, o));
      }
      if (this.#page === page) this.refresh();
    });
  }

  /** A button that fills fields: saved in one send, or kept as edits on a waiting page. */
  #fill(page: ConfigPage, fills: Readonly<Record<string, string>>): void {
    const h = this.#host;
    if (page.commit === "button") {
      h.edits.fill(page.id, fills);
      h.editsChanged();
      this.refresh();
      return;
    }
    void h.queue.run(async () => {
      const current = this.#core.view.worldOptions;
      if (current === null) return;
      const c = fieldCommit(page, fills, current, this.#core.view.encoding);
      if (c.kind === "invalid") this.#live.say(c.problem, "problem");
      else if (c.kind === "send") {
        const o = await this.#core.changeOptions(c.changes);
        for (const k of Object.keys(fills)) h.drafts.drop(page.id, k);
        this.#tell(this.#live, savedWords(o));
      }
      if (this.#page === page) this.refresh();
    });
  }

  /** A save's words on a message line; nothing (the line cleared) when it shows itself. */
  #tell(line: MessageLine, words: { readonly text: string; readonly ok: boolean } | null): void {
    if (words === null) line.clear();
    else line.say(words.text, words.ok ? "done" : "problem");
  }

  /** A dialog a page's button opens: modal, its fields saved as they are finished with. */
  #openDialog(page: ConfigPage, d: ConfigDialog, opener: HTMLButtonElement): void {
    const current = this.#core.view.worldOptions;
    if (current === null) return;
    const box = el("dialog", "config-dialog");
    const heading = el("h2", "", d.caption);
    heading.id = `config-dialog-${d.id}`;
    box.setAttribute("aria-labelledby", heading.id);
    const enc = this.#core.view.encoding;
    const edits = this.#editsFor(page, pageFields(page));
    const value = valueGetter(pageFields(page), current, edits, enc);
    const rows = formLayout(d.fields).map((b) => {
      const draw = (x: FormBlock): HTMLElement =>
        x.kind === "group"
          ? el("fieldset", "config-group", el("legend", "", x.name), ...x.blocks.map(draw))
          : el(
              "div",
              "config-row",
              ...x.fields.map((f) => this.#view(page, f, current, edits, value)),
            );
      return draw(b);
    });
    const live = new MessageLine("config-message");
    const close = button("Close", "config-dialog-close", () => box.close());
    box.append(
      heading,
      ...(d.notes ?? []).map((n) => el("p", "note", n)),
      el("form", "config-form", ...rows),
      el("div", "form-buttons", close),
      live.element,
    );
    this.#live = live;
    box.addEventListener("close", () => {
      this.#live = this.#message;
      for (const f of d.fields) this.#views.delete(f.key);
      box.remove();
      opener.focus();
    });
    document.body.append(box);
    box.showModal();
    this.refresh();
    box.querySelector<HTMLElement>("input, select, textarea")?.focus();
  }

  /** Save on a page that waits for it: the page's rules first, then only what changed. */
  async save(): Promise<"saved" | "stopped"> {
    const page = this.#page;
    const current = this.#core.view.worldOptions;
    if (page === null || page.commit !== "button") return "saved";
    if (current === null) {
      this.#message.say("The world has closed; nothing was changed.", "problem");
      return "stopped";
    }
    const h = this.#host;
    const plan = savePlan(page, current, h.edits.of(page.id), this.#core.view.encoding);
    const refuse = (text: string): "stopped" => {
      this.#refusal.replaceChildren(el("p", "", text));
      this.#refusal.hidden = false;
      return "stopped";
    };
    this.#refusal.hidden = true;
    if (plan.kind === "refused") return refuse(plan.problem);
    if (plan.kind === "nothing") {
      h.edits.clear(page.id);
      h.editsChanged();
      this.#message.clear();
      this.refresh();
      return "saved";
    }
    const o = await h.queue.run(() => this.#core.changeOptions(plan.changes));
    if (o.problem !== null) return refuse(`The engine refused this: ${o.problem}`);
    h.edits.clear(page.id);
    h.editsChanged();
    this.#tell(this.#message, savedWords(o));
    this.refresh();
    return "saved";
  }

  #discard(page: ConfigPage): void {
    this.#host.edits.clear(page.id);
    this.#host.editsChanged();
    this.#refusal.hidden = true;
    this.#message.clear();
    this.refresh();
  }
}

/**
 * Switches saved at once, as the item lists' Enabled ticks are: the item
 * lists' master switches and the keypad switch. A stored switch is shown
 * disabled with its reason beside it.
 */
export class DomSwitches {
  readonly element = el("div", "config-switches");
  readonly #core: PageCore;
  readonly #queue: CommitQueue;
  readonly #fields: readonly ConfigField[];
  readonly #message = new MessageLine("config-message");
  readonly #views = new Map<string, FieldView>();

  constructor(core: PageCore, queue: CommitQueue, fields: readonly ConfigField[], id: string) {
    this.#core = core;
    this.#queue = queue;
    this.#fields = fields;
    const row = el("div", "config-row");
    for (const f of fields) {
      const view = fieldView(f, `switch-${id}-${f.key}`, {
        typed: () => {},
        finished: (v) => void this.#send(f, v === true),
        escape: () => false,
      });
      this.#views.set(f.key, view);
      row.append(view.element);
    }
    this.element.append(row, this.#message.element);
    this.refresh();
  }

  /** Shows the engine's values; hidden while no options are known. */
  refresh(): void {
    const current = this.#core.view.worldOptions;
    this.element.hidden = current === null;
    if (current === null) return;
    const enc = this.#core.view.encoding;
    const value = valueGetter(this.#fields, current, {}, enc);
    for (const v of this.#views.values()) {
      v.update(showField(v.field, current, {}, enc, value), null, true);
    }
  }

  #send(f: ConfigField, on: boolean): Promise<void> {
    return this.#queue.run(async () => {
      const current = this.#core.view.worldOptions;
      if (current === null) return;
      const changes = switchChange(f, on, current, this.#core.view.encoding);
      if (Object.keys(changes).length > 0) {
        const o = await this.#core.changeOptions(changes);
        const words = switchWords(f, on, o);
        if (words === null) this.#message.clear();
        else this.#message.say(words.text, words.ok ? "done" : "problem");
      }
      this.refresh();
    });
  }
}
