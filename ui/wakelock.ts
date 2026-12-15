// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Keeping the device awake while connected, the player's own choice (off
// unless the player turns it on; no script can turn it on). A page cannot
// stop the computer sleeping or keep a network adapter powered; what
// browsers offer is the Screen Wake Lock (`navigator.wakeLock.request
// ("screen")`): while it is held and the page is showing, the screen stays
// on, which on phones, tablets and laptops is what keeps the device from
// idling into sleep. The browser takes it back when the page is hidden, when
// it is saving battery, and when the lid closes, and offers it only to a
// secure page.
//
// It is held only while the option is on, the world is connected and the
// page is showing; asked for again when the page is shown again; let go on a
// disconnect, when the world closes and when the option is turned off. A
// refusal is a plain line beside the option, asked again only when the
// player next turns it on, connects or comes back to the page.

import type { ChoiceStore } from "./pagesettings.ts";
import { Flag } from "./pagesettings.ts";

/** What `navigator.wakeLock.request` gives. */
export interface WakeSentinel {
  readonly released: boolean;
  release(): Promise<void>;
  addEventListener(type: "release", listener: () => void): void;
}

/** The browser's `navigator.wakeLock`. */
export interface WakeLocks {
  request(type: "screen"): Promise<WakeSentinel>;
}

export interface KeepAwakeEnv {
  /** The browser's wake locks, or null where it has none. */
  readonly locks: WakeLocks | null;
  /** Whether the page is a secure context (the wake lock is offered only there). */
  readonly secure: boolean;
  /** Where the choice is kept, or null where the browser keeps nothing. */
  readonly store: ChoiceStore | null;
  /** The state changed: the line beside the option is drawn again. */
  changed(): void;
}

export type KeepAwakeState =
  /** The option is off. */
  | "off"
  /** The browser has no wake lock (or not on this page). */
  | "unsupported"
  /** On, but not connected or the page is not showing. */
  | "waiting"
  /** Asked; no answer yet. */
  | "asking"
  /** Held: the screen stays on. */
  | "held"
  /** The browser said no. */
  | "refused"
  /** The browser let it go while the page was showing (saving battery, say). */
  | "lost";

export class KeepAwake {
  readonly #env: KeepAwakeEnv;
  readonly #choice: Flag;
  #connected = false;
  #visible = true;
  #sentinel: WakeSentinel | null = null;
  /** A request is waiting for its answer. */
  #asking = false;
  /** Asked and refused, or lost, since the conditions last became true: not asked again. */
  #stopped: "refused" | "lost" | null = null;
  #refusal = "";

  constructor(env: KeepAwakeEnv) {
    this.#env = env;
    this.#choice = new Flag(env.store);
  }

  /** Whether the player turned the option on. */
  get enabled(): boolean {
    return this.#choice.on;
  }

  /** The browser offers the wake lock to this page. */
  get supported(): boolean {
    return this.#env.locks !== null && this.#env.secure;
  }

  get state(): KeepAwakeState {
    if (!this.#choice.on) return "off";
    if (!this.supported) return "unsupported";
    if (this.#sentinel !== null) return "held";
    if (this.#asking) return "asking";
    if (this.#stopped !== null) return this.#stopped;
    return "waiting";
  }

  /** The player turned the option on or off; kept for the next visit. */
  setEnabled(on: boolean): void {
    if (!this.#choice.set(on)) return;
    this.#stopped = null;
    this.#sync();
    this.#env.changed();
  }

  /** The world is connected (and open), and whether the page is showing. */
  update(connected: boolean, visible: boolean): void {
    if (connected === this.#connected && visible === this.#visible) return;
    this.#connected = connected;
    this.#visible = visible;
    this.#sync();
    this.#env.changed();
  }

  get #wanted(): boolean {
    return this.#choice.on && this.#connected && this.#visible && this.supported;
  }

  #sync(): void {
    if (!this.#wanted) {
      // Asked again when the conditions next become true.
      this.#stopped = null;
      this.#letGo();
      return;
    }
    if (this.#sentinel !== null || this.#asking || this.#stopped !== null) return;
    const locks = this.#env.locks;
    if (locks === null) return;
    this.#asking = true;
    let asked: Promise<WakeSentinel>;
    try {
      asked = locks.request("screen");
    } catch (e) {
      asked = Promise.reject(e);
    }
    asked.then(
      (sentinel) => {
        this.#asking = false;
        if (!this.#wanted) {
          void sentinel.release().catch(() => undefined);
        } else {
          this.#sentinel = sentinel;
          sentinel.addEventListener("release", () => {
            if (this.#sentinel !== sentinel) return;
            this.#sentinel = null;
            // Taken back while still wanted (the page stays showing): not asked
            // again until the page is shown again or the world reconnects.
            if (this.#wanted) this.#stopped = "lost";
            this.#env.changed();
          });
        }
        this.#env.changed();
      },
      (e: unknown) => {
        this.#asking = false;
        if (this.#wanted) {
          this.#stopped = "refused";
          this.#refusal = e instanceof Error && e.message !== "" ? e.message : String(e);
        }
        this.#env.changed();
      },
    );
    this.#env.changed();
  }

  #letGo(): void {
    const s = this.#sentinel;
    this.#sentinel = null;
    if (s !== null && !s.released) void s.release().catch(() => undefined);
  }

  /** The plain line beside the option, or empty when it is off. */
  get text(): string {
    switch (this.state) {
      case "off":
        return "";
      case "unsupported":
        return this.#env.locks !== null && !this.#env.secure
          ? "This browser offers it only to pages served securely (https), so it is not available here."
          : "This browser does not offer it, so the screen may turn off as usual.";
      case "waiting":
        return "The screen will be kept on while connected and while this page is showing.";
      case "asking":
        return "Asking the browser…";
      case "held":
        return "The screen is being kept on.";
      case "refused":
        return (
          `The browser did not allow it (${this.#refusal}), so the screen may turn off as ` +
          "usual. It is asked again when you next connect or come back to this page."
        );
      case "lost":
        return (
          "The browser stopped keeping the screen on (it may be saving battery). It is " +
          "asked again when you next connect or come back to this page."
        );
      default:
        return "";
    }
  }
}

/** The option's label and its one sentence of explanation. */
export const KEEP_AWAKE_LABEL = "Keep this device awake while connected to the MUD";
export const KEEP_AWAKE_NOTE =
  "This signals your browser to keep the screen on while this " +
  "page is showing and the world is connected.";
