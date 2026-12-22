// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The script host: one Lua state for the world's own script and one per
// plugin, on the VM (engine/api/vm.ts), as the core sees it (`ScriptHost`,
// engine/api/script.ts). It runs what it is asked to in the right state and
// turns every way a run can end into one outcome: finished, a Lua error, a
// stop, a missing function, or a dead module.
//
// The owner whose script is running (MUSHclient's `m_CurrentPlugin`) is the
// core's (`CoreForScripts.currentOwner`, `runAs`); this host only counts
// nested runs, to know when the outermost one ends.

import type { OwnerId } from "../api/model.ts";
import type { ScriptHost, ScriptOutcome } from "../api/script.ts";
import type { LuaValue, VmCallResult, VmHost, VmState } from "../api/vm.ts";
import { VmDeadError, VmReentryRefusedError } from "../vm-host/errors.ts";
import { bytes, text } from "./bytes.ts";

/** The label the world's own state is created with (`VmState.owner`). A plugin's
 * state is labelled with its id, which is always 24 hex digits. */
export const WORLD_STATE_LABEL = "world";

/** The label a state is created with for an owner. */
export function stateLabel(owner: OwnerId): string {
  return owner ?? WORLD_STATE_LABEL;
}

/** The owner a state's label names. */
export function ownerOfLabel(label: string): OwnerId {
  return label === WORLD_STATE_LABEL ? null : label;
}

const STOPPING = new WeakSet<VmHost>();

/**
 * The player stopped the run while a world function was waiting: from now
 * until the outermost run ends, every world function call on this VM ends
 * in an error at once, so that nothing more happens before the VM's own
 * stop check ends the run (a script that catches the error with `pcall`
 * gets no further), and every run in progress ends as stopped, even one
 * that catches the error and then finishes before the stop check sees the
 * stop.
 */
export function markStopping(host: VmHost): void {
  STOPPING.add(host);
}

export function isStopping(host: VmHost): boolean {
  return STOPPING.has(host);
}

const BOUND = new WeakMap<VmHost, ReadonlySet<string>>();

/** The world functions a VM's scripts have, by qualified name (binding.ts). */
export function markBound(host: VmHost, names: ReadonlySet<string>): void {
  BOUND.set(host, names);
}

/** Whether a VM's scripts have a world function (`world.Note`, `utils.split`). */
export function isBound(host: VmHost, name: string): boolean {
  return BOUND.get(host)?.has(name) === true;
}

export interface ScriptHostOptions {
  /** Runs in every new state before anything else (MUSHclient's own Lua additions). */
  readonly prepareState?: (host: VmHost, state: VmState) => void;
  /** Called with a state's label just before the state is closed. */
  readonly stateClosing?: (label: string) => void;
  /** Called when the host takes another VM or none (`attach`): every state of the old VM is gone. */
  readonly statesDropped?: () => void;
}

/**
 * What `call` and `run` on the VM can return, turned into the core's
 * outcome. `disable`: whether a stopped run is also to switch off what
 * started it.
 */
function outcomeOf(result: VmCallResult, disable: () => boolean): ScriptOutcome {
  switch (result.kind) {
    case "ok":
      return { kind: "ok", values: result.values };
    case "error":
      return {
        kind: "error",
        message: text(result.message),
        traceback: result.traceback === null ? null : text(result.traceback),
      };
    case "syntax":
      return { kind: "error", message: text(result.message), traceback: null };
    case "memory":
      return { kind: "error", message: "not enough memory", traceback: null };
    case "handler":
      return { kind: "error", message: "error in error handling", traceback: null };
    case "stopped":
      return { kind: "stopped", disable: disable() };
    case "missing":
      return { kind: "missing" };
  }
}

export class ScriptHostImpl implements ScriptHost {
  #host: VmHost | null;
  readonly #states = new Map<string, VmState>();
  /** The owners of the runs in progress, innermost last. */
  readonly #current: OwnerId[] = [];
  readonly #options: ScriptHostOptions;
  readonly #time = new Map<string, number>();

  constructor(host: VmHost | null, options: ScriptHostOptions = {}) {
    this.#host = host;
    this.#options = options;
  }

  /** The VM in use, or null while a new one is being made after a death. */
  get host(): VmHost | null {
    return this.#host;
  }

  /**
   * Uses a new VM (after the module died). Every state of the old one is
   * forgotten: they died with it.
   */
  attach(host: VmHost | null): void {
    this.#options.statesDropped?.();
    this.#host = host;
    this.#states.clear();
    this.#current.length = 0;
  }

