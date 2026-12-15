// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The regular-expression service (`RegexEngine` of engine/api/regex.ts) on
// the module's PCRE: the same library, matcher and limits as Lua's rex
// library (vm/src/regex_service.c). A match PCRE abandons at its match limit
// or its recursion limit is an `error` with PCRE's code, never "no match".
//
// Compiled patterns live in the module's memory, so they live and die with
// the module instance: once it is dead, `compile`, `exec` and `free` throw the
// host's `VmDeadError`, like every other call, and a pattern compiled by one
// host's engine is refused (a `TypeError`) by another's. After a death the
// engine compiles its patterns again with the new host's engine.
//
// A pattern is a C string to PCRE: it ends at its first zero byte.

import type {
  Regex,
  RegexCompileResult,
  RegexEngine,
  RegexExecResult,
  RegexName,
} from "../api/regex.ts";
import { REGEX_COMPILE, REGEX_EXEC } from "../api/regex.ts";
import type { WebmushVmModule } from "./module.ts";

const COMPILE_BITS = Object.values(REGEX_COMPILE).reduce((a, b) => a | b, 0);
const EXEC_BITS = Object.values(REGEX_EXEC).reduce((a, b) => a | b, 0);

/** PCRE's run-time error codes, as pcre.h and its documentation name them. */
const EXEC_ERRORS: Readonly<Record<number, string>> = {
  [-2]: "null argument",
  [-3]: "bad option",
  [-4]: "bad magic number",
  [-5]: "unknown opcode",
  [-6]: "out of memory",
  [-7]: "no substring",
  [-8]: "match limit exceeded",
  [-9]: "callout error",
  [-10]: "invalid UTF-8 string",
  [-11]: "bad UTF-8 offset",
  [-12]: "partial match",
  [-13]: "bad partial",
  [-14]: "internal error",
  [-15]: "bad count",
  [-16]: "DFA unsupported item",
  [-17]: "DFA unsupported condition",
  [-18]: "DFA match limit",
  [-19]: "DFA workspace size",
  [-20]: "DFA recursion",
  [-21]: "recursion limit exceeded",
  [-22]: "null workspace limit",
  [-23]: "bad newline",
  [-24]: "bad offset",
  [-25]: "short UTF-8",
  [-26]: "recursion loop",
  [-27]: "JIT stack limit",
  [-28]: "bad mode",
  [-29]: "bad endianness",
  [-30]: "DFA bad restart",
  [-31]: "JIT bad option",
  [-32]: "bad length",
  [-33]: "unset",
};

interface Compiled {
  readonly owner: ModuleRegexEngine;
  /** The pattern's address in the module; 0 once freed. */
  ptr: number;
  readonly captureCount: number;
}

/** Calls into the module, with the host's death detection. */
export type ModuleCall = <T>(fn: () => T) => T;

export class ModuleRegexEngine implements RegexEngine {
  readonly #M: WebmushVmModule;
  readonly #call: ModuleCall;
  readonly #compiled = new WeakMap<Regex, Compiled>();
  /** Scratch memory for subjects and offsets, grown as needed. */
  #scratch = 0;
  #scratchSize = 0;

  constructor(M: WebmushVmModule, call: ModuleCall) {
    this.#M = M;
    this.#call = call;
  }

