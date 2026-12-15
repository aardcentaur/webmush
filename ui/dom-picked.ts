// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Taking files from the player: dropped on a part of the page (folders
// walked, each file with its folder), picked in the browser's file picker,
// or a folder chosen in its folder picker. What is gathered and how is in
// picked.ts.

import { el } from "./dom-kit.ts";
import type { DroppedEntry, Gathering, Unreadable } from "./picked.ts";
import {
  gatherDropped,
  gatherLoose,
  gatherPicked,
  unreadableLine,
  unreadableText,
} from "./picked.ts";

/**
 * Lets the player drop files and folders on `target`; `take` gets what
 * the drop gives, once its folders have been walked.
 */
export function acceptDrops(
  target: HTMLElement,
  take: (g: Promise<Gathering<File>>) => void,
): void {
  const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") === true;
  target.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer !== null) e.dataTransfer.dropEffect = "copy";
    target.classList.add("dropping");
  });
  target.addEventListener("dragleave", (e) => {
    if (e.target === target) target.classList.remove("dropping");
  });
  target.addEventListener("drop", (e) => {
    target.classList.remove("dropping");
    if (!hasFiles(e) || e.dataTransfer === null) return;
    e.preventDefault();
    const g = dropped(e.dataTransfer);
    if (g !== null) take(g);
  });
}

/**
 * What a drop holds. The entries must be taken while the drop event runs
 * (the browser empties the drop's items afterwards); the walk itself runs
 * after. Null when the drop holds no file.
 */
function dropped(dt: DataTransfer): Promise<Gathering<File>> | null {
  const entries: DroppedEntry<File>[] = [];
  const loose: File[] = [];
  for (const item of [...dt.items]) {
    if (item.kind !== "file") continue;
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    if (entry !== null) {
      entries.push(entry as unknown as DroppedEntry<File>);
      continue;
    }
    const file = item.getAsFile();
    if (file !== null) loose.push(file);
  }
  if (entries.length === 0 && loose.length === 0) {
    // A browser without the drop's items: its files, each on its own.
    const files = [...dt.files];
    return files.length === 0 ? null : Promise.resolve(gatherLoose(files));
  }
  return gatherDropped(entries, loose);
}

/**
 * A hidden file input: the browser's file picker (`folder` false, any
 * number of files, `accept` naming the usual kinds), or its folder picker
 * (`folder` true: every file below the chosen folder, with its path).
 * `take` gets what was picked.
 */
export function pickerInput(
  cls: string,
  folder: boolean,
  accept: string,
  take: (g: Gathering<File>) => void,
): HTMLInputElement {
  const input = document.createElement("input");
  input.className = cls;
  input.type = "file";
  input.multiple = true;
  input.hidden = true;
  if (folder) input.webkitdirectory = true;
  else input.accept = accept;
  input.addEventListener("change", () => {
    const files = [...(input.files ?? [])];
    input.value = "";
    if (files.length === 0) return;
    take(folder ? gatherPicked(files) : gatherLoose(files));
  });
  return input;
}

/** What could not be read, as a sentence and a list; nothing when everything was read. */
export function unreadableList(u: readonly Unreadable[]): HTMLElement[] {
  const said = unreadableText(u);
  if (said === null) return [];
  return [
    el("p", "problem import-unreadable-said", said),
    el("ul", "import-unreadable", ...u.map((x) => el("li", "", unreadableLine(x)))),
  ];
}