  /** Seconds spent running the owner's script (nested runs counted in each owner). */
  scriptTime(owner: OwnerId): number {
    return (this.#time.get(stateLabel(owner)) ?? 0) / 1000;
  }

  /** The owner's state, if it has one. */
  state(owner: OwnerId): VmState | undefined {
    return this.#states.get(stateLabel(owner));
  }

  /** Every owner with a state. */
  owners(): OwnerId[] {
    return [...this.#states.keys()].map(ownerOfLabel);
  }

  /**
   * Takes over a state made on the VM directly (outside this host), so that
   * calls for its owner go to it.
   */
  adopt(state: VmState): void {
    if (!this.#states.has(state.owner)) this.#states.set(state.owner, state);
  }

  #dead(): ScriptOutcome | null {
    const host = this.#host;
    if (host === null) return { kind: "died", description: "the module is being rebuilt" };
    if (host.death !== null) return { kind: "died", description: host.death.description };
    return null;
  }

  /** One entry into Lua, with every way it can end turned into an outcome. */
  #enter(owner: OwnerId, body: (host: VmHost, state: VmState) => VmCallResult): ScriptOutcome {
    const dead = this.#dead();
    if (dead !== null) return dead;
    const host = this.#host as VmHost;
    const state = this.#states.get(stateLabel(owner));
    if (state === undefined) return { kind: "missing" };
    let result: VmCallResult;
    let stopping = false;
    // A mark left by an ask made outside any run (from a finalizer, say)
    // belongs to no run: it must not stop this one.
    if (this.#current.length === 0) STOPPING.delete(host);
    this.#current.push(owner);
    const started = performance.now();
    try {
      result = body(host, state);
    } catch (e) {
      if (e instanceof VmDeadError) return { kind: "died", description: e.report.description };
      // Too deeply nested: Lua's own error, in the script that was entered.
      if (e instanceof VmReentryRefusedError) {
        return { kind: "error", message: "C stack overflow", traceback: null };
      }
      throw e;
    } finally {
      this.#current.pop();
      stopping = STOPPING.has(host);
      if (this.#current.length === 0) STOPPING.delete(host);
      const label = stateLabel(owner);
      this.#time.set(label, (this.#time.get(label) ?? 0) + performance.now() - started);
    }
    // A run the player stopped while it waited ends as stopped, whatever
    // error the stop left behind on its way out, and also when the script
    // caught that error and finished: the player asked for a stop, so the
    // stopped notice and "stop and disable" must follow.
    if (stopping && result.kind !== "missing") {
      result = { kind: "stopped" };
    }
    // "Stop and disable" switches off the item that started the run: the
    // outermost entry's. The page's choice travels in the stop signal with
    // the request (VmHost.stopDetail), so it is known while the stopped run
    // ends, before anything else runs.
    const outermost = this.#current.length === 0;
    return outcomeOf(result, () => outermost && host.stopDetail() === "stop-and-disable");
  }

  call(owner: OwnerId, name: string, args: readonly LuaValue[]): ScriptOutcome {
    return this.#enter(owner, (host, state) => host.call(state, bytes(name), args));
  }

  has(owner: OwnerId, name: string): boolean {
    if (this.#dead() !== null) return false;
    const host = this.#host as VmHost;
    const state = this.#states.get(stateLabel(owner));
    if (state === undefined || name === "") return false;
    try {
      return host.has(state, bytes(name));
    } catch (e) {
      if (e instanceof VmDeadError || e instanceof VmReentryRefusedError) return false;
      throw e;
    }
  }

  /** Whether a call into the owner's state is in progress, at any depth. */
  running(owner: OwnerId): boolean {
    if (this.#dead() !== null) return false;
    const state = this.#states.get(stateLabel(owner));
    return state !== undefined && (this.#host as VmHost).running(state);
  }

  run(owner: OwnerId, source: string, chunkName: string): ScriptOutcome {
    return this.#enter(owner, (host, state) => host.run(state, bytes(source), bytes(chunkName)));
  }

  setGlobal(owner: OwnerId, name: string, value: LuaValue): void {
    if (this.#dead() !== null) return;
    const host = this.#host as VmHost;
    const state = this.#states.get(stateLabel(owner));
    if (state === undefined) return;
    // Values cross into Lua only as call arguments, so the global is set by a
    // chunk that holds the value as a literal: nothing of WebMUSH's is left in
    // the state's globals.
    const source = `_G[${luaLiteral(bytes(name))}] = ${luaLiteral(value)}`;
    try {
      host.run(state, bytes(source), bytes("=setGlobal"));
    } catch (e) {
      if (e instanceof VmDeadError || e instanceof VmReentryRefusedError) return;
      throw e;
    }
  }

  createState(owner: OwnerId): void {
    const label = stateLabel(owner);
    if (this.#states.has(label)) return;
    const host = this.#host;
    if (host === null || host.death !== null) return;
    try {
      const state = host.createState(label);
      this.#states.set(label, state);
      this.#options.prepareState?.(host, state);
    } catch (e) {
      if (e instanceof VmDeadError) return;
      throw e;
    }
  }

  closeState(owner: OwnerId): void {
    const label = stateLabel(owner);
    const state = this.#states.get(label);
    if (state === undefined) return;
    this.#states.delete(label);
    this.#options.stateClosing?.(label);
    const host = this.#host;
    if (host === null || host.death !== null) return;
    try {
      host.closeState(state);
    } catch (e) {
      if (e instanceof VmDeadError) return;
      throw e;
    }
  }
}

/** A Lua expression that makes `value` (a table is made afresh; a placeholder is nil). */
export function luaLiteral(value: LuaValue): string {
  if (value === null) return "nil";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "(0/0)";
    if (value === Infinity) return "(1/0)";
    if (value === -Infinity) return "(-1/0)";
    if (Object.is(value, -0)) return "(-0.0)";
    return value.toString();
  }
  if (value instanceof Uint8Array) {
    let out = '"';
    for (const c of value) {
      out +=
        c >= 0x20 && c < 0x7f && c !== 0x22 && c !== 0x5c
          ? String.fromCharCode(c)
          : `\\${String(c).padStart(3, "0")}`;
    }
    return out + '"';
  }
  if (value.kind === "placeholder") return "nil";
  const parts: string[] = value.array.map(luaLiteral);
  for (const [k, v] of value.keyed) {
    if (k === null || (typeof k === "number" && Number.isNaN(k))) continue;
    parts.push(`[${luaLiteral(k)}] = ${luaLiteral(v)}`);
  }
  return `{${parts.join(", ")}}`;
}
