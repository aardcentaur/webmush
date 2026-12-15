// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// MUSHclient's status bar at the foot of the page (statusbar.ts holds what
// each pane shows). The status line is a polite live region, so a screen
// reader hears what a script sets with `SetStatus`; the fly-by text of a
// menu item or toolbar button is drawn over it without being announced (the
// item's own name is what is read as the focus moves). The time connected is
// drawn again every second while connected; Caps Lock follows every key and
// pointer event's lock state.

import { el } from "./dom-kit.ts";
import type { StatusBarInput } from "./statusbar.ts";
import { ConnectedClock, statusBarView } from "./statusbar.ts";

/** What the status bar is drawn from, besides what it keeps itself. */
export type StatusBarSource = Omit<StatusBarInput, "flyBy" | "capsLock" | "connectedFor"> & {
  /** The connection in words, as the pause pane's tooltip. */
  readonly connectionText: string;
  /** The world in words (its name, or how opening it went), as the world pane's tooltip. */
  readonly worldText: string;
  /** The tooltip of the world pane: the script's title for the world, if any. */
  readonly title: string;
};

/** Where a fly-by text comes from: the menus or the toolbars. */
export type FlyBySource = "menu" | "toolbar";

function pane(cls: string, label: string): HTMLElement {
  const p = el("span", `status-pane ${cls}`);
  p.dataset["pane"] = label;
  return p;
}

export class DomStatusBar {
  readonly element = el("footer", "status-bar");
  /** The status line: a polite live region for what scripts set. */
  readonly text = el("span", "status-text");
  readonly #flyBy = el("span", "status-flyby");
  readonly #main = el("span", "status-pane status-main");
  readonly #pause = pane("status-connection", "pause");
  readonly #world = pane("status-world", "world");
  readonly #time = pane("status-time", "time");
  readonly #lines = pane("status-lines", "lines");
  readonly #log = pane("status-log", "log");
  readonly #caps = pane("status-caps", "caps");
  readonly #source: () => StatusBarSource;
  readonly #clock = new ConnectedClock();
  readonly #flyBys: Record<FlyBySource, string | null> = { menu: null, toolbar: null };
  #capsLock = false;

  constructor(source: () => StatusBarSource) {
    this.#source = source;
    this.element.setAttribute("aria-label", "Status bar");
    this.text.setAttribute("role", "status");
    this.text.setAttribute("aria-live", "polite");
    this.#flyBy.setAttribute("aria-hidden", "true");
    this.#flyBy.hidden = true;
    this.#main.append(this.text, this.#flyBy);
    this.#time.title = "Time connected";
    this.#lines.title = "Lines in the output";
    this.#log.title = "Logging";
    this.#caps.title = "Caps Lock";
    const grip = el("span", "status-grip");
    grip.setAttribute("aria-hidden", "true");
    this.element.append(
      this.#main,
      this.#pause,
      this.#world,
      this.#time,
      this.#lines,
      this.#log,
      this.#caps,
      grip,
    );
    const locks = (e: KeyboardEvent | PointerEvent): void => {
      const on = e.getModifierState("CapsLock");
      if (on === this.#capsLock) return;
      this.#capsLock = on;
      this.render();
    };
    addEventListener("keydown", locks, { capture: true });
    addEventListener("keyup", locks, { capture: true });
    addEventListener("pointerdown", locks, { capture: true });
    setInterval(() => {
      if (this.#clock.elapsed(performance.now()) !== null) this.render();
    }, 1000);
  }

  /** A command's status-line text while it is pointed at or focused; null when it no longer is. */
  flyBy(from: FlyBySource, text: string | null): void {
    if (this.#flyBys[from] === text) return;
    this.#flyBys[from] = text;
    this.render();
  }

  render(): void {
    const s = this.#source();
    const now = performance.now();
    this.#clock.update(s.connection, now);
    const v = statusBarView({
      ...s,
      flyBy: this.#flyBys.menu ?? this.#flyBys.toolbar,
      capsLock: this.#capsLock,
      connectedFor: this.#clock.elapsed(now),
    });
    if (this.text.textContent !== s.statusText) this.text.textContent = s.statusText;
    this.#flyBy.textContent = v.flyBy ? v.text : "";
    this.#flyBy.hidden = !v.flyBy;
    this.#main.classList.toggle("flying", v.flyBy);
    this.#pause.textContent = v.pause;
    this.#pause.dataset["state"] = s.connection.state;
    this.#pause.classList.toggle("more", v.pause === "MORE");
    this.#pause.title = s.connectionText;
    this.#world.textContent = v.world;
    this.#world.title = s.title !== "" ? s.title : s.worldText;
    this.#time.textContent = v.time;
    this.#lines.textContent = v.lines;
    this.#log.textContent = v.log;
    this.#caps.textContent = v.caps;
  }
}
