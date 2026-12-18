// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The dialogs' DOM, one builder per request kind. Each dialog names who is
// asking, can always be dismissed (its close button, Cancel, or Escape), and is
// not modal: the stop control and the output stay usable while it is open.
// The values answered are made by dialogs.ts.

import type { AskMessage, AskRequest } from "../protocol/ask.ts";
import type { Encoding } from "../protocol/envelope.ts";
import type { DialogResult, MenuNode } from "./dialogs.ts";
import {
  acceptFor,
  askerLabel,
  askText,
  choiceAnswer,
  choiceOrder,
  colourAnswer,
  fontAnswer,
  localFileAnswer,
  menuAnswer,
  menuTree,
  MSGBOX_ICON_SVG,
  msgboxAnswer,
  msgboxButtons,
  msgboxRow,
  multiAnswer,
  textAnswer,
} from "./dialogs.ts";
import { cssToRgb, decodeBytes, rgbToCss } from "./text.ts";
import { FILTER_ROUND_WAIT_MS, filterBody, filterContinues } from "./dom-filterpicker.ts";

type Answer = (result: DialogResult) => void;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, string>> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) if (v !== undefined) e.setAttribute(k, v);
  e.append(...children);
  return e;
}

function button(label: string, onClick: () => void, cls = ""): HTMLButtonElement {
  const b = el("button", { type: "button", class: cls }, label);
  b.addEventListener("click", onClick);
  return b;
}

/**
 * Shows the dialog for an ask in `host` and returns a function that removes
 * it. `answer` is called once, with the player's answer or "cancelled".
 * `origin` is the output area's place on the page, for menus.
 */
export function showDialog(
  host: HTMLElement,
  ask: AskMessage,
  encoding: Encoding,
  answer: Answer,
  origin: { readonly left: number; readonly top: number },
): () => void {
  let done = false;
  const once: Answer = (r) => {
    if (done) return;
    done = true;
    answer(r);
  };
  const cancel = (): void => once({ status: "cancelled" });
  const text = (b: Uint8Array): string => askText(ask, b, encoding);
  const req = ask.request;

  const box = el("div", { class: `dialog ${req.type}`, role: "dialog", "aria-modal": "false" });
  const titleText = "title" in req ? text(req.title) : titleOf(req);
  const title = el("span", { class: "title", id: `ask-${ask.id}-title` }, titleText || "WebMUSH");
  box.setAttribute("aria-labelledby", title.id);
  box.append(
    el("header", {}, title, button("×", cancel, "dismiss")),
    el("p", { class: "asker" }, askerLabel(ask.from, encoding)),
  );
  if (req.type === "msgbox") {
    // The icon at the left of the message, level with its first line.
    const parts = {
      icon: el("span", { class: `icon msgbox-${req.icon}`, "aria-hidden": "true" }),
      message: el("p", { class: "message" }, text(req.message)),
    };
    parts.icon.innerHTML = MSGBOX_ICON_SVG[req.icon];
    box.append(el("div", { class: "msgbox-row" }, ...msgboxRow(req.icon).map((k) => parts[k])));
  } else if ("message" in req) box.append(el("p", { class: "message" }, text(req.message)));
  const footer = el("footer");
  const body = buildBody(req, encoding, text, once, cancel, footer);
  // Fields are named by the dialog's message (or title) for screen readers.
  const label = "message" in req ? text(req.message) : titleText;
  for (const f of body.querySelectorAll("input, textarea, select")) {
    if (!f.hasAttribute("aria-label")) f.setAttribute("aria-label", label);
  }
  box.append(body, footer);
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  });
  if (req.type === "menu" && req.place === "input") {
    // `Menu`: just above the input line (`origin`), at its left.
    box.classList.add("at-point");
    box.style.left = `${origin.left}px`;
    box.style.bottom = `${Math.max(0, innerHeight - origin.top)}px`;
  } else if (req.type === "menu") {
    box.classList.add("at-point");
    box.style.left = `${origin.left + req.x}px`;
    box.style.top = `${origin.top + req.y}px`;
  }
  host.replaceChildren(box);
  const focus =
    box.querySelector<HTMLElement>("[data-default]") ??
    box.querySelector<HTMLElement>("input, textarea, select, footer button");
  focus?.focus();
  return () => {
    done = true;
    // A filter picker waiting for its next round stays until that round
    // replaces it, so what the player types meanwhile lands in its box.
    if (req.type === "filter" && filterContinues()) {
      setTimeout(() => box.remove(), FILTER_ROUND_WAIT_MS);
      return;
    }
    box.remove();
  };
}

