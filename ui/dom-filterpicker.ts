// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The filter picker's DOM (`utils.filterpicker`): a filter box over a list.
// Typing narrows the list; a choice is made with OK, Enter, or a
// double-click; Down moves from the filter box into the list. When the script
// filters with its own function, each change of the filter box goes to the
// engine and the dialog comes back with the new list (the next round): the
// box keeps what was typed meanwhile, and where the caret was.

import type { FilterAsk } from "../protocol/ask.ts";
import type { Encoding } from "../protocol/envelope.ts";
import type { DialogResult } from "./dialogs.ts";
import { filterChanged, filterChoice, listed, selectedAtFirst } from "./filterpicker.ts";
import { decodeBytes } from "./text.ts";

/** The filter box of the dialog that last sent its text to be filtered, for the next round. */
let carried: HTMLInputElement | null = null;

/**
 * How long a filter picker that sent its text stays on the page waiting for
 * the next round (which normally comes within milliseconds) before it goes.
 */
export const FILTER_ROUND_WAIT_MS = 1000;

/** Whether the filter picker last shown sent its text and waits for the next round. */
export function filterContinues(): boolean {
  return carried !== null;
}

/** The body of a filter picker; OK and Cancel go in `footer`. */
export function filterBody(
  req: FilterAsk,
  encoding: Encoding,
  answer: (result: DialogResult) => void,
  cancel: () => void,
  footer: HTMLElement,
): HTMLElement {
  const body = document.createElement("div");
  body.className = "body";
  const box = document.createElement("input");
  box.type = "text";
  box.className = "filter-box";
  box.spellcheck = false;
  box.autocomplete = "off";
  box.setAttribute("aria-label", "Filter");
  box.dataset["default"] = "";
  box.value = decodeBytes(req.filter, encoding);
  const list = document.createElement("select");
  list.size = 12;
  list.className = "filter-list";
  list.setAttribute("aria-label", "Choices");
  const ok = document.createElement("button");
  ok.type = "button";
  ok.className = "ok";
  ok.textContent = "OK";
  const no = document.createElement("button");
  no.type = "button";
  no.className = "cancel";
  no.textContent = "Cancel";
  footer.append(ok, no);
  const label = document.createElement("label");
  label.append("Filter ", box);
  body.append(label, list);

  const fill = (): void => {
    const shown = listed(req, box.value, encoding);
    const selected = selectedAtFirst(req, shown, box.value, encoding);
    list.replaceChildren(
      ...shown.map((i) => {
        const option = document.createElement("option");
        option.value = String(i);
        option.textContent = decodeBytes(req.choices[i]!.value, encoding);
        option.selected = i === selected;
        return option;
      }),
    );
    if (selected === null) list.selectedIndex = -1;
    ok.disabled = list.selectedIndex < 0;
  };
  const choose = (): void => {
    const option = list.selectedOptions[0];
    if (option !== undefined) answer(filterChoice(Number(option.value)));
  };

  ok.addEventListener("click", choose);
  no.addEventListener("click", cancel);
  list.addEventListener("change", () => {
    ok.disabled = list.selectedIndex < 0;
  });
  list.addEventListener("dblclick", choose);
  list.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      choose();
    }
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      choose();
    } else if (e.key === "ArrowDown" && list.options.length > 0) {
      e.preventDefault();
      if (list.selectedIndex < 0) list.selectedIndex = 0;
      ok.disabled = false;
      list.focus();
    }
  });
  const refilter = (): void => {
    if (req.shown === null) {
      fill();
      return;
    }
    carried = box;
    answer(filterChanged(box.value, encoding));
  };
  box.addEventListener("input", refilter);

  fill();
  // A later round: keep what was typed in the box after it was sent.
  const before = req.round > 0 ? carried : null;
  carried = null;
  if (before !== null) {
    if (before.value !== box.value) {
      box.value = before.value;
      queueMicrotask(refilter);
    }
    const start = before.selectionStart,
      end = before.selectionEnd;
    queueMicrotask(() => {
      if (start !== null && end !== null) box.setSelectionRange(start, end);
    });
  }
  return body;
}
