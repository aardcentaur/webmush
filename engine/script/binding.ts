// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The world-function binding, the TypeScript side that engine/script owns:
// the registries of implementations, the context each receives, and the three
// states of a function: done (implemented), stubbed (a permanent stand-in
// that returns a recorded value) and missing (not built yet: calling it
// raises a Lua error naming it). The module's routine and the
// argument buffer are engine/vm-host's (world.ts there).
//
//   const host = await loadVmHost();
//   const binding = bindWorldFunctions(host, { registries: REGISTRIES });
//   const world = host.createState("world");   // has every world function

import type { LuaValue, VmHost } from "../api/vm.ts";
import type {
  WorldArg,
  WorldContext,
  WorldEntry,
  WorldQualifiedName,
  WorldRegistry,
  WorldReturn,
  WorldSignature,
  WorldStopped,
} from "../api/world.ts";
import { VmDeadError, VmReentryRefusedError } from "../vm-host/errors.ts";
import { attachWorldFunctions, bytesOf } from "../vm-host/world.ts";
import { HOST_SIGNATURES } from "./host-table.ts";
import { SESSION_REGISTRIES } from "./registries.ts";
import { isStopping, markBound, markStopping } from "./script-host.ts";
import {
  WORLD_AARDWOLF_ONLY,
  WORLD_CONSTANTS,
  WORLD_IN_MODULE,
  WORLD_SIGNATURES,
} from "./world-table.ts";

/** MUSHclient's functions, then the private host functions (host-table.ts). */
const BOUND_SIGNATURES: readonly WorldSignature[] = [...WORLD_SIGNATURES, ...HOST_SIGNATURES];

/** What the binding writes to the engine's log. */
export type WorldLogEntry =
  | { readonly kind: "missing"; readonly name: string; readonly count: number }
  | { readonly kind: "stubbed"; readonly name: string; readonly reason: string }
  | { readonly kind: "exception"; readonly name: string; readonly error: unknown };

export interface WorldBindingOptions {
  /** Every owning folder's registry (engine/script/registries.ts). */
  readonly registries: readonly WorldRegistry[];
  /** The engine's log. Missing functions are logged on their first call
   * (and counted on every call), stubs on their first call, exceptions every
   * time. Default: the console. */
  readonly log?: (entry: WorldLogEntry) => void;
  /** Signatures in place of the generated table (tests only). */
  readonly signatures?: readonly WorldSignature[];
}

/** The binding attached to one host. */
export interface WorldBinding {
  /** Calls of missing functions so far, by the name a script sees. */
  missingCalls(): ReadonlyMap<string, number>;
  /** Names converted from bytes so far (each distinct name is converted once
   * per state and remembered). */
  readonly nameConversions: number;
  /** The functions of the Aardwolf build only that no registry of WebMUSH's builds or
   * stubs: no script state has them (see `bindWorldFunctions`), so calls to them are
   * never in `missingCalls`. */
  readonly absent: ReadonlySet<WorldQualifiedName>;
  /** The state of every function: done, stubbed or missing (an absent one is missing). */
  status(name: WorldQualifiedName): "done" | "stubbed" | "missing" | undefined;
}

/** Thrown when registries cannot be assembled: a name implemented twice, or
 * an implementation without a signature. */
export class WorldRegistryError extends Error {
  override name = "WorldRegistryError";
}

/**
 * One map from every registry: refuses a name implemented twice and an
 * implementation without a signature.
 */
export function assembleRegistries(
  registries: readonly WorldRegistry[],
  signatures: readonly WorldSignature[] = BOUND_SIGNATURES,
): Map<WorldQualifiedName, { entry: WorldEntry; owner: string }> {
  const known = new Set(signatures.map((s) => `${s.table}.${s.name}`));
  const out = new Map<WorldQualifiedName, { entry: WorldEntry; owner: string }>();
  const problems: string[] = [];
  for (const r of registries) {
    for (const [name, entry] of Object.entries(r.functions) as [WorldQualifiedName, WorldEntry][]) {
      if (entry === undefined) continue;
      const before = out.get(name);
      if (before) problems.push(`${name} is implemented twice (${before.owner}, ${r.owner})`);
      else if (!known.has(name)) {
        problems.push(
          `${name} (${r.owner}) has no signature` +
            (WORLD_IN_MODULE.includes(name) ? " (it is C in the module)" : ""),
        );
      } else out.set(name, { entry, owner: r.owner });
    }
  }
  if (problems.length) throw new WorldRegistryError(problems.join("; "));
  return out;
}

/** Whether an implementation said the player stopped the script while it waited. */
function isStoppedResult(r: WorldReturn): r is WorldStopped {
  if (r === null || typeof r !== "object" || Array.isArray(r) || r instanceof Uint8Array) {
    return false;
  }
  const o = r as { kind?: unknown; stopped?: unknown };
  return o.kind === "raise" && o.stopped === true;
}

function defaultLog(e: WorldLogEntry): void {
  if (e.kind === "exception") console.error(`internal error in ${e.name}:`, e.error);
  else if (e.kind === "missing") console.warn(`${e.name} is not implemented yet (called)`);
  else console.warn(`${e.name} is a stub: ${e.reason}`);
}

