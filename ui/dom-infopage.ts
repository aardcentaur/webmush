// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The Info page in the World panel: the open world's figures, read from the
// engine each time the page is shown, and again by its Refresh button, and
// drawn in MUSHclient's group boxes (infopage.ts). Nothing on it can be
// edited or saved; "Calculate" works the memory figure out when it was not
// worked out as the figures were read.

import type { PageCore } from "./core.ts";
import { button, el } from "./dom-kit.ts";
import {
  CALCULATE_LABEL,
  INFO_CAPTION,
  type InfoGroup,
  infoPage,
  quickMemory,
  REFRESH_LABEL,
  RefreshGate,
  type WorldInfo,
} from "./infopage.ts";
import { replyProblem } from "./requests.ts";

export class DomInfoPage {
  readonly element = el("section", "info-page");
  readonly #core: PageCore;
  /** Changes with each showing, so that a stale reply to another showing is dropped. */
  #showing = 0;
  /** Refresh's one read at a time. */
  readonly #refresh = new RefreshGate();

  constructor(core: PageCore) {
    this.#core = core;
  }

  async #read(): Promise<WorldInfo | string> {
    const reply = await this.#core.requests.request<"worldInfo">({ op: "worldInfo" });
    return reply.outcome === "ok" ? reply.result : (replyProblem(reply) ?? "");
  }

  /** Reads the figures again and draws the page. */
  async show(): Promise<void> {
    const showing = ++this.#showing;
    const shown = await this.#read();
    if (showing !== this.#showing) return;
    if (typeof shown === "string") {
      this.element.replaceChildren(el("h3", "", INFO_CAPTION), el("p", "note", shown));
      return;
    }
    this.#draw(shown, quickMemory(shown) ? shown : null);
  }

  #draw(shown: WorldInfo, memory: WorldInfo | null): void {
    const showing = this.#showing;
    const calculate = async (): Promise<void> => {
      const now = await this.#read();
      if (showing !== this.#showing || typeof now === "string") return;
      this.#draw(shown, now);
    };
    const groups = infoPage(shown, memory).map((g) => this.#group(g, calculate));
    // After MUSHclient's last group box, on its own row, so its layout is kept.
    const refresh = button(REFRESH_LABEL, "info-refresh", () => {
      void this.#refresh.run(async () => {
        await this.show();
        this.element.querySelector<HTMLElement>(".info-refresh")?.focus();
      });
    });
    this.element.replaceChildren(
      el("h3", "", INFO_CAPTION),
      ...groups,
      el("div", "config-buttons", refresh),
    );
  }

  #group(g: InfoGroup, calculate: () => Promise<void>): HTMLElement {
    const rows = g.rows.map((r) => {
      const row = el(
        "div",
        "info-row",
        el("span", "info-label", r.label),
        el("span", "info-value", r.value),
      );
      if (r.more !== undefined) {
        row.append(
          el("span", "info-label info-more", r.more.label),
          el("span", "info-value", r.more.value),
        );
      }
      if (r.calculate !== undefined) {
        const b = button(CALCULATE_LABEL, "info-calculate", () => void calculate());
        b.disabled = !r.calculate.enabled;
        row.append(b);
      }
      return row;
    });
    if (g.label === null) return el("div", "info-rows", ...rows);
    return el("fieldset", "config-group info-group", el("legend", "", g.label), ...rows);
  }
}
