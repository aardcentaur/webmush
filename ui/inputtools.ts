// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's state for the input line's features that are not typing,
// without the DOM: the input font the engine named (inputfont.ts), how a
// paste or a file sent to the world is going (sendtext.ts), and the packet
// debugging switch. `PageCore` holds one; the DOM edge (dom-input.ts) draws
// it.

import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type {
  InputFontEffect,
  SendProgressEffect,
  SendSettings,
  SendSource,
} from "../protocol/input.ts";
import type { PageToEngine } from "../protocol/messages.ts";
import { type InputFont, InputFontFiles, inputFontFrom } from "./inputfont.ts";

export class InputTools {
  readonly #post: (m: PageToEngine) => void;
  /** The input line's font, or null for the page's own. */
  inputFont: InputFont | null = null;
  /** Font files for the input font the browser lacks. */
  readonly fontFiles = new InputFontFiles();
  /** The sending in progress or last ended, or null. */
  progress: SendProgressEffect | null = null;
  /** Packet debugging is on (off at every page load and whenever a world opens or closes). */
  debugPackets = false;

  constructor(post: (m: PageToEngine) => void) {
    this.#post = post;
  }

  /** An effect for this part of the page. */
  onEffect(e: InputFontEffect | SendProgressEffect): void {
    if (e.effect === "inputFont") this.inputFont = inputFontFrom(e);
    else this.progress = e;
  }

  /** A sending is in progress. */
  get sending(): boolean {
    return this.progress !== null && this.progress.state === "sending";
  }

  /** Sends text to the world with the settings the player confirmed. */
  send(source: SendSource, text: Uint8Array, settings: SendSettings): void {
    this.progress = {
      effect: "sendProgress",
      source,
      state: "sending",
      sent: 0,
      total: 0,
      reason: null,
    };
    this.#post({
      version: PROTOCOL_VERSION,
      kind: "sendToWorld",
      action: { op: "start", source, text, settings },
    });
  }

  /** The progress line's Cancel. */
  cancel(): void {
    this.#post({ version: PROTOCOL_VERSION, kind: "sendToWorld", action: { op: "cancel" } });
  }

  /** The switch, or `DoCommand ("DebugIncomingPackets")` (which toggles it). */
  setDebugPackets(on: boolean): void {
    this.debugPackets = on;
    this.#post({ version: PROTOCOL_VERSION, kind: "debugPackets", on });
  }

  /** A world opened or closed: its fonts, its sending and its packet debugging are gone. */
  worldChanged(): void {
    this.inputFont = null;
    this.fontFiles.reset();
    this.debugPackets = false;
    if (this.sending) this.progress = null;
  }
}