/** The constant tables as Lua values (strings as bytes). */
function constantGlobals(): [string, LuaValue][] {
  return WORLD_CONSTANTS.map(([name, pairs]) => [
    name,
    {
      kind: "table",
      array: [],
      keyed: pairs.map(
        ([k, v]) =>
          [typeof k === "string" ? bytesOf(k) : k, typeof v === "string" ? bytesOf(v) : v] as const,
      ),
    },
  ]);
}

/**
 * Binds every world and utils function to `host` (before its first state):
 * each state it creates from now on has them, in `world` (and as globals,
 * through `_G`'s metatable) and in `utils`, and the constant tables. The
 * private host functions are bound too; a state has them in no table.
 */
export function bindWorldFunctions(host: VmHost, options: WorldBindingOptions): WorldBinding {
  const everySignature = options.signatures ?? BOUND_SIGNATURES;
  const registry = assembleRegistries(options.registries, everySignature);
  // A function that exists only in the Aardwolf build of MUSHclient and is not
  // built is absent: plugins written for both builds test whether it exists
  // (`if SomeFunction then`, `type (SomeFunction) == "function"`) and take a safe
  // path when it does not, as they do on stock MUSHclient. A name that is
  // present and raises would pass that test and then fail the plugin. It is
  // left out of what the module is given, so it is neither in any state's
  // `world` table nor a global (globals reach the world functions through that
  // table). `utils.functionlist` and `utils.functionargs` give MUSHclient
  // 5.07's own list, with the six command-window functions and
  // `RestoreAccelerator` where scripts have them, and `GetInternalCommandsList`
  // lists menu commands, not functions. Calling one is Lua's own error for
  // calling nil, so it cannot be counted as a missing function called.
  // One that a per-session registry builds (`RestoreAccelerator`) counts as
  // built even in a binding made without that registry, so that whether a
  // name exists never depends on which registries a harness passes: there it
  // is present and raises, as the per-session functions beside it do.
  const builtPerSession = new Set(SESSION_REGISTRIES.flatMap((r) => r.done));
  const absent = new Set<WorldQualifiedName>(
    (WORLD_AARDWOLF_ONLY as readonly WorldQualifiedName[]).filter(
      (n) => !registry.has(n) && !builtPerSession.has(n),
    ),
  );
  const signatures = everySignature.filter((s) => !absent.has(`${s.table}.${s.name}`));
  const log = options.log ?? defaultLog;
  const missing = new Map<string, number>();
  const stubsSeen = new Set<string>();

  type Handler = (context: WorldContext, args: readonly WorldArg[]) => WorldReturn;
  const display = signatures.map((s) => (s.table === "world" ? s.name : `${s.table}.${s.name}`));
  const handlers: Handler[] = signatures.map((s, i) => {
    const name = display[i] as string;
    const found = registry.get(`${s.table}.${s.name}` as WorldQualifiedName);
    if (!found) {
      // missing: the function exists (so `if WindowCreate then` behaves as on
      // MUSHclient), but calling it raises a Lua error naming it, and is counted
      const message = `${name} is not implemented in WebMUSH yet`;
      return () => {
        const n = (missing.get(name) ?? 0) + 1;
        missing.set(name, n);
        if (n === 1) log({ kind: "missing", name, count: n });
        return { kind: "raise", message };
      };
    }
    const entry = found.entry;
    if (entry.status === "stubbed") {
      return () => {
        if (!stubsSeen.has(name)) {
          stubsSeen.add(name);
          log({ kind: "stubbed", name, reason: entry.reason });
        }
        return entry.returns;
      };
    }
    return entry.implementation;
  });

  const attachment = attachWorldFunctions(host, {
    functions: signatures,
    globals: constantGlobals(),
    dispatch: (index, state, args, argumentCount) => {
      const name = display[index] ?? `#${index}`;
      const handler = handlers[index];
      if (!handler) return { kind: "raise", message: `internal error in ${name}` };
      if (isStopping(host)) return { kind: "raise", message: "stopped" };
      const context: WorldContext = { state, owner: state.owner, host, name, argumentCount };
      try {
        const r = handler(context, args);
        if (isStoppedResult(r)) {
          // The player stopped the script while this call waited for the
          // page. The page normally writes the stop signal before it
          // answers; ask for the stop here if it did not. The mark makes
          // the run end as stopped even if the script catches the error.
          if (host.stopDetail() === null) host.requestStop();
          markStopping(host);
          return { kind: "raise", message: r.message };
        }
        return r;
      } catch (e) {
        if (e instanceof VmDeadError) throw e; // must unwind through the module
        // a re-entry refused for depth surfaces as stock Lua's own overflow error
        if (e instanceof VmReentryRefusedError) {
          return { kind: "raise", message: "C stack overflow" };
        }
        // a JavaScript exception is a bug in WebMUSH: logged, and turned into a Lua
        // error so the module and every script's state survive
        try {
          log({ kind: "exception", name, error: e });
        } catch {
          // the log failing must not take the module down either
        }
        return { kind: "raise", message: `internal error in ${name}` };
      }
    },
  });

  markBound(host, new Set(signatures.map((s) => `${s.table}.${s.name}`)));

  return {
    missingCalls: () => new Map(missing),
    absent,
    get nameConversions() {
      return attachment.nameConversions;
    },
    status(name) {
      if (!everySignature.some((s) => `${s.table}.${s.name}` === name)) return undefined;
      const f = registry.get(name);
      return f ? f.entry.status : "missing";
    },
  };
}
