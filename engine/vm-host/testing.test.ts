// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Helpers shared by this folder's tests (a .test.ts file, so that it is
// never built for the browser; it holds no tests of its own).

import probeFactory from "../../vm/build/probe/webmush-vm.js";
import type { LuaValue, VmCallResult, VmHost, VmResult, VmState } from "../api/vm.ts";
import type { WorldArg, WorldReturn, WorldSignature } from "../api/world.ts";
import { VmDeadError, VmReentryRefusedError } from "./errors.ts";
import type { WebmushVmFactory } from "./module.ts";
import { attachWorldFunctions } from "./world.ts";

/** The test build (vm/build/probe): the same sources plus the `_webmush`
 * probes (nesting counts and the like) and the `_webmush.host` re-entry hook. */
export const PROBE_FACTORY = probeFactory as WebmushVmFactory;

/** User agents, one per column of the limits table. */
export const UA = {
  chromium:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  firefox: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
  other:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
} as const;

export const b = (s: string): Uint8Array => new TextEncoder().encode(s);
export const t = (u: Uint8Array): string => new TextDecoder().decode(u);

/** A result with its byte strings shown as text, for assertions. */
export function show(r: VmResult | VmCallResult | LuaValue | readonly LuaValue[]): unknown {
  return JSON.parse(
    JSON.stringify(r, (_k, v: unknown) => (v instanceof Uint8Array ? `<${t(v)}>` : v)),
  );
}

/** The values of an ok result; fails the test otherwise. */
export function values(r: VmResult | VmCallResult): readonly LuaValue[] {
  if (r.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(show(r))}`);
  return r.values;
}

/** A stand-in world function: the calling state and every argument as given
 * (strings as bytes). */
export type StandIn = (state: VmState, args: readonly WorldArg[]) => WorldReturn;

/**
 * Binds stand-in world functions (global names, every argument passed
 * through) to a host before its first state, with the binding's rules for
 * exceptions: a refused re-entry becomes the Lua error "C stack overflow",
 * a death unwinds, anything else becomes "internal error in <name>".
 */
export function bindStandIns(host: VmHost, functions: Readonly<Record<string, StandIn>>): void {
  const names = Object.keys(functions);
  const signatures: WorldSignature[] = names.map((name) => ({
    table: "world",
    name,
    args: [],
    order: ["variadic"],
    variadic: { kind: "pass-through", from: 1 },
  }));
  attachWorldFunctions(host, {
    functions: signatures,
    globals: [],
    dispatch: (index, state, args) => {
      const name = names[index] as string;
      try {
        return (functions[name] as StandIn)(state, args);
      } catch (e) {
        if (e instanceof VmDeadError) throw e;
        if (e instanceof VmReentryRefusedError) {
          return { kind: "raise", message: "C stack overflow" };
        }
        return { kind: "raise", message: `internal error in ${name}: ${String(e)}` };
      }
    },
  });
}
