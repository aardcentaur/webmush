// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What the engine's core needs from the script host. Types only; the core
// (engine/core) calls these, the script host (engine/script) implements them
// on top of the Lua VM (engine/api/vm.ts).
//
// In one paragraph: the world and every plugin each have one Lua state. The
// core decides when script code runs (a trigger matched, a timer is due, a
// line arrived and plugins must hear of it) and in what order; the script
// host only runs what it is asked to, in the right state, and reports how
// the run ended. The core then decides what the player is told and what is
// switched off, as MUSHclient does.

import type { LuaValue } from "./vm.ts";
import type { ByteString, OwnerId } from "./model.ts";
import type { AnswerValue, Asker, AskRequest } from "../../protocol/ask.ts";

/**
 * How one call or chunk ended.
 *
 * - `ok`: finished; `values` are what it returned (empty for no value).
 * - `error`: a Lua error reached the top (also a syntax error in a chunk,
 *   or Lua running out of memory). `message` is Lua's message, `traceback`
 *   Lua's traceback text when there is one.
 * - `stopped`: the player stopped the run from the page. `disable` is true
 *   when the player asked for the thing that was running to be switched off
 *   as well ("stop and disable").
 * - `missing`: for `call` only: the name does not lead to a function.
 * - `died`: the WebAssembly module died during the run: every Lua state is
 *   gone. From then on every call answers `died` until the world has been
 *   loaded again. `description` is one line for logs.
 */
export type ScriptOutcome =
  | { readonly kind: "ok"; readonly values: readonly LuaValue[] }
  | { readonly kind: "error"; readonly message: ByteString; readonly traceback: ByteString | null }
  | { readonly kind: "stopped"; readonly disable: boolean }
  | { readonly kind: "missing" }
  | { readonly kind: "died"; readonly description: string };

/**
 * The script host, as the core sees it. Every method is synchronous. Each
 * runs in the Lua state of `owner` (`null` is the world's own script) and,
 * for the duration of the run, that owner is the one world functions act
 * for (MUSHclient's "current plugin").
 *
 * The core never calls into a state that does not exist; it creates the
 * state when a plugin is installed and discards it when the plugin goes.
 */
export interface ScriptHost {
  /**
   * Calls the global function `name` (a dotted name is followed through
   * tables, as MUSHclient does) with `args`. A missing function is the
   * outcome `missing`, not an error.
   */
  call(owner: OwnerId, name: ByteString, args: readonly LuaValue[]): ScriptOutcome;
  /**
   * Whether `call` would find a function by this name. The core asks once
   * per plugin callback when a plugin is installed, as MUSHclient looks its
   * callbacks up once at load.
   */
  has(owner: OwnerId, name: ByteString): boolean;
  /**
   * Runs `source` as a chunk (a trigger's send-to-script text, the command
   * line's script prefix). `chunkName` names it in error messages, as
   * MUSHclient's "Trigger: name", "Alias: name", "Command line".
   */
  run(owner: OwnerId, source: ByteString, chunkName: ByteString): ScriptOutcome;
  /**
   * Sets a global in the owner's state before a chunk runs (the core uses
   * it for `TriggerStyleRuns`).
   */
  setGlobal(owner: OwnerId, name: ByteString, value: LuaValue): void;
  /** Creates the owner's Lua state (empty: the loader runs the plugin's script). */
  createState(owner: OwnerId): void;
  /** Discards the owner's Lua state. Doing it twice does nothing. */
  closeState(owner: OwnerId): void;
}

// ------------------------------------------------------------------ asking the page

/**
 * How a call that waited for the page ended: the player answered (with the
 * value the page wrote, in the form protocol/ask.ts gives for the request's
 * kind), dismissed the dialog, or stopped the script from the page.
 */
export type PageAnswer =
  | { readonly status: "answered"; readonly value: AnswerValue }
  | { readonly status: "cancelled" }
  | { readonly status: "stopped" };

/**
 * Asks the page and blocks the engine until the answer comes (the worker
 * sleeps on shared memory; nothing else runs meanwhile). The worker's
 * start-up file supplies it; without cross-origin isolation there is none,
 * and the functions that would wait raise a Lua error at once instead.
 */
export interface PageAsker {
  ask(request: AskRequest, from: Asker): PageAnswer;
}
