// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The regular-expression service the engine's core uses for triggers and
// aliases. It is PCRE, the library MUSHclient uses, running inside the
// WebAssembly module; the core never touches the module itself, only this
// interface. Types only: no code that runs lives in this folder.
//
// Patterns and subjects are bytes, as everything from a MUD is. Offsets are
// byte offsets into the subject.

/** PCRE compile options the engine passes, with PCRE's own bit values. */
export const REGEX_COMPILE = {
  caseless: 0x00000001,
  multiline: 0x00000002,
  dotAll: 0x00000004,
  extended: 0x00000008,
  anchored: 0x00000010,
  ungreedy: 0x00000200,
  utf8: 0x00000800,
  dupNames: 0x00080000,
} as const;

/** PCRE exec options the engine passes, with PCRE's own bit values. */
export const REGEX_EXEC = {
  anchored: 0x00000010,
  notBol: 0x00000080,
  notEol: 0x00000100,
  notEmpty: 0x00000400,
  noUtf8Check: 0x00002000,
} as const;

/** A compiled pattern. Opaque; valid until `free`, or until the module dies. */
export interface Regex {
  readonly kind: "regex";
  /** Number of capturing groups in the pattern. */
  readonly captureCount: number;
  /**
   * Named groups: each name with the group numbers that carry it, in the
   * pattern's order. With duplicate names allowed a name can have several.
   */
  readonly names: readonly RegexName[];
}

export interface RegexName {
  /** The name, one character per byte. */
  readonly name: string;
  readonly groups: readonly number[];
}

export type RegexCompileResult =
  | { readonly kind: "ok"; readonly regex: Regex }
  | {
      readonly kind: "error";
      /** PCRE's message, as bytes. */
      readonly message: Uint8Array;
      /** Byte offset in the pattern where PCRE stopped. */
      readonly offset: number;
      /** PCRE's compile error number. */
      readonly code: number;
    };

export type RegexExecResult =
  | {
      readonly kind: "match";
      /**
       * Start and end byte offsets per group: index 0 and 1 are the whole
       * match, 2 and 3 group 1, and so on. A group that did not take part has
       * -1 for both.
       */
      readonly offsets: Int32Array;
    }
  | { readonly kind: "no-match" }
  | {
      /**
       * PCRE gave up or failed: its match limit, its recursion limit, bad
       * UTF-8, or another run-time error. This is not "no match"; the caller
       * decides what to do with a pattern that fails this way.
       */
      readonly kind: "error";
      /** PCRE's negative return code, for example -8 for the match limit. */
      readonly code: number;
      /** A short English description of the code. */
      readonly description: string;
    };

export interface RegexEngine {
  /** Compiles a pattern with a combination of `REGEX_COMPILE` bits. */
  compile(pattern: Uint8Array, options: number): RegexCompileResult;
  /**
   * Matches `subject` from `startOffset` with a combination of `REGEX_EXEC`
   * bits. The offsets array belongs to the caller.
   */
  exec(regex: Regex, subject: Uint8Array, startOffset: number, options: number): RegexExecResult;
  /** Releases a compiled pattern. Freeing twice is an error the engine reports. */
  free(regex: Regex): void;
}
