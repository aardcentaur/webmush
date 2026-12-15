// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Scroll lock: while the player has scrolled up to read, new lines must not
// pull the view down. The view follows the newest line only while the
// player is at the bottom; once they scroll up it stays where it is, counts
// the lines that arrive below, and follows again when they scroll back to the
// bottom or ask to go there (sending a command does, as MUSHclient's
// "unpause on send" does by default).

export class ScrollLock {
  #following = true;
  #unseen = 0;

  /** Whether the view keeps to the newest line. */
  get following(): boolean {
    return this.#following;
  }

  /** Lines that arrived below the view since the player scrolled up. */
  get unseen(): number {
    return this.#unseen;
  }

  /** The player scrolled; `atBottom` says whether the view now ends at the newest line. */
  scrolled(atBottom: boolean): void {
    if (atBottom) this.bottom();
    else this.#following = false;
  }

  /** `count` new lines were added below. */
  added(count: number): void {
    if (!this.#following && count > 0) this.#unseen += count;
  }

  /** Back to the newest line, following it. */
  bottom(): void {
    this.#following = true;
    this.#unseen = 0;
  }
}
