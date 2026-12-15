// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `Accelerator`, `AcceleratorTo` and `AcceleratorList`
// (methods_accelerators.cpp; the key strings of Utilities.cpp's
// `StringToKeyCode` and `KeyCodeToString`), and what a bound key does when
// pressed (sendvw.cpp `OnAcceleratorCommand`).
//
// A key string is parts joined by `+`, each trimmed and compared without
// regard to case: `Alt`, `Ctrl`, `Shift` (each at most once) and at most one
// key name from MUSHclient's table. An unknown part, a modifier twice or two
// keys is refused (30046). An empty string, or modifiers alone, is accepted
// as a key with no code, as MUSHclient accepts it.
//
// Binding a key replaces what that key (with the same modifiers) was bound
// to; an empty `Send` unbinds it. MUSHclient remembers which command it gave
// each key it has ever bound (at most 1,000 keys per world, then 30046), and
// `AcceleratorList` lists every one of them with what it was last bound to,
// an unbound key included, as MUSHclient's does. What the page catches is the
// keys bound now. Each binding remembers the plugin that made it; when its
// plugin is gone the key does nothing.
//
// `RestoreAccelerator` exists only in the build of MUSHclient the Aardwolf
// package ships, whose source is not available: it takes a key string and
// gives the key back to the client's own handling by removing the script's
// binding, with 0 for success. That is inferred from how plugins call it,
// not from the build's source.
//
// The table is the world's; it lives as long as the world is open (a reload
// of the module keeps it, and plugins that bind keys again at load replace
// their own entries).

import type { ByteString, OwnerId } from "../../api/model.ts";
import { KEY_NAMES, keyNameOf } from "../../../protocol/keys.ts";
import { ctx, done, E, listOrNil, num, type Registry, str, toShort } from "./common.ts";

/** Windows' accelerator flags. */
const FVIRTKEY = 0x01;
const FNOINVERT = 0x02;
const FSHIFT = 0x04;
const FCONTROL = 0x08;
const FALT = 0x10;

/** MUSHclient's first accelerator command and how many it has. */
const FIRST_COMMAND = 12000;
const COMMAND_COUNT = 1000;

/** `eSendToLast`: send-to numbers run from 0 to one below this. */
const SEND_TO_LAST = 15;

/** `eSendToExecute`. */
export const SEND_TO_EXECUTE = 10;

/** `StringToKeyCode`: the flags and the key's code, or null where MUSHclient throws. */
export function parseKey(key: ByteString): { virt: number; code: number } | null {
  let virt = FVIRTKEY;
  let code = 0;
  if (key === "") return { virt, code };
  for (const raw of key.split("+")) {
    const part = raw.replace(/^[\s]+|[\s]+$/g, "");
    const lower = part.toLowerCase();
    if (lower === "alt") {
      if (virt & FALT) return null;
      virt |= FALT;
    } else if (lower === "ctrl") {
      if (virt & FCONTROL) return null;
      virt |= FCONTROL;
    } else if (lower === "shift") {
      if (virt & FSHIFT) return null;
      virt |= FSHIFT;
    } else {
      const found = KEY_NAMES.find((n) => n.name.toLowerCase() === lower);
      if (found === undefined || code !== 0) return null;
      code = found.code;
    }
  }
  return { virt, code };
}

/** `KeyCodeToString`: `Shift+`, `Ctrl+`, `Alt+`, then the key's name. */
export function keyString(virt: number, code: number): string {
  let out = "";
  if (virt & FSHIFT) out += "Shift+";
  if (virt & FCONTROL) out += "Ctrl+";
  if (virt & FALT) out += "Alt+";
  // A key with no code (modifiers alone) is written as the C string it is: nothing.
  return out + (code === 0 ? "" : (keyNameOf(code) ?? String.fromCharCode(code & 0xff)));
}

/** What a bound key does. */
export interface Binding {
  readonly key: string;
  readonly send: ByteString;
  readonly sendTo: number;
  /** The plugin that bound it, or null for the world. */
  readonly plugin: OwnerId;
}

