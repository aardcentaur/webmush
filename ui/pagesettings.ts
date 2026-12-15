// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's own settings for this browser, which belong to the player
// rather than to a world, so no script can read or change them: whether to
// keep the device awake while connected, whether to download the log file
// when the connection closes, whether aliases match UTF-8 text in a UTF-8
// world, whether the debug log is shown (each off unless kept as on),
// whether the toolbar, the world toolbar and the status bar are shown, and
// whether to ask before leaving the page while connected (each on unless
// kept as off), and whether to mask what is typed while the MUD has echo
// off (as kept, and otherwise the default the server gives this client).
// Each is one value kept under its own key.

/** Where a setting is kept between visits (one value, or null for none). */
export interface ChoiceStore {
  get(): string | null;
  set(value: string | null): void;
}

/** The kept value for "on". */
export const ON = "on";

/** A setting that is on or off, off unless kept as on. */
export class Flag {
  readonly #store: ChoiceStore | null;
  #on: boolean;

  constructor(store: ChoiceStore | null) {
    this.#store = store;
    this.#on = store?.get() === ON;
  }

  get on(): boolean {
    return this.#on;
  }

  /** Changes the setting and keeps it; false when it was already so. */
  set(on: boolean): boolean {
    if (on === this.#on) return false;
    this.#on = on;
    this.#store?.set(on ? ON : null);
    return true;
  }
}

/** The kept value for "off", for a setting that is on unless kept as off. */
export const OFF = "off";

/** A setting that is on or off, on unless kept as off (a bar shown by default). */
export class ShownFlag {
  readonly #store: ChoiceStore | null;
  #on: boolean;

  constructor(store: ChoiceStore | null) {
    this.#store = store;
    this.#on = store?.get() !== OFF;
  }

  get on(): boolean {
    return this.#on;
  }

  /** Changes the setting and keeps it; false when it was already so. */
  set(on: boolean): boolean {
    if (on === this.#on) return false;
    this.#on = on;
    this.#store?.set(on ? null : OFF);
    return true;
  }
}

/**
 * A setting that is on or off as the player kept it, and otherwise follows a
 * default that may arrive, or change, after the page has started. Once the
 * player has chosen, the choice is kept as on or off and always wins.
 */
export class DefaultFlag {
  readonly #store: ChoiceStore | null;
  #kept: boolean | null;
  #default: boolean;

  constructor(store: ChoiceStore | null, fallback = false) {
    this.#store = store;
    const v = store?.get();
    this.#kept = v === ON ? true : v === OFF ? false : null;
    this.#default = fallback;
  }

  get on(): boolean {
    return this.#kept ?? this.#default;
  }

  /** Whether the player has kept a choice of their own. */
  get kept(): boolean {
    return this.#kept !== null;
  }

  /** The player's choice, kept as on or off; false when the setting was already so. */
  set(on: boolean): boolean {
    const was = this.on;
    this.#kept = on;
    this.#store?.set(on ? ON : OFF);
    return on !== was;
  }

  /** A new default; true when the setting changed with it (no choice was kept). */
  setDefault(on: boolean): boolean {
    const was = this.on;
    this.#default = on;
    return this.on !== was;
  }
}

/** Where the page keeps whether View > Toolbar, World Toolbar and Status Bar are shown. */
export const SHOW_TOOLBAR_KEY = "webmush.showToolbar";
export const SHOW_WORLD_TOOLBAR_KEY = "webmush.showWorldToolbar";
export const SHOW_STATUS_BAR_KEY = "webmush.showStatusBar";

/** Where the page keeps whether View > Debug Log is shown (hidden unless kept as on). */
export const SHOW_DEBUG_LOG_KEY = "webmush.showDebugLog";

/** Where the page keeps the choice to keep the device awake. */
export const KEEP_AWAKE_KEY = "webmush.keepDeviceAwake";

/** Where the page keeps the choice to mask what is typed while echo is off. */
export const HIDE_TYPING_KEY = "webmush.hideTypingWhileEchoOff";

export const HIDE_TYPING_LABEL = "Mask what I type while the MUD has echo off";
export const HIDE_TYPING_NOTE =
  "Some MUDs turn echo off while you enter your password; this " +
  "setting masks your input field whenever echo is turned off.";

/** Where the page keeps the choice to download the log file when the connection closes. */
export const DOWNLOAD_LOG_KEY = "webmush.downloadLogOnClose";

export const DOWNLOAD_LOG_LABEL = "Download the log file when the connection closes";
export const DOWNLOAD_LOG_NOTE =
  "When the connection closes and a log was open while " +
  "connected, the browser saves the log file as a download to your device.";

/** Where the page keeps the choice to match aliases as UTF-8 text in a UTF-8 world. */
export const ALIASES_UTF8_KEY = "webmush.aliasesUtf8";

export const ALIASES_UTF8_LABEL = "Match aliases as UTF-8 text in a UTF-8 world";

/** Where the page keeps the choice to ask before leaving the page while connected. */
export const ASK_BEFORE_LEAVING_KEY = "webmush.askBeforeLeaving";

export const ASK_BEFORE_LEAVING_LABEL = "Ask before leaving this page while connected";

/** Where the page listens for the page being left (the window). */
export interface LeaveTarget {
  addEventListener(type: "beforeunload", listener: (e: Event) => void): void;
  removeEventListener(type: "beforeunload", listener: (e: Event) => void): void;
}

/**
 * The question before leaving the page: a reload, a closed tab or a new
 * address drops the connection for good, so while the setting is on and the
 * world is connected a `beforeunload` listener asks the browser to confirm
 * (the browser words the question, and asks only once the player has
 * clicked or typed in the page). Otherwise no listener is there at all, so
 * the browser keeps its fast way back and forward through pages.
 */
export class LeaveQuestion {
  readonly #target: LeaveTarget;
  readonly #setting: ShownFlag;
  #connected = false;
  #active = false;
  readonly #listener = (e: Event): void => {
    e.preventDefault();
    // Browsers before the standard's `preventDefault` ask when `returnValue` is set.
    (e as Event & { returnValue: unknown }).returnValue = true;
  };

  constructor(target: LeaveTarget, store: ChoiceStore | null) {
    this.#target = target;
    this.#setting = new ShownFlag(store);
  }

  /** The player's setting: ask while connected (on unless kept as off). */
  get on(): boolean {
    return this.#setting.on;
  }

  /** Whether the listener is there now. */
  get active(): boolean {
    return this.#active;
  }

  /** Changes the setting and keeps it. */
  set(on: boolean): void {
    this.#setting.set(on);
    this.#apply();
  }

  /** Whether the world is connected. */
  connected(on: boolean): void {
    this.#connected = on;
    this.#apply();
  }

  #apply(): void {
    const want = this.#setting.on && this.#connected;
    if (want === this.#active) return;
    this.#active = want;
    if (want) this.#target.addEventListener("beforeunload", this.#listener);
    else this.#target.removeEventListener("beforeunload", this.#listener);
  }
}
