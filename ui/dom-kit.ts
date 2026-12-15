// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Small DOM helpers the page's files share.

import type { IconName } from "./icons.ts";
import { ICON_SVG, ICONS } from "./icons.ts";

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls !== "") e.className = cls;
  e.append(...children);
  return e;
}

export function button(label: string, cls: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

/**
 * A box of text the player can select and copy, with a Copy button: for
 * reasons a plugin did not load, which the player may want to keep or send.
 */
export function copyBox(cls: string, text: string): HTMLElement {
  const area = el("textarea", "copy-text");
  area.readOnly = true;
  area.value = text;
  area.rows = Math.min(14, Math.max(3, text.split("\n").length + 1));
  area.spellcheck = false;
  const said = el("span", "copy-said");
  const copy = button("Copy", "copy-button", () => {
    area.select();
    const done = (ok: boolean) =>
      (said.textContent = ok ? "Copied." : "Select the text and copy it.");
    if (navigator.clipboard === undefined) done(false);
    else
      navigator.clipboard.writeText(text).then(
        () => done(true),
        () => done(false),
      );
  });
  return el("div", `copy-box ${cls}`, area, el("div", "copy-row", copy, said));
}

/**
 * What the engine logged about a failure, behind a "Details" disclosure that
 * starts closed, in a box the player can select and copy; nothing when there
 * is no detail.
 */
export function detailsBox(detail: string | null): HTMLElement[] {
  if (detail === null || detail === "") return [];
  return [
    el("details", "failure-details", el("summary", "", "Details"), copyBox("detail", detail)),
  ];
}

/**
 * The files a plugin asked for and did not get, under their heading, behind
 * a disclosure that starts closed, in a box the player can select and copy;
 * nothing when there are none.
 */
export function missingBox(heading: string, text: string | null): HTMLElement[] {
  if (text === null || text === "") return [];
  return [el("details", "missing-files", el("summary", "", heading), copyBox("missing", text))];
}

/**
 * An icon of icons.ts as inline SVG, 16 CSS pixels square, drawn in the
 * text's colour and hidden from assistive technology (the control it is in
 * carries the words).
 */
export function icon(name: IconName): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries(ICON_SVG)) svg.setAttribute(k, v);
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("icon");
  for (const d of ICONS[name]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/**
 * A modal question with a few buttons, as the About box is modal: the
 * keyboard stays inside it while it is open, the first button (or the one
 * at `focus`, the default answer) has the focus, and Escape answers null.
 * Resolves with the chosen button's value.
 */
export function askModal(
  title: string,
  message: string,
  choices: readonly { readonly label: string; readonly value: string }[],
  focus = 0,
): Promise<string | null> {
  const box = el("dialog", "page-question");
  const heading = el("h2", "", title);
  heading.id = `page-question-${Date.now()}`;
  box.setAttribute("aria-labelledby", heading.id);
  return new Promise((resolve) => {
    let answer: string | null = null;
    const buttons = choices.map((c) =>
      button(c.label, "page-question-button", () => {
        answer = c.value;
        box.close();
      }),
    );
    box.append(heading, el("p", "", message), el("div", "form-buttons", ...buttons));
    box.addEventListener("close", () => {
      box.remove();
      resolve(answer);
    });
    document.body.append(box);
    box.showModal();
    (buttons[focus] ?? buttons[0])?.focus();
  });
}
