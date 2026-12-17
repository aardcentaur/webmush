// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// World functions as the engine sees them. Types only. The binding is built in
// engine/script (registries, the context, done / stubbed / missing) on top of
// engine/vm-host (the module's routine and the argument buffer); folders that
// implement world functions write against the types here.
//
// In one paragraph: a script calls `WindowCreate(...)`. The module's one C
// routine checks the arguments as MUSHclient's helpers do, in the order
// MUSHclient checks them, so a wrong call fails exactly as on Windows without
// TypeScript being entered. It then hands the arguments to the
// implementation registered under that name, with a context saying which
// state (plugin) called. The implementation returns values (most return one
// number, an error code), or asks for a Lua error. A function nobody has
// implemented yet raises a Lua error that names it.

import type { LuaString, LuaValue, VmHost, VmState } from "./vm.ts";

/** Which table a function is in: `world` (also reached as a global through
 * `_G`'s metatable, as in MUSHclient), `utils`, or `host`: private functions,
 * in no table a script can reach and in no global, handed to set-up chunks
 * (`VmHost.runSetup`) so that replacement modules can call the engine. */
export type WorldTable = "world" | "utils" | "host";

/**
 * A function's name as registries key it: `world.WindowCreate`,
 * `utils.msgbox`. (The name a script sees is `WindowCreate` or
 * `utils.msgbox`: see `WorldContext.name`.)
 */
export type WorldQualifiedName = `${WorldTable}.${string}`;

/**
 * One argument as an implementation receives it, by the kind its signature
 * gives it (engine/script/world-table.ts):
 *
 * | Kind | Arrives as |
 * |---|---|
 * | string | `LuaString`: the bytes, cut at the first zero byte unless the function takes the whole string. **A view of Lua's memory, valid until the function returns or calls back into Lua, whichever comes first**; copy it to keep it |
 * | name (a string marked as a name in the signature) | `string`, one character per byte (U+0000..U+00FF); converted once per state and remembered |
 * | optional string, optional name | as above, or the signature's default when omitted or nil (a `string` default, one character per byte) |
 * | number, optional number | `number` (an omitted optional takes the default) |
 * | boolean, optional boolean | `boolean` (an omitted optional takes the default) |
 * | any | a `LuaValue` (copied: strings are owned `Uint8Array`s), or `undefined` when there is no value at that position (no argument, as opposed to nil) |
 *
 * Variadic arguments follow the declared ones: a joined string (`Note`,
 * `Send`: the `concat` form) is one string argument at its position; groups
 * (`ColourNote`) and repeats (`ANSI`) continue the positions with each
 * argument by its kind; pass-through arguments (`CallPlugin`) are `any`.
 */
export type WorldArg = LuaValue | string | undefined;

/** A value an implementation returns: a `LuaValue`, or a `string` holding
 * one byte per character (U+0000..U+00FF, as names arrive). */
export type WorldValue = LuaValue | string;

/** Returned to make the call end in a Lua error with this message (for the
 * functions that raise one in MUSHclient), raised at the caller's position
 * as `luaL_error` raises. A JavaScript exception thrown by an implementation
 * is a bug instead: the script sees `internal error in <Name>`. */
export interface WorldRaise {
  readonly kind: "raise";
  readonly message: LuaString | string;
}

/**
 * Returned by a function that waited for the player (a dialog or a menu)
 * when the player stopped the script instead of answering. The binding asks
 * for the stop if the page has not already, marks the run as stopping (so
 * it ends as stopped even if the script catches the error and finishes) and
 * raises the message in the script. It is a raise in its own right, so
 * anything that sees it without the binding still ends the call in that
 * error.
 */
export interface WorldStopped extends WorldRaise {
  readonly message: "stopped";
  readonly stopped: true;
}

/**
 * What an implementation returns:
 * - `undefined`: no values (as a C function returning 0);
 * - one `WorldValue` (`null` is one nil);
 * - an array: several values, in order;
 * - a `WorldRaise`: a Lua error;
 * - a `WorldStopped`: the player stopped the script while the call waited.
 */
export type WorldReturn =
  undefined | WorldValue | readonly WorldValue[] | WorldRaise | WorldStopped;

