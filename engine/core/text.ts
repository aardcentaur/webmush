// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's text conversions that triggers, aliases and timers depend on:
// match text to regular expression, escape sequences in send text, wildcard
// and variable substitution, labels, and speedwalks. Pure functions over
// byte strings (one character per byte).

import type { ByteString } from "../api/model.ts";
import type { Regex } from "../api/regex.ts";

/** A byte string to bytes. */
export function toBytes(text: ByteString): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** Bytes to a byte string. */
export function fromBytes(bytes: Uint8Array): ByteString {
  let out = "";
  const step = 8192;
  for (let i = 0; i < bytes.length; i += step) {
    out += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return out;
}

/** Everything before the first zero byte: MUSHclient passes these strings as C strings. */
export function cString(text: ByteString): ByteString {
  const zero = text.indexOf("\0");
  return zero === -1 ? text : text.slice(0, zero);
}

function isAlnum(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

function isAlpha(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function isSpace(c: number): boolean {
  return c === 0x20 || (c >= 0x09 && c <= 0x0d);
}

function isXDigit(c: number): boolean {
  return isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

/** ASCII lower case only, as C's `tolower` in the "C" locale. */
export function asciiLower(text: ByteString): ByteString {
  return text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/**
 * `CString::TrimLeft` and `TrimRight` with no argument: C's `isspace` in the
 * "C" locale (tab, line feed, vertical tab, form feed, carriage return,
 * space). Byte 0xA0 is not a space here, although JavaScript's `trim`
 * removes it.
 */
export function cTrim(text: ByteString): ByteString {
  const space = (c: number): boolean => c === 0x20 || (c >= 0x09 && c <= 0x0d);
  let a = 0;
  let b = text.length;
  while (a < b && space(text.charCodeAt(a))) a++;
  while (b > a && space(text.charCodeAt(b - 1))) b--;
  return text.slice(a, b);
}

/**
 * Match text that is not a regular expression, made into one
 * (`ConvertToRegularExpression`, Utilities.cpp): anchored at both ends;
 * letters, digits, spaces and bytes from 0x80 copied; `*` becomes a lazy
 * wildcard `(.*?)`; a newline becomes `\n`; other control bytes become
 * `\xhh`; every other byte is escaped with a backslash.
 */
export function convertToRegularExpression(
  match: ByteString,
  wholeLine = true,
  asterisksAreWildcards = true,
): ByteString {
  let out = wholeLine ? "^" : "";
  for (const ch of cString(match)) {
    const c = ch.charCodeAt(0);
    if (c === 0x0a) out += "\\n";
    else if (c < 0x20) out += "\\x" + c.toString(16).padStart(2, "0");
    else if (isAlnum(c) || c === 0x20 || c >= 0x80) out += ch;
    else if (c === 0x2a && asterisksAreWildcards) out += "(.*?)";
    else out += "\\" + ch;
  }
  return wholeLine ? out + "$" : out;
}

/**
 * Backslash escapes in send text (`FixupEscapeSequences`, Utilities.cpp):
 * `\a \b \f \n \r \t \v \' \" \\ \?` and `\xhh` (up to two hex digits); a
 * backslash before any other byte is dropped. A backslash that ends the text
 * is kept, as Fiendish's MUSHclient keeps it. The result ends at the first
 * zero byte, as MUSHclient's does.
 */
export function fixupEscapeSequences(source: ByteString): ByteString {
  let out = "";
  for (let i = 0; i < source.length; i++) {
    let c = source.charCodeAt(i);
    if (c === 0x5c) {
      i++;
      // A zero byte ends the text just as the end of the string does.
      if (i >= source.length || source.charCodeAt(i) === 0) {
        out += "\\";
        break;
      }
      c = source.charCodeAt(i);
      switch (c) {
        case 0x61:
          c = 0x07;
          break; // a
        case 0x62:
          c = 0x08;
          break; // b
        case 0x66:
          c = 0x0c;
          break; // f
        case 0x6e:
          c = 0x0a;
          break; // n
        case 0x72:
          c = 0x0d;
          break; // r
        case 0x74:
          c = 0x09;
          break; // t
        case 0x76:
          c = 0x0b;
          break; // v
        case 0x78: {
          // x: up to two hex digits
          let value = 0;
          let digits = 0;
          while (digits < 2 && i + 1 < source.length && isXDigit(source.charCodeAt(i + 1))) {
            const d = source.charCodeAt(i + 1);
            const upper = d >= 0x61 ? d - 32 : d;
            value = (value << 4) + (upper >= 0x41 ? upper - 0x41 + 10 : upper - 0x30);
            i++;
            digits++;
          }
          c = value & 0xff;
          break;
        }
        default:
          break; // the byte itself ( \' \" \\ \? and any other)
      }
    }
    out += String.fromCharCode(c);
  }
  return cString(out);
}

/**
 * The state of one successful match, from which wildcards are read: the
 * subject, the offsets PCRE gave, and how many groups took part (PCRE's
 * return count: one more than the highest group set).
 */
export interface MatchState {
  readonly subject: ByteString;
  readonly offsets: Int32Array;
  readonly count: number;
  readonly regex: Regex;
}

/** Builds the match state from an exec result's offsets. */
export function matchState(regex: Regex, subject: ByteString, offsets: Int32Array): MatchState {
  let count = 0;
  for (let i = 0; 2 * i < offsets.length; i++) {
    if ((offsets[2 * i] ?? -1) >= 0) count = i + 1;
  }
  return { subject, offsets, count, regex };
}

/** Wildcard `n` (`t_regexp::GetWildcard`): empty when the group did not take part. */
export function wildcardByNumber(state: MatchState, n: number): ByteString {
  if (n < 0 || n >= state.count) return "";
  const start = state.offsets[2 * n] ?? -1;
  const end = state.offsets[2 * n + 1] ?? -1;
  if (start < 0 || end < start) return "";
  return cString(state.subject.slice(start, end));
}

/**
 * A wildcard by name or number (`t_regexp::GetWildcard (name)`): a string of
 * digits is a number; a name with several groups (duplicate names) takes the
 * first group, then any later group that is in range and not empty.
 */
export function wildcardByName(state: MatchState, name: ByteString): ByteString {
  if (/^[0-9]+$/.test(name)) return wildcardByNumber(state, Number.parseInt(name, 10));
  let chosen = -1;
  for (const entry of state.regex.names) {
    if (entry.name !== name) continue;
    entry.groups.forEach((n, index) => {
      if (index === 0 && chosen === -1) {
        if (n >= 0 && n <= state.count) chosen = n;
        return;
      }
      if (n < 0 || n > state.count || wildcardByNumber(state, n) === "") return;
      chosen = n;
    });
  }
  return chosen === -1 ? "" : wildcardByNumber(state, chosen);
}

/**
 * A wildcard made ready for where it is going (`FixWildcard`, evaluate.cpp):
 * lower-cased if asked; for send-to-script (12, 14) backslashes and double
 * quotes escaped, as for any language but VBscript.
 */
export function fixWildcard(wildcard: ByteString, lower: boolean, sendTo: number): ByteString {
  let out = lower ? asciiLower(wildcard) : wildcard;
  if (sendTo === 12 || sendTo === 14) {
    out = out.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }
  return out;
}

/** What `fixSendText` needs besides the text. */
export interface SendTextContext {
  readonly sendTo: number;
  readonly match: MatchState | null;
  readonly lowerWildcards: boolean;
  readonly expandVariables: boolean;
  readonly expandWildcards: boolean;
  /** Escape variables for use inside a pattern. */
  readonly fixRegexps: boolean;
  /** The pattern is a regular expression (escaping rules differ). */
  readonly isRegexp: boolean;
  /** Raise an error for an undefined variable or a bare `@`. */
  readonly throwErrors: boolean;
  /** The item's name, for `%N`. */
  readonly name: ByteString | null;
  /** The owner's variable, by lower-cased name. */
  variable(name: ByteString): ByteString | undefined;
}

/** Raised by `fixSendText` when asked to (an alias's undefined variable). */
export class SendTextError extends Error {}

/**
 * Expands send text (`FixSendText`, evaluate.cpp): `@name` and `@!name`
 * become variables (`@@` is `@`); `%0`..`%9`, `%<name>` become wildcards;
 * `%%` is `%`; `%N` is the item's name; `%C` (the clipboard) expands to
 * nothing, since the engine cannot read the clipboard. Anything else after
 * `%` is kept.
 */
export function fixSendText(source: ByteString, ctx: SendTextContext): ByteString {
  let out = "";
  let start = 0;
  let i = 0;
  const text = cString(source);
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x40 /* @ */) {
      if (!ctx.expandVariables) {
        i++;
        continue;
      }
      out += text.slice(start, i);
      i++;
      if (text.charCodeAt(i) === 0x40) {
        i++;
        start = i;
        out += "@";
        continue;
      }
      let escape = ctx.fixRegexps;
      if (text.charCodeAt(i) === 0x21 /* ! */) {
        i++;
        escape = false;
      }
      const nameStart = i;
      while (i < text.length && (text.charCodeAt(i) === 0x5f || isAlnum(text.charCodeAt(i)))) i++;
      const name = text.slice(nameStart, i);
      if (name === "") {
        if (ctx.throwErrors) throw new SendTextError("@ must be followed by a variable name");
      } else {
        const value = ctx.variable(asciiLower(name));
        if (value === undefined) {
          if (ctx.throwErrors) {
            throw new SendTextError(`Variable '${asciiLower(name)}' is not defined.`);
          }
        } else {
          let contents = cString(value);
          if (escape) {
            let escaped = "";
            for (const ch of contents) {
              const b = ch.charCodeAt(0);
              if (b < 0x20) continue;
              if (ctx.isRegexp) escaped += !isAlnum(b) && b !== 0x20 ? "\\" + ch : ch;
              else if (b !== 0x2a) escaped += ch;
            }
            contents = escaped;
          }
          if (!ctx.fixRegexps) contents = fixWildcard(contents, false, ctx.sendTo);
          out += contents;
        }
      }
      start = i;
      continue;
    }
    if (c === 0x25 /* % */) {
      if (!ctx.expandWildcards) {
        i++;
        continue;
      }
      const next = text.charCodeAt(i + 1);
      if (next === 0x25) {
        out += text.slice(start, i + 1);
        i += 2;
        start = i;
      } else if (isDigit(next)) {
        out += text.slice(start, i);
        if (ctx.match !== null) {
          out += fixWildcard(
            wildcardByNumber(ctx.match, next - 0x30),
            ctx.lowerWildcards,
            ctx.sendTo,
          );
        }
        i += 2;
        start = i;
      } else if (next === 0x3c /* < */) {
        out += text.slice(start, i);
        i += 2;
        const nameStart = i;
        while (i < text.length && text.charCodeAt(i) !== 0x3e) i++;
        const name = text.slice(nameStart, i);
        if (name !== "" && ctx.match !== null) {
          out += fixWildcard(wildcardByName(ctx.match, name), ctx.lowerWildcards, ctx.sendTo);
        }
        if (text.charCodeAt(i) === 0x3e) i++;
        start = i;
      } else if (next === 0x43 || next === 0x63 /* C c */) {
        out += text.slice(start, i);
        i += 2;
        start = i;
      } else if (next === 0x4e || next === 0x6e /* N n */) {
        out += text.slice(start, i);
        if (ctx.name !== null) out += ctx.name;
        i += 2;
        start = i;
      } else {
        i++;
      }
      continue;
    }
    i++;
  }
  return out + text.slice(start);
}

/**
 * Whether a label is valid (`CheckLabel`, doc.cpp): a letter, then letters,
 * digits and underscores (and dots for script names).
 */
export function isValidLabel(label: ByteString, script = false): boolean {
  if (label.length === 0 || !isAlpha(label.charCodeAt(0))) return false;
  for (let i = 1; i < label.length; i++) {
    const c = label.charCodeAt(i);
    if (!isAlpha(c) && !isDigit(c) && c !== 0x5f && (c !== 0x2e || !script)) return false;
  }
  return true;
}

const SPEEDWALK_DIRECTIONS: Readonly<Record<string, string>> = {
  n: "north",
  s: "south",
  e: "east",
  w: "west",
  u: "up",
  d: "down",
};

/**
 * Evaluates a speedwalk (`DoEvaluateSpeedwalk`, methods_speedwalks.cpp):
 * `3n 2e`, `{comments}`, `(ne/sw)`, `F` for the filler, and `C O L K`
 * (close, open, lock, unlock) before a direction. Each step is one line
 * ending in CR LF. An error comes back as text starting with `*`.
 */
export function evaluateSpeedwalk(walk: ByteString, filler: ByteString): ByteString {
  let out = "";
  let p = 0;
  const text = cString(walk);
  const at = (i: number): number => (i < text.length ? text.charCodeAt(i) : 0);
  const upper = (c: number): number => (c >= 0x61 && c <= 0x7a ? c - 32 : c);
  while (p < text.length) {
    while (isSpace(at(p))) p++;
    if (at(p) === 0x7b /* { */) {
      while (p < text.length && at(p) !== 0x7d) p++;
      if (at(p) !== 0x7d) return "*Comment code of '{' not terminated by a '}'";
      p++;
      continue;
    }
    let count = 0;
    while (isDigit(at(p))) {
      count = count * 10 + (at(p) - 0x30);
      p++;
      if (count > 99) return "*Speed walk counter exceeds 99";
    }
    if (count === 0) count = 1;
    while (isSpace(at(p))) p++;
    if (count > 1 && at(p) === 0) return "*Speed walk counter not followed by an action";
    if (count > 1 && at(p) === 0x7b) return "*Speed walk counter may not be followed by a comment";
    if (at(p) === 0) break;
    const action = upper(at(p));
    if (action === 0x43 || action === 0x4f || action === 0x4c || action === 0x4b) {
      if (count > 1) {
        return "*Action code of C, O, L or K must not follow a speed walk count (1-99)";
      }
      out += { 0x43: "close ", 0x4f: "open ", 0x4c: "lock ", 0x4b: "unlock " }[action] ?? "";
      p++;
      while (isSpace(at(p))) p++;
      if (at(p) === 0 || upper(at(p)) === 0x46 || at(p) === 0x7b) {
        return "*Action code of C, O, L or K must be followed by a direction";
      }
    }
    let step: string;
    const c = upper(at(p));
    if ("NSEWUD".includes(String.fromCharCode(c))) {
      step = SPEEDWALK_DIRECTIONS[String.fromCharCode(c).toLowerCase()] ?? "";
    } else if (c === 0x46 /* F */) {
      step = filler;
    } else if (c === 0x28 /* ( */) {
      p++;
      const begin = p;
      while (p < text.length && at(p) !== 0x29) p++;
      if (at(p) !== 0x29) return "*Action code of '(' not terminated by a ')'";
      step = text.slice(begin, p);
      const slash = step.indexOf("/");
      if (slash !== -1) step = step.slice(0, slash);
    } else {
      return `**Invalid direction '${text.charAt(
        p,
      )}' in speed walk, must be N, S, E, W, U, D, F, or (something)`;
    }
    p++;
    for (let j = 0; j < count; j++) out += step + "\r\n";
  }
  return out;
}

/**
 * MUSHclient's table of directions (Mapping.cpp `LoadMapDirections`): for
 * each name, the short form it is logged as, the word sent, and the
 * reverse.
 */
const MAP_DIRECTIONS: ReadonlyMap<string, { log: string; send: string; reverse: string }> = (() => {
  const full: [string, string, string, string][] = [
    ["north", "n", "north", "s"],
    ["south", "s", "south", "n"],
    ["east", "e", "east", "w"],
    ["west", "w", "west", "e"],
    ["up", "u", "up", "d"],
    ["down", "d", "down", "u"],
    ["ne", "ne", "ne", "sw"],
    ["nw", "nw", "nw", "se"],
    ["se", "se", "se", "nw"],
    ["sw", "sw", "sw", "ne"],
    ["f", "f", "f", "f"],
  ];
  const map = new Map<string, { log: string; send: string; reverse: string }>();
  for (const [name, log, send, reverse] of full) map.set(name, { log, send, reverse });
  for (const [short, name] of [
    ["n", "north"],
    ["s", "south"],
    ["e", "east"],
    ["w", "west"],
    ["u", "up"],
    ["d", "down"],
  ] as const) {
    const entry = map.get(name);
    if (entry !== undefined) map.set(short, entry);
  }
  return map;
})();

/** C's `tolower` on each ASCII letter. */
function lowerAscii(text: ByteString): ByteString {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * Reverses a speedwalk (`DoReverseSpeedwalk`, methods_speedwalks.cpp): the
 * steps in the opposite order, each direction its reverse (`(ne/sw)`
 * becomes `(sw/ne)`, `(ne)` becomes `(sw)`), with the same counts and
 * door actions; spaces, new lines and comments are kept in their reversed
 * places. An error comes back as text starting with `*`.
 */
export function reverseSpeedwalk(walk: ByteString): ByteString {
  const text = cString(walk);
  const at = (i: number): number => (i < text.length ? text.charCodeAt(i) : 0);
  const upper = (c: number): number => (c >= 0x61 && c <= 0x7a ? c - 32 : c);
  let out = "";
  let p = 0;
  while (p < text.length) {
    // Spaces are kept; carriage returns are dropped.
    while (isSpace(at(p))) {
      const c = text[p];
      if (c === "\n") out = "\r\n" + out;
      else if (c !== "\r") out = c + out;
      p++;
    }
    if (at(p) === 0x7b /* { */) {
      let comment = "";
      while (p < text.length && at(p) !== 0x7d) comment += text[p++];
      if (at(p) !== 0x7d) return "*Comment code of '{' not terminated by a '}'";
      p++;
      out = comment + "}" + out;
      continue;
    }
    let count = 0;
    while (isDigit(at(p))) {
      count = count * 10 + (at(p) - 0x30);
      p++;
      if (count > 99) return "*Speed walk counter exceeds 99";
    }
    if (count === 0) count = 1;
    while (isSpace(at(p))) p++;
    if (count > 1 && at(p) === 0) return "*Speed walk counter not followed by an action";
    if (count > 1 && at(p) === 0x7b) return "*Speed walk counter may not be followed by a comment";
    if (at(p) === 0) break;
    let action = "";
    const a = upper(at(p));
    if (a === 0x43 || a === 0x4f || a === 0x4c || a === 0x4b) {
      if (count > 1) {
        return "*Action code of C, O, L or K must not follow a speed walk count (1-99)";
      }
      action = text[p++] ?? "";
      while (isSpace(at(p))) p++;
      if (at(p) === 0 || upper(at(p)) === 0x46 || at(p) === 0x7b) {
        return "*Action code of C, O, L or K must be followed by a direction";
      }
    }
    let step: string;
    const c = upper(at(p));
    if ("NSEWUDF".includes(String.fromCharCode(c))) {
      step = MAP_DIRECTIONS.get(String.fromCharCode(c).toLowerCase())?.reverse ?? "";
    } else if (c === 0x28 /* ( */) {
      p++;
      let inner = "";
      while (p < text.length && at(p) !== 0x29) inner += lowerAscii(text[p++] ?? "");
      if (at(p) !== 0x29) return "*Action code of '(' not terminated by a ')'";
      const slash = inner.indexOf("/");
      if (slash === -1) {
        // No slash: the whole thing reversed if it is a known direction (ne becomes sw).
        inner = MAP_DIRECTIONS.get(inner)?.reverse ?? inner;
      } else inner = inner.slice(slash + 1) + "/" + inner.slice(0, slash);
      step = "(" + inner + ")";
    } else {
      return `*Invalid direction '${text.charAt(
        p,
      )}' in speed walk, must be N, S, E, W, U, D, F, or (something)`;
    }
    p++;
    out = (count > 1 ? `${count}${action}${step}` : action + step) + out;
  }
  return out;
}

/** `trim` of MUSHclient's stdafx.h: spaces, tabs, carriage returns and new lines. */
function trimSpaces(text: ByteString): ByteString {
  return text.replace(/^[ \t\r\n]+/, "").replace(/[ \t\r\n]+$/, "");
}

/**
 * Removes backtracks from a speedwalk (`RemoveBacktracks`,
 * methods_speedwalks.cpp): the walk is evaluated, each step turned back into
 * its short form where it has one, a step that undoes the one before it
 * removes both, and the rest written as a speedwalk again (counts up to 99,
 * steps longer than one letter in brackets, a space after each). An empty
 * walk or an error comes back as the evaluation gave it.
 */
export function removeBacktracks(path: ByteString, filler: ByteString): ByteString {
  const walk = evaluateSpeedwalk(path, filler);
  if (walk === "" || walk.startsWith("*")) return walk;
  // `StringToVector (walk, w, ENDLINE)`, trimming spaces.
  const steps: ByteString[] = [];
  let rest = trimSpaces(walk);
  if (rest !== "") {
    while (rest !== "" && rest.includes("\r\n")) {
      const i = rest.indexOf("\r\n");
      steps.push(trimSpaces(rest.slice(0, i)));
      rest = trimSpaces(rest.slice(i + 2));
    }
    steps.push(rest);
  }
  if (steps.length === 0) return "";
  const stack: ByteString[] = [];
  for (const step of steps) {
    const known = MAP_DIRECTIONS.get(lowerAscii(step));
    const direction = known === undefined ? step : known.log;
    const top = stack[stack.length - 1];
    if (top === undefined) stack.push(direction);
    else if (MAP_DIRECTIONS.get(top)?.reverse === direction) stack.pop();
    else stack.push(direction);
  }
  let out = "";
  let prev = "";
  let count = 0;
  const flush = (): void => {
    if (prev !== "") out += (count > 1 ? `${count}${prev}` : prev) + " ";
  };
  for (const item of stack) {
    let direction = trimSpaces(item);
    if (direction === "") continue;
    if (direction.length > 1) direction = "(" + direction + ")";
    if (direction === prev && count < 99) count++;
    else {
      flush();
      prev = direction;
      count = 1;
    }
  }
  flush();
  return out;
}
