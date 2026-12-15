// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The count of lines the player has not seen, as the page is told it for
// the tab's icon. The core keeps the count as MUSHclient keeps a world's
// unseen lines: every line that starts while the world has no active view
// (here, while the page is hidden or lacks the focus) adds one, the view
// becoming active again clears it, and `SetUnseenLines` sets it. The page
// hears a new count at most once every `gapMs` milliseconds, however fast
// lines arrive: the first change goes at once, later ones wait for the gap
// to end and only the last of them is sent.

import type { CoreCancel, CoreClock, CoreEventLoop } from "./api/core.ts";

/** The shortest time between two counts sent to the page: four a second at most. */
export const UNSEEN_GAP_MS = 250;

export class UnseenLinesTeller {
  readonly #send: (count: number) => void;
  readonly #clock: CoreClock;
  readonly #loop: CoreEventLoop;
  readonly #gapMs: number;
  /** The count the page was last told; a new world starts with none unseen. */
  #told = 0;
  /** The count waiting for the gap to end; null when none waits. */
  #waiting: number | null = null;
  #lastSent = Number.NEGATIVE_INFINITY;
  #timer: CoreCancel | null = null;

  constructor(
    send: (count: number) => void,
    clock: CoreClock,
    loop: CoreEventLoop,
    gapMs = UNSEEN_GAP_MS,
  ) {
    this.#send = send;
    this.#clock = clock;
    this.#loop = loop;
    this.#gapMs = gapMs;
  }

  /** The count as the core now holds it: sent if it differs, now or when the gap ends. */
  update(count: number): void {
    if (this.#timer !== null) {
      this.#waiting = count;
      return;
    }
    if (count === this.#told) return;
    const wait = this.#lastSent + this.#gapMs - this.#clock.now();
    if (wait <= 0) {
      this.#tell(count);
      return;
    }
    this.#waiting = count;
    this.#timer = this.#loop.after(wait, () => {
      this.#timer = null;
      const next = this.#waiting;
      this.#waiting = null;
      if (next !== null && next !== this.#told) this.#tell(next);
    });
  }

  /** A world opened: nothing waits, and the page already counts none unseen. */
  reset(): void {
    this.#timer?.cancel();
    this.#timer = null;
    this.#waiting = null;
    this.#told = 0;
  }

  /** The world closed: nothing waits, and the page is told none at once if it was told some. */
  clear(): void {
    const told = this.#told;
    this.reset();
    if (told !== 0) this.#tell(0);
  }

  #tell(count: number): void {
    this.#told = count;
    this.#lastSent = this.#clock.now();
    this.#send(count);
  }
}
