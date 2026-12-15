// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's own settings on the World panel's Options page, under "This
// browser": masking what is typed while the MUD has echo off (the page's
// input line applies it, app.ts; the default, for a player who has kept no
// choice, is the one the server gives this client), downloading the log file when the connection closes
// (dom-logsession.ts does it), matching aliases as UTF-8 text in a UTF-8
// world (the engine is told in the page state, app.ts), asking before
// leaving the page while connected (pagesettings.ts holds the rules),
// showing the count of new lines on the tab's icon (favicon.ts holds the
// rules, dom-favicon.ts draws it), and keeping the device awake while
// connected
// (wakelock.ts holds the rules: the browser's wake lock, the page's
// visibility, a plain line saying what the browser did). Each is kept in this
// browser's local storage under its own key.

import { el } from "./dom-kit.ts";
import { UNSEEN_BADGE_KEY, UNSEEN_BADGE_LABEL, UNSEEN_BADGE_NOTE, UnseenBadge } from "./favicon.ts";
import { localChoice } from "./dom-prefs.ts";
import {
  ALIASES_UTF8_KEY,
  ALIASES_UTF8_LABEL,
  ASK_BEFORE_LEAVING_KEY,
  ASK_BEFORE_LEAVING_LABEL,
  DefaultFlag,
  DOWNLOAD_LOG_KEY,
  DOWNLOAD_LOG_LABEL,
  DOWNLOAD_LOG_NOTE,
  Flag,
  HIDE_TYPING_KEY,
  HIDE_TYPING_LABEL,
  HIDE_TYPING_NOTE,
  KEEP_AWAKE_KEY,
  LeaveQuestion,
} from "./pagesettings.ts";
import type { WakeLocks } from "./wakelock.ts";
import { KEEP_AWAKE_LABEL, KEEP_AWAKE_NOTE, KeepAwake } from "./wakelock.ts";

export class DomPageSettings {
  readonly element = el("section", "page-settings");
  readonly #awakeBox = el("input", "keep-awake-option");
  readonly #awakeLine = el("p", "keep-awake-state note");
  readonly #awakeArea = el("div", "keep-awake");
  readonly #awake: KeepAwake;
  readonly #hideBox = el("input", "hide-typing-option");
  readonly #hide = new DefaultFlag(localChoice(HIDE_TYPING_KEY));
  readonly #downloadBox = el("input", "download-log-option");
  readonly #download = new Flag(localChoice(DOWNLOAD_LOG_KEY));
  readonly #aliasesBox = el("input", "aliases-utf8-option");
  readonly #aliases = new Flag(localChoice(ALIASES_UTF8_KEY));
  readonly #leaveBox = el("input", "ask-before-leaving-option");
  readonly #leave = new LeaveQuestion(globalThis, localChoice(ASK_BEFORE_LEAVING_KEY));
  readonly #badgeBox = el("input", "unseen-badge-option");
  /** The count of new lines on the tab's icon, with the player's setting for it. */
  readonly badge = new UnseenBadge(localChoice(UNSEEN_BADGE_KEY));
  #connected = false;
  /** Whether typing is masked while echo is off changed (the player's choice, or the default). */
  onHideTyping: (on: boolean) => void = () => {};
  /** The player changed whether the log file is downloaded when the connection closes. */
  onDownloadLog: (on: boolean) => void = () => {};
  /** The player changed whether aliases match UTF-8 text in a UTF-8 world. */
  onAliasesUtf8: (on: boolean) => void = () => {};
  /** The player changed whether the count shows on the tab's icon: the icon's new text, if any. */
  onUnseenBadge: (text: string | null) => void = () => {};

