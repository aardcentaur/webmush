// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's built-in mapper (Mapping.cpp, methods_mapping.cpp): a list of
// the directions the player walked, kept while mapping is on, from which a
// speedwalk back can be written. Not any plugin's mapper.
//
// The list fills itself as MUSHclient's does:
// - every line sent to the MUD while mapping is on (`DoSendMsg`, so typed
//   directions, speedwalks, aliases' and scripts' sends alike) is looked up
//   in the direction table (`north`, `n`, ..., `ne`, ..., `f` for filler),
//   in lower case after leading spaces; a direction is added in its short
//   form;
// - with "remove map reverses" on, a direction that reverses the last one
//   removes it instead of being added (a comment at the end is looked past,
//   and kept when the new direction is added after it);
// - a line from the MUD equal to the world's `mapping_failure` text (or
//   matching it as a regular expression when `map_failure_regexp` is on)
//   removes the last item: the last move did not happen.
//
// Comments are `{text}` and a special move is `forwards/backwards`.
//
// MUSHclient shows the list on its status bar each time it changes; that is
// the page's, and is not done here.

import type { ByteString } from "../api/model.ts";
import type { MapperList } from "../api/core.ts";
import { type Regex, REGEX_COMPILE, type RegexEngine } from "../api/regex.ts";

const ENDLINE = "\r\n";

/** A direction: as logged, and its reverse (CMapDirection). */
interface Direction {
  readonly log: ByteString;
  readonly reverse: ByteString;
}

/** `LoadMapDirections`: every name a player may send, with its short form and reverse. */
const DIRECTIONS: ReadonlyMap<ByteString, Direction> = (() => {
  const m = new Map<ByteString, Direction>();
  const full: readonly (readonly [string, string, string])[] = [
    ["north", "n", "s"],
    ["south", "s", "n"],
    ["east", "e", "w"],
    ["west", "w", "e"],
    ["up", "u", "d"],
    ["down", "d", "u"],
    ["ne", "ne", "sw"],
    ["nw", "nw", "se"],
    ["se", "se", "nw"],
    ["sw", "sw", "ne"],
    ["f", "f", "f"],
  ];
  for (const [name, log, reverse] of full) m.set(name, { log, reverse });
  for (const [abbreviation, name] of [
    ["n", "north"],
    ["s", "south"],
    ["e", "east"],
    ["w", "west"],
    ["u", "up"],
    ["d", "down"],
  ] as const) {
    m.set(abbreviation, m.get(name)!);
  }
  return m;
})();

/** CString::TrimLeft: spaces, tabs, and line-feed to carriage-return. */
function trimLeft(s: ByteString): ByteString {
  let i = 0;
  while (i < s.length && (s[i] === " " || (s.charCodeAt(i) >= 9 && s.charCodeAt(i) <= 13))) i++;
  return s.slice(i);
}

/** Lower case as `CString::MakeLower` gives it for the letters a direction can hold. */
function lower(s: ByteString): ByteString {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

/** `{text}`: a comment, as `AddToMap` recognises one. */
function isComment(item: ByteString): boolean {
  return item.length >= 2 && item[0] === "{" && item[item.length - 1] === "}";
}

/** What the failure check reads from the world's options. */
export interface MapperOptions {
  /** `mapping_failure`. */
  readonly failure: ByteString;
  /** `map_failure_regexp`. */
  readonly regexp: boolean;
  /** `utf_8`: the pattern is compiled as UTF-8. */
  readonly utf8: boolean;
}

/** The compiled failure pattern, kept until the pattern, the UTF-8 flag or the engine changes. */
interface Compiled {
  readonly pattern: ByteString;
  readonly utf8: boolean;
  readonly engine: RegexEngine;
  /** null: it did not compile, and the text is compared as it is instead. */
  readonly regex: Regex | null;
}

function toBytes(s: ByteString): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}

/** The mapper's list and flags (`m_strMapList`, `m_bMapping`, `m_bRemoveMapReverses`). */
export class Mapper implements MapperList {
  /** `m_bMapping`: off in a new world, and not saved with it. */
  enabled = false;
  /** `m_bRemoveMapReverses`: on in a new world, and not saved with it. */
  removeReverses = true;
  readonly #items: ByteString[] = [];
  #compiled: Compiled | null = null;

  get items(): readonly ByteString[] {
    return this.#items;
  }

  add(item: ByteString): void {
    this.#items.push(item);
  }