/** A world's keys, as MUSHclient's document keeps them. */
export class AcceleratorTable {
  /** `m_AcceleratorToCommandMap`: every key ever bound, by flags and code, to its command. */
  readonly #commands = new Map<number, number>();
  /** `m_CommandToMacroMap` and its relatives: what each command last did. */
  readonly #macros = new Map<number, Binding>();
  /** The keys bound now (the accelerator table itself). */
  readonly #live = new Set<number>();
  #next = FIRST_COMMAND;
  readonly #changed: () => void;

  constructor(changed: () => void = () => {}) {
    this.#changed = changed;
  }

  /** `AcceleratorTo`: MUSHclient's result code. */
  bind(key: ByteString, send: ByteString, sendTo: number, plugin: OwnerId): number {
    if (sendTo < 0 || sendTo >= SEND_TO_LAST) return E.OptionOutOfRange;
    const parsed = parseKey(key);
    if (parsed === null) return E.BadParameter;
    const virt = parsed.virt | FNOINVERT;
    const id = (virt << 16) | parsed.code;
    if (send === "") {
      // The key is unbound; what it was bound to is still listed.
      if (this.#live.delete(id)) this.#changed();
      return E.OK;
    }
    let command = this.#commands.get(id);
    if (command === undefined) {
      if (this.#next >= FIRST_COMMAND + COMMAND_COUNT) return E.BadParameter;
      command = this.#next++;
      this.#commands.set(id, command);
    }
    this.#macros.set(command, { key: keyString(virt, parsed.code), send, sendTo, plugin });
    this.#live.add(id);
    this.#changed();
    return E.OK;
  }

  /**
   * `RestoreAccelerator`: the script's binding for `key` is removed, so the
   * page's own handling of the key returns; what the key was bound to is
   * still listed, as after an empty `Send`. The same key strings are refused
   * as `bind` refuses them. A key nothing is bound to is accepted too.
   */
  restore(key: ByteString): number {
    const parsed = parseKey(key);
    if (parsed === null) return E.BadParameter;
    const id = ((parsed.virt | FNOINVERT) << 16) | parsed.code;
    if (this.#live.delete(id)) this.#changed();
    return E.OK;
  }

  /** `AcceleratorList`: `key = send`, with `\t[n]` for a send-to other than execute. */
  list(): string[] {
    return [...this.#commands]
      .sort((a, b) => a[0] - b[0])
      .map(([, command]) => {
        const b = this.#macros.get(command);
        if (b === undefined) return "";
        return `${b.key} = ${b.send}${b.sendTo === SEND_TO_EXECUTE ? "" : `\t[${b.sendTo}]`}`;
      });
  }

  /** The keys bound now, in MUSHclient's order (by flags, then code). */
  bound(): Binding[] {
    return [...this.#live]
      .sort((a, b) => a - b)
      .flatMap((id) => {
        const command = this.#commands.get(id);
        const b = command === undefined ? undefined : this.#macros.get(command);
        return b === undefined ? [] : [b];
      });
  }

  /** What `key` (as `bound` names it) is bound to now, if anything. */
  find(key: string): Binding | undefined {
    return this.bound().find((b) => b.key === key);
  }
}

/** The three functions, acting on the world's table. */
export function createAcceleratorRegistry(table: AcceleratorTable): {
  readonly owner: string;
  readonly functions: Registry;
} {
  return {
    owner: "ui",
    functions: {
      "world.Accelerator": done((c, a) => {
        const { owner } = ctx(c);
        return table.bind(str(a[0]), str(a[1]), SEND_TO_EXECUTE, owner);
      }),
      "world.AcceleratorTo": done((c, a) => {
        const { owner } = ctx(c);
        return table.bind(str(a[0]), str(a[1]), toShort(num(a[2])), owner);
      }),
      "world.AcceleratorList": done(() => listOrNil(table.list())),
      "world.RestoreAccelerator": done((_c, a) => table.restore(str(a[0]))),
    },
  };
}

/** The names of `createAcceleratorRegistry`'s functions. */
export const ACCELERATOR_FUNCTIONS: readonly string[] = [
  "Accelerator",
  "AcceleratorTo",
  "AcceleratorList",
  "RestoreAccelerator",
];
