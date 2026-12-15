// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's state for the menu and toolbar tests: a world open and
// connected in a client for any number of worlds, with nothing selected,
// paused, masked or shown beyond the bars, and a command in the history. It holds no tests of its own; it
// is named as a test file so that it is never built into the page.

import type { MenuInput } from "./menus.ts";

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

export const OPEN_WORLD = {
  state: "open",
  file: bytes("worlds\\w.mcl"),
  name: bytes("w"),
  encoding: "utf-8",
} as const;

export const BASE: MenuInput = {
  ready: true,
  world: OPEN_WORLD,
  connection: { state: "connected", since: 0 },
  mode: "many",
  infoBar: false,
  frozen: false,
  debugPackets: false,
  toolbar: true,
  worldToolbar: true,
  statusBar: true,
  debugLog: false,
  fullScreen: false,
  outputSelection: false,
  inputSelection: false,
  masked: false,
  notepad: false,
  findAgain: false,
  history: true,
  logOpen: false,
  wrap: true,
  noCommandEcho: false,
};

/** The base state with some fields changed. */
export function input(changes: Partial<MenuInput> = {}): MenuInput {
  return { ...BASE, ...changes };
}
