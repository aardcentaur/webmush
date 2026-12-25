// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The panel shown when the engine opened the player's files only to copy
// them out: one message and one action, the download, then what the
// download holds. The words and the steps are in exportonly.ts.

import type { PageCore } from "./core.ts";
import { downloadBytes } from "./dom-files.ts";
import {
  downloadButton,
  exportOnlyHeading,
  ExportOnlyFlow,
  exportOnlyMessage,
  stepText,
} from "./exportonly.ts";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls !== "") e.className = cls;
  e.append(...children);
  return e;
}

export class DomExportOnly {
  readonly element = el("section", "export-only");
  readonly #core: PageCore;
  #flow: ExportOnlyFlow | null = null;

  constructor(core: PageCore) {
    this.#core = core;
    this.element.hidden = true;
    this.element.setAttribute("aria-labelledby", "export-only-title");
  }

  /** Draws the panel for the page's phase. */
  render(): void {
    const v = this.#core.view;
    if (v.phase !== "exportOnly" || v.exportOnly === null) {
      this.element.hidden = true;
      return;
    }
    this.#flow ??= new ExportOnlyFlow({
      files: v.exportOnly.files,
      folders: v.exportOnly.folders,
      unreadable: v.exportOnly.unreadable,
      requests: this.#core.requests,
      download: (name, zip) => downloadBytes(name, zip, "application/zip"),
      changed: () => this.#draw(),
    });
    this.element.hidden = false;
    this.#draw();
  }

  #draw(): void {
    const f = this.#flow;
    if (f === null) return;
    const step = f.step;
    const title = el("h2", "", exportOnlyHeading(f.unreadable));
    title.id = "export-only-title";
    const download = el("button", "export-only-download", downloadButton(f.unreadable));
    download.type = "button";
    download.disabled = f.busy;
    download.addEventListener("click", () => void f.downloadEverything());
    const parts: Node[] = [
      title,
      el("p", "export-only-lead", exportOnlyMessage(f.files, f.folders, f.unreadable)),
      el("div", "export-only-actions", download),
    ];
    const said = stepText(step);
    if (said !== null) {
      const problem =
        step.step === "export-failed" ||
        (step.step === "exported" && (step.notExported.length > 0 || step.notLatest.length > 0));
      const p = el("p", `export-only-step ${problem ? "problem" : "done"}`, said);
      p.setAttribute("role", problem ? "alert" : "status");
      parts.push(p);
      if (step.step === "export-failed" && step.detail !== null) {
        parts.push(el("details", "", el("summary", "", "Details"), step.detail));
      }
    }
    this.element.replaceChildren(...parts);
  }
}