  constructor() {
    const locks = (navigator as { wakeLock?: WakeLocks }).wakeLock ?? null;
    this.#awake = new KeepAwake({
      locks,
      secure: globalThis.isSecureContext === true,
      store: localChoice(KEEP_AWAKE_KEY),
      changed: () => this.#draw(),
    });
    this.#hideBox.type = "checkbox";
    this.#hideBox.checked = this.#hide.on;
    this.#hideBox.addEventListener("change", () => {
      if (this.#hide.set(this.#hideBox.checked)) this.onHideTyping(this.#hide.on);
    });
    this.#downloadBox.type = "checkbox";
    this.#downloadBox.checked = this.#download.on;
    this.#downloadBox.addEventListener("change", () => {
      if (this.#download.set(this.#downloadBox.checked)) this.onDownloadLog(this.#download.on);
    });
    this.#aliasesBox.type = "checkbox";
    this.#aliasesBox.checked = this.#aliases.on;
    this.#aliasesBox.addEventListener("change", () => {
      if (this.#aliases.set(this.#aliasesBox.checked)) this.onAliasesUtf8(this.#aliases.on);
    });
    this.#leaveBox.type = "checkbox";
    this.#leaveBox.checked = this.#leave.on;
    this.#leaveBox.addEventListener("change", () => this.#leave.set(this.#leaveBox.checked));
    this.#badgeBox.type = "checkbox";
    this.#badgeBox.checked = this.badge.on;
    this.#badgeBox.addEventListener("change", () =>
      this.onUnseenBadge(this.badge.setOn(this.#badgeBox.checked)),
    );
    this.#awakeBox.type = "checkbox";
    this.#awakeBox.checked = this.#awake.enabled;
    this.#awakeBox.addEventListener("change", () => this.#awake.setEnabled(this.#awakeBox.checked));
    this.#awakeLine.setAttribute("role", "status");
    this.#awakeArea.append(
      el("label", "option flag", this.#awakeBox, KEEP_AWAKE_LABEL),
      el("p", "note", KEEP_AWAKE_NOTE),
      this.#awakeLine,
    );
    this.element.append(
      el("h3", "", "This browser"),
      el("label", "option flag", this.#hideBox, HIDE_TYPING_LABEL),
      el("p", "note", HIDE_TYPING_NOTE),
      el("label", "option flag", this.#downloadBox, DOWNLOAD_LOG_LABEL),
      el("p", "note", DOWNLOAD_LOG_NOTE),
      el("label", "option flag", this.#aliasesBox, ALIASES_UTF8_LABEL),
      el("label", "option flag", this.#leaveBox, ASK_BEFORE_LEAVING_LABEL),
      el("label", "option flag", this.#badgeBox, UNSEEN_BADGE_LABEL),
      el("p", "note", UNSEEN_BADGE_NOTE),
      this.#awakeArea,
    );
    document.addEventListener("visibilitychange", () => this.#update());
    this.#draw();
  }

  /** Whether typing is masked while the MUD has echo off (the player's setting, or the default). */
  get hideTyping(): boolean {
    return this.#hide.on;
  }

  /**
   * The default for masking typing while echo is off, for a player who has
   * kept no choice: the box and the input line follow it at once.
   */
  setHideTypingDefault(on: boolean): void {
    if (!this.#hide.setDefault(on)) return;
    this.#hideBox.checked = this.#hide.on;
    this.onHideTyping(this.#hide.on);
  }

  /** Whether the log file is downloaded when the connection closes (the player's setting). */
  get downloadLog(): boolean {
    return this.#download.on;
  }

  /** Whether aliases match UTF-8 text in a UTF-8 world (the player's setting). */
  get aliasesUtf8(): boolean {
    return this.#aliases.on;
  }

  /** Whether the world is open and connected. */
  connected(on: boolean): void {
    this.#connected = on;
    this.#leave.connected(on);
    this.#update();
  }

  #update(): void {
    this.#awake.update(this.#connected, document.visibilityState === "visible");
  }

  #draw(): void {
    this.#awakeBox.checked = this.#awake.enabled;
    this.#awakeLine.textContent = this.#awake.text;
    this.#awakeLine.hidden = this.#awake.text === "";
    this.#awakeArea.dataset["state"] = this.#awake.state;
  }
}