/** What an implementation receives besides its arguments. */
export interface WorldContext {
  /** The calling Lua state: the world's or a plugin's. A coroutine's call is
   * its state's. */
  readonly state: VmState;
  /** Who owns the calling state (`VmState.owner`): the world, or a plugin's
   * ID. MUSHclient's functions act for this owner. */
  readonly owner: string;
  /** The VM, for the functions that call back into Lua. Each call back is a
   * re-entry, charged and capped by the host's depth limits
   * (`VmLimits.reentryWeight`, `reentryCap`); when refused it throws
   * `VmReentryRefusedError`, which the binding turns into the Lua error
   * `C stack overflow` if the implementation lets it through. */
  readonly host: VmHost;
  /** The name as a script sees it: `WindowCreate`, `utils.msgbox`. */
  readonly name: string;
  /** How many arguments the script passed (`lua_gettop`). */
  readonly argumentCount: number;
}

/** An implemented world function. */
export type WorldImplementation = (context: WorldContext, args: readonly WorldArg[]) => WorldReturn;

/**
 * One entry of a registry. "done" is implemented; "stubbed" is a deliberate,
 * permanent stand-in for something a browser cannot do, returning a recorded
 * value. A name with no entry in any registry is **missing**: it still exists
 * as a function, calling it raises a Lua error that names it, and the call is
 * counted.
 */
export type WorldEntry =
  | { readonly status: "done"; readonly implementation: WorldImplementation }
  | {
      readonly status: "stubbed";
      /** The recorded value the stub returns. */
      readonly returns: Exclude<WorldReturn, WorldRaise>;
      /** Why it is a stub (what a browser cannot do). */
      readonly reason: string;
    };

/** The registry an owning folder exports (one file per folder). */
export interface WorldRegistry {
  /** The folder, for messages: `core`, `storage`, `miniwin`, ... */
  readonly owner: string;
  readonly functions: Readonly<Partial<Record<WorldQualifiedName, WorldEntry>>>;
}

// ------------------------------------------------------------ signatures
// The compact form of a signature, as engine/script/world-table.ts holds it
// and engine/vm-host packs it for the module.

/** The argument kinds a signature can give ("name" is a flag on a string
 * kind). */
export type WorldArgKind =
  | "string"
  | "optional string"
  | "number"
  | "optional number"
  | "boolean"
  | "optional boolean"
  | "any";

/** One argument's check. */
export interface WorldArgSpec {
  readonly kind: WorldArgKind;
  /** A name (an identifier such as a trigger, variable, window or font
   * name): converted to a byte string once per state and remembered. */
  readonly name?: boolean;
  /** The whole string, zero bytes included (the 16 length-aware readers). */
  readonly whole?: boolean;
  /** Checked by a stock `luaL_` helper rather than MUSHclient's `my_` one:
   * a method call's error then counts arguments without `self`. */
  readonly stock?: boolean;
  /** Read as an integer (`luaL_checkinteger`, `luaL_optinteger`). */
  readonly integer?: boolean;
  /** For an optional kind: what an omitted or nil argument becomes. */
  readonly default?: WorldValue;
}

/** What happens to arguments past the declared ones. */
export type WorldVariadic =
  | null
  | { readonly kind: "concat"; readonly from: number; readonly separator: string }
  | {
      readonly kind: "groups";
      readonly from: number;
      readonly group: readonly WorldArgSpec[];
      /** Positions within a group (1-based) in the order they are checked. */
      readonly order: readonly number[];
    }
  | { readonly kind: "repeat"; readonly from: number; readonly each: WorldArgSpec }
  | { readonly kind: "pass-through"; readonly from: number };

/** One function's signature in compact form. */
export interface WorldSignature {
  readonly table: WorldTable;
  readonly name: string;
  /** Declared arguments; `args[0]` is argument 1. */
  readonly args: readonly WorldArgSpec[];
  /** The order the checks run in: argument numbers, and `"variadic"` where
   * the variadic part is read. */
  readonly order: readonly (number | "variadic")[];
  readonly variadic: WorldVariadic;
}

/**
 * Called by engine/vm-host for every call of a world function, after the
 * module checked its arguments. `index` is the function's position in the
 * signatures given to `attachWorldFunctions`. It must not throw, except a
 * `VmDeadError` (which must unwind through the module).
 */
export type WorldDispatch = (
  index: number,
  state: VmState,
  args: readonly WorldArg[],
  argumentCount: number,
) => WorldReturn;

/** What engine/script hands engine/vm-host once, before the first state. */
export interface WorldBindingSpec {
  /** Every function, in index order. */
  readonly functions: readonly WorldSignature[];
  /** Globals every new state gets (the constant tables). */
  readonly globals: readonly (readonly [string, LuaValue])[];
  readonly dispatch: WorldDispatch;
}