function titleOf(req: AskRequest): string {
  switch (req.type) {
    case "colour":
      return "Choose a colour";
    case "font":
      return "Choose a font";
    case "menu":
      return "Menu";
    case "clipboard":
      return "Clipboard";
    default:
      return "";
  }
}

/** OK and Cancel, with labels the script may have set. */
function okCancel(
  footer: HTMLElement,
  ok: () => void,
  cancel: () => void,
  labels: { ok?: string; cancel?: string } = {},
): void {
  footer.append(
    button(labels.ok || "OK", ok, "ok"),
    button(labels.cancel || "Cancel", cancel, "cancel"),
  );
}

function buildBody(
  req: AskRequest,
  encoding: Encoding,
  text: (b: Uint8Array) => string,
  answer: Answer,
  cancel: () => void,
  footer: HTMLElement,
): HTMLElement {
  const body = el("div", { class: "body" });
  switch (req.type) {
    case "msgbox": {
      msgboxButtons(req.buttons).forEach((word, i) => {
        const b = button(word[0]?.toUpperCase() + word.slice(1), () => answer(msgboxAnswer(word)));
        if (i + 1 === req.defaultButton) b.dataset["default"] = "";
        footer.append(b);
      });
      return body;
    }
    case "inputbox":
    case "editbox": {
      const field =
        req.type === "inputbox"
          ? el("input", { type: "text" })
          : el("textarea", { rows: "8", cols: "60" });
      field.value = text(req.default);
      if (req.extra.maxLength > 0) field.maxLength = req.extra.maxLength;
      field.readOnly = req.extra.readOnly;
      const font = decodeBytes(req.font, encoding);
      if (font !== "") field.style.fontFamily = font;
      if (req.fontSize > 0 && font !== "") field.style.fontSize = `${req.fontSize}pt`;
      const ok = (): void => answer(textAnswer(field.value, encoding, req.extra.maxLength));
      if (req.type === "inputbox") {
        field.addEventListener("keydown", (e) => {
          if ((e as KeyboardEvent).key === "Enter" && !req.extra.noDefault) ok();
        });
      }
      if (req.validate) {
        body.append(el("p", { class: "note" }, "This script checks answers itself."));
      }
      body.append(field);
      okCancel(footer, ok, cancel, {
        ok: text(req.extra.okLabel),
        cancel: text(req.extra.cancelLabel),
      });
      return body;
    }
    case "listbox":
    case "choose":
    case "multilistbox": {
      const multi = req.type === "multilistbox";
      const select = el("select", req.type === "choose" ? {} : { size: "10" });
      select.multiple = multi;
      const defaults =
        req.type === "multilistbox"
          ? new Set(req.defaults)
          : new Set(req.default === null ? [] : [req.default]);
      for (const i of choiceOrder(req.choices, encoding)) {
        const c = req.choices[i];
        if (c === undefined) continue;
        const option = el("option", { value: String(i) }, text(c.value));
        option.selected = defaults.has(i);
        select.append(option);
      }
      if (req.type === "choose" && defaults.size === 0) select.selectedIndex = -1;
      const ok = (): void => {
        const chosen = [...select.selectedOptions].map((o) => Number(o.value));
        answer(multi ? multiAnswer(chosen) : choiceAnswer(chosen[0] ?? null));
      };
      if (!multi) select.addEventListener("dblclick", ok);
      body.append(select);
      okCancel(footer, ok, cancel);
      return body;
    }
    case "colour": {
      const input = el("input", { type: "color" });
      input.value = rgbToCss(req.suggested ?? 0);
      body.append(input);
      okCancel(footer, () => answer(colourAnswer(input.value)), cancel);
      return body;
    }
    case "font": {
      const name = el("input", { type: "text" });
      name.value = text(req.name);
      const size = el("input", { type: "number", min: "1", max: "200", step: "1" });
      size.value = String(req.size);
      const colour = el("input", { type: "color" });
      colour.value = rgbToCss(req.colour);
      const flag = (label: string): HTMLInputElement => {
        const box = el("input", { type: "checkbox" });
        body.append(el("label", {}, box, ` ${label}`));
        return box;
      };
      body.append(
        el("label", {}, "Font ", name),
        el("label", {}, " Size ", size),
        el("label", {}, " Colour ", colour),
        el("br"),
      );
      const bold = flag("Bold");
      const italic = flag("Italic");
      const underline = flag("Underline");
      const strikeout = flag("Strike-out");
      okCancel(
        footer,
        () =>
          answer(
            fontAnswer(
              {
                name: name.value,
                size: Number(size.value) || req.size,
                colour: cssToRgb(colour.value),
                bold: bold.checked,
                italic: italic.checked,
                underline: underline.checked,
                strikeout: strikeout.checked,
              },
              encoding,
            ),
          ),
        cancel,
      );
      return body;
    }
    case "file":
    case "folder": {
      const input = el("input", { type: "text" });
      const ext = req.type === "file" ? text(req.defaultExtension) : "";
      const name = text(req.defaultName);
      input.value = ext !== "" && name !== "" && !name.includes(".") ? `${name}.${ext}` : name;
      const what = req.type === "folder" ? "a folder" : req.save ? "a name to save as" : "a file";
      body.append(
        el("p", { class: "note" }, `Type the path of ${what} in WebMUSH's storage.`),
        input,
      );
      if (req.type === "file" && req.filters.length > 0) {
        const list = req.filters.map((f) => `${text(f.description)} (*.${text(f.suffix)})`);
        body.append(el("p", { class: "note" }, `Types: ${list.join(", ")}`));
      }
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") answer(textAnswer(input.value, encoding));
      });
      okCancel(footer, () => answer(textAnswer(input.value, encoding)), cancel);
      return body;
    }
    case "menu": {
      body.append(
        menuList(menuTree(req.entries, encoding), (n) => answer(menuAnswer(n)), req.selected),
      );
      footer.append(button("Cancel", cancel, "cancel"));
      return body;
    }
    case "clipboard": {
      const area = el("textarea", { rows: "4", cols: "50", placeholder: "Or paste here" });
      const status = el("p", { class: "note" }, "A script asks for the clipboard's text.");
      const paste = button("Paste from clipboard", () => {
        navigator.clipboard.readText().then(
          (t) => answer(textAnswer(t, encoding)),
          () => {
            status.textContent = "The browser refused. Paste into the box, then OK.";
            area.focus();
          },
        );
      });
      paste.dataset["default"] = "";
      body.append(status, paste, area);
      okCancel(footer, () => answer(textAnswer(area.value, encoding)), cancel);
      return body;
    }
    case "localFile": {
      const input = el("input", { type: "file" });
      const accept = acceptFor(req.filters, encoding);
      if (accept !== "") input.accept = accept;
      body.append(input);
      okCancel(
        footer,
        () => {
          const file = input.files?.[0];
          if (file === undefined) return;
          void file
            .arrayBuffer()
            .then((data) => answer(localFileAnswer(file.name, new Uint8Array(data), encoding)));
        },
        cancel,
      );
      return body;
    }
    case "filter":
      return filterBody(req, encoding, answer, cancel, footer);
    case "web":
      throw new Error("a web request is never a dialog");
  }
}

function menuList(
  nodes: readonly MenuNode[],
  choose: (n: number) => void,
  selected?: number,
): HTMLElement {
  const ul = el("ul", { class: "menu", role: "menu" });
  for (const node of nodes) {
    if (node.type === "separator") {
      ul.append(el("li", { class: "separator", role: "separator" }));
    } else if (node.type === "submenu") {
      ul.append(
        el("li", { class: "submenu" }, node.label, menuList(node.children, choose, selected)),
      );
    } else {
      const n = node.number;
      const b = button(`${node.checked ? "✓ " : ""}${node.label}`, () => {
        if (n !== null) choose(n);
      });
      b.disabled = n === null;
      // The item the script named as the default has the focus first.
      if (n !== null && n === selected) b.dataset["default"] = "";
      b.setAttribute("role", "menuitem");
      ul.append(el("li", {}, b));
    }
  }
  return ul;
}