  #room(n: number): number {
    if (n <= this.#scratchSize && this.#scratch !== 0) return this.#scratch;
    if (this.#scratch !== 0) this.#M._free(this.#scratch);
    const size = Math.max(n, 4096);
    this.#scratch = this.#M._malloc(size);
    this.#scratchSize = this.#scratch === 0 ? 0 : size;
    if (this.#scratch === 0) throw new Error("the VM module has no memory for a match");
    return this.#scratch;
  }

  compile(pattern: Uint8Array, options: number): RegexCompileResult {
    if (!(pattern instanceof Uint8Array)) throw new TypeError("a pattern must be bytes");
    if ((options & ~COMPILE_BITS) !== 0 || !Number.isInteger(options)) {
      throw new RangeError(`compile options ${options} hold bits outside REGEX_COMPILE`);
    }
    return this.#call(() => {
      const M = this.#M;
      const zero = pattern.indexOf(0);
      const text = zero < 0 ? pattern : pattern.subarray(0, zero);
      const p = this.#room(text.length + 4 + 16);
      const out = p + ((text.length + 1 + 3) & ~3);
      M.HEAPU8.set(text, p);
      M.HEAPU8[p + text.length] = 0;
      const re = M._vm_regex_compile(p, options, out);
      const view = new DataView(M.HEAPU8.buffer);
      const word = (i: number) => view.getInt32(out + 4 * i, true);
      if (re === 0) {
        const msg = word(2);
        let e = msg;
        while (msg !== 0 && M.HEAPU8[e] !== 0) e++;
        return {
          kind: "error",
          code: word(0),
          offset: word(1),
          message: M.HEAPU8.slice(msg, e),
        } as const;
      }
      const captureCount = word(0);
      const names = readNames(M.HEAPU8, word(3) >>> 0, word(1), word(2));
      const regex: Regex = Object.freeze({ kind: "regex", captureCount, names });
      this.#compiled.set(regex, { owner: this, ptr: re, captureCount });
      return { kind: "ok", regex } as const;
    });
  }

  #get(regex: Regex): Compiled {
    const c = this.#compiled.get(regex);
    if (c === undefined) throw new TypeError("not a pattern compiled by this engine");
    if (c.ptr === 0) throw new Error("the pattern has been freed");
    return c;
  }

  exec(regex: Regex, subject: Uint8Array, startOffset: number, options: number): RegexExecResult {
    const c = this.#get(regex);
    if (!(subject instanceof Uint8Array)) throw new TypeError("a subject must be bytes");
    if ((options & ~EXEC_BITS) !== 0 || !Number.isInteger(options)) {
      throw new RangeError(`exec options ${options} hold bits outside REGEX_EXEC`);
    }
    if (!Number.isInteger(startOffset)) throw new RangeError("the start offset must be an integer");
    return this.#call(() => {
      const M = this.#M;
      const groups = c.captureCount + 1;
      const ovecsize = groups * 3;
      const subjectRoom = (subject.length + 3) & ~3;
      const p = this.#room(subjectRoom + ovecsize * 4);
      const ov = p + subjectRoom;
      M.HEAPU8.set(subject, p);
      const rc = M._vm_regex_exec(c.ptr, p, subject.length, startOffset, options, ov, ovecsize);
      if (rc === -1) return { kind: "no-match" } as const;
      if (rc < 0) {
        return {
          kind: "error",
          code: rc,
          description: EXEC_ERRORS[rc] ?? `PCRE error ${rc}`,
        } as const;
      }
      const offsets = new Int32Array(groups * 2).fill(-1);
      // PCRE sets the groups below rc (unset ones to -1); the rest are untouched
      const set = rc === 0 ? groups : Math.min(rc, groups);
      const words = new Int32Array(M.HEAPU8.buffer, ov, set * 2);
      offsets.set(words);
      return { kind: "match", offsets } as const;
    });
  }

  free(regex: Regex): void {
    const c = this.#compiled.get(regex);
    if (c === undefined) throw new TypeError("not a pattern compiled by this engine");
    if (c.ptr === 0) throw new Error("the pattern has already been freed");
    this.#call(() => {
      this.#M._vm_regex_free(c.ptr);
    });
    c.ptr = 0;
  }
}

/** PCRE's name table: per entry the group number (two bytes, most
 * significant first) then the name, zero-terminated; entries in name order.
 * Returned in the pattern's order (by first group number), each name once
 * with all its groups. */
function readNames(heap: Uint8Array, table: number, count: number, size: number): RegexName[] {
  const byName = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    const e = table + i * size;
    const group = (heap[e]! << 8) | heap[e + 1]!;
    let end = e + 2;
    while (heap[end] !== 0) end++;
    let name = "";
    for (let k = e + 2; k < end; k++) name += String.fromCharCode(heap[k]!);
    const list = byName.get(name);
    if (list) list.push(group);
    else byName.set(name, [group]);
  }
  const names = [...byName.entries()].map(([name, groups]) => ({
    name,
    groups: Object.freeze(groups.sort((a, b) => a - b)),
  }));
  names.sort((a, b) => a.groups[0]! - b.groups[0]!);
  return Object.freeze(names.map((n) => Object.freeze(n))) as RegexName[];
}