  removeLast(): boolean {
    if (this.#items.length === 0) return false;
    this.#items.pop();
    return true;
  }

  clear(): boolean {
    if (this.#items.length === 0) return false;
    this.#items.length = 0;
    return true;
  }

  /** `AddToMap`: a line sent to the MUD (with its line ending), while mapping is on. */
  sent(text: ByteString): void {
    if (!this.enabled) return;
    let str = trimLeft(lower(text));
    let newline: number;
    const list = this.#items;
    while ((newline = str.indexOf(ENDLINE)) !== -1) {
      const direction = DIRECTIONS.get(str.slice(0, newline));
      if (direction !== undefined) {
        if (this.removeReverses && list.length > 0) {
          let comment = list[list.length - 1]!;
          // A comment at the end is looked past (and put back if the new
          // direction is added after it).
          if (isComment(comment) && list.length > 1) list.pop();
          else comment = "";
          let last = list[list.length - 1]!;
          const slash = last.indexOf("/");
          if (slash !== -1) {
            // A special move: its own reverse is what reverses it.
            last = last.slice(slash + 1);
            const reverse = DIRECTIONS.get(last);
            if (reverse !== undefined && reverse.log === direction.log) list.pop();
            else list.push(direction.log);
          } else if (last === direction.reverse) {
            list.pop();
          } else {
            if (comment !== "") list.push(comment);
            list.push(direction.log);
          }
        } else {
          list.push(direction.log);
        }
      }
      str = str.slice(newline + ENDLINE.length);
    }
  }

  /**
   * The mapping-failure check on a line from the MUD: while mapping is on and
   * the world has a failure text, a line equal to it (or matched by it, as a
   * regular expression) removes the last item.
   *
   * MUSHclient compiles the pattern when the world is opened or the mapper's
   * dialog closes, and a pattern that does not compile switches
   * `map_failure_regexp` off after a message box; the text is then compared
   * as it is. Here it is compiled the first time it is needed after it
   * changes, and one that does not compile is compared as it is, the option
   * left as it was.
   */
  lineReceived(line: ByteString, options: MapperOptions, engine: RegexEngine): void {
    if (!this.enabled || options.failure === "") return;
    let failed: boolean;
    if (options.regexp) {
      const regex = this.#pattern(options, engine);
      if (regex === null) failed = line === options.failure;
      else {
        const r = engine.exec(regex, toBytes(line), 0, 0);
        failed = r.kind === "match";
      }
    } else {
      failed = line === options.failure;
    }
    if (failed) this.removeLast();
  }

  #pattern(options: MapperOptions, engine: RegexEngine): Regex | null {
    const c = this.#compiled;
    if (
      c !== null &&
      c.pattern === options.failure &&
      c.utf8 === options.utf8 &&
      c.engine === engine
    ) {
      return c.regex;
    }
    // A pattern compiled by an engine since replaced died with it.
    if (c !== null && c.regex !== null && c.engine === engine) engine.free(c.regex);
    const r = engine.compile(toBytes(options.failure), options.utf8 ? REGEX_COMPILE.utf8 : 0);
    const regex = r.kind === "ok" ? r.regex : null;
    this.#compiled = { pattern: options.failure, utf8: options.utf8, engine, regex };
    return regex;
  }

  /**
   * `CalculateSpeedWalkString`: repeated directions counted (at most 99 in
   * one count), a direction longer than one character in parentheses, each
   * followed by a space; comments on lines of their own unless left out.
   */
  speedwalk(omitComments: boolean): ByteString {
    let lastDir = "";
    let forwards = "";
    let count = 0;
    let str = "";
    const outputPrevious = (): void => {
      if (lastDir.length > 1) lastDir = "(" + lastDir + ")";
      if (count === 1) forwards += lastDir + " ";
      else if (count > 1) forwards += `${count}${lastDir} `;
      lastDir = str;
      count = 1;
    };
    for (const item of this.#items) {
      str = item;
      if (str.length > 2 && str[0] === "{" && str[str.length - 1] === "}") {
        outputPrevious();
        if (!omitComments) {
          if (forwards !== "") forwards += ENDLINE;
          forwards += str + ENDLINE;
        }
        lastDir = "";
        count = 0;
      } else if (str === lastDir && count <= 98) {
        count++;
      } else {
        outputPrevious();
      }
    }
    outputPrevious();
    return forwards;
  }
}
