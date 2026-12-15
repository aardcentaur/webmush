// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The input line's DOM while the MUD has turned echo off (noecho.ts holds
// the rules): the browser's undo and redo, its context menu (whose look up,
// search and speak act on the selected text), and the hint that tells a
// screen reader why the line is masked.

import type { InputMask } from "./noecho.ts";

/**
 * Empties the line and drops its undo and redo steps. Chromium keeps a
 * line's undo steps when its value is set, and its redo then puts typed
 * text back; taking the element out of the document and putting it back
 * drops them. The focus and the caret come back as they were.
 */
export function clearLine(input: HTMLInputElement): void {
  const focused = input.ownerDocument.activeElement === input;
  input.value = "";
  const parent = input.parentNode;
  if (parent !== null) {
    const next = input.nextSibling;
    input.remove();
    parent.insertBefore(input, next);
  }
  if (focused) input.focus({ preventScroll: true });
}

/** Refuses undo and redo, and the context menu, while the mask's rules say so. */
export function guardMaskedLine(input: HTMLInputElement, mask: InputMask): void {
  input.addEventListener("beforeinput", (e) => {
    if (!mask.edit(e.inputType)) e.preventDefault();
  });
  // A keyboard undo or redo that the browser does not report as an edit.
  input.addEventListener("keydown", (e) => {
    const key = e.key.toLowerCase();
    const undoKey = (e.ctrlKey || e.metaKey) && !e.altKey && (key === "z" || key === "y");
    if (undoKey && !mask.edit(e.shiftKey || key === "y" ? "historyRedo" : "historyUndo")) {
      e.preventDefault();
    }
  });
  input.addEventListener("contextmenu", (e) => {
    if (!mask.canMenu) e.preventDefault();
  });
}

/** Links the hint to the line for screen readers only while it is shown. */
export function describeMasked(input: HTMLInputElement, hint: HTMLElement, on: boolean): void {
  if (hint.id === "") hint.id = "command-masked-hint";
  hint.hidden = !on;
  if (on) input.setAttribute("aria-describedby", hint.id);
  else input.removeAttribute("aria-describedby");
}
