// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Reads a function's signature from one line of text, the form the signature
// table is written in (world-table.ts).
//
//   utils.appendtonotepad(s!, s!, b?=false)
//   world.GetPluginVariable(sN, s) <
//   world.AppendToNotepad(s, concat) <
//
// An argument is one letter, then its flags, then `?` if it is optional.
//
//   s  a string          N  a name, converted once per state and remembered
//   n  a number          W  the whole string, zero bytes included
//   b  a boolean         !  checked by a stock `luaL_` helper
//   a  any value         i  read as an integer
//   _  any value that no check reads
//
// An optional argument's default follows as `=` and a JSON value. The last
// item may say what happens to further arguments.
//
//   concat      they are joined into one string
//   each n      each is checked as the argument given
//   groups(..)  they come in groups of the arguments given
//   rest        they are passed through unchecked
//
// That part starts after the declared arguments unless `@` and a number give
// its first argument.
//
// The mark after the closing parenthesis is the order the checks run in. No
// mark is left to right. `<` is right to left, which is the order MUSHclient's
// compiler evaluates the arguments of a call in. `@` and a list gives any
// other order, with `v` for the further arguments. A group takes `<` the same
// way.

import type { WorldArgSpec, WorldSignature, WorldTable, WorldVariadic } from "../api/world.ts";

const KINDS = { s: "string", n: "number", b: "boolean", a: "any", _: "any" } as const;
const TABLES: readonly string[] = ["world", "utils", "host"];

const ARGUMENT = /([snba_])(N?)(W?)(!?)(i?)(\?(?:=("(?:[^"\\]|\\.)*"|[^,)]+))?)?/y;
const FURTHER = /(concat|each |groups\(|rest)/y;
const FROM = /@(\d+)/y;

type Step = number | "variadic";

/** What one parenthesised list holds. */
interface List {
  readonly args: WorldArgSpec[];
  /** The arguments a check reads, by number. */
  readonly checked: number[];
  readonly variadic: WorldVariadic;
  /** Where the text after the closing parenthesis starts. */
  readonly end: number;
}

/** The order of the checks for a mark, over the steps in argument order. */
function orderOf(mark: string, steps: readonly Step[]): Step[] {
  if (mark === "") return [...steps];
  if (mark === "<") return [...steps].reverse();
  return mark
    .slice(1)
    .split(",")
    .map((x) => (x === "v" ? "variadic" : Number(x)));
}

export function parseSignature(line: string): WorldSignature {
  const fail = (why: string): never => {
    throw new Error(`signature "${line}": ${why}`);
  };
  const take = (pattern: RegExp, at: number): RegExpExecArray | null => {
    pattern.lastIndex = at;
    return pattern.exec(line);
  };

  const argument = (at: number): { spec: WorldArgSpec; unread: boolean; end: number } => {
    const m = take(ARGUMENT, at) ?? fail(`no argument at column ${at + 1}`);
    const [text, letter, name, whole, stock, integer, optional, value] = m;
    const plain = KINDS[letter as keyof typeof KINDS];
    if (optional !== undefined && plain === "any") fail("an any argument cannot be optional");
    const spec: {
      -readonly [K in keyof WorldArgSpec]: WorldArgSpec[K];
    } = { kind: optional === undefined || plain === "any" ? plain : `optional ${plain}` };
    if (name) spec.name = true;
    if (whole) spec.whole = true;
    if (stock) spec.stock = true;
    if (integer) spec.integer = true;
    if (value !== undefined) spec.default = JSON.parse(value);
    return { spec, unread: letter === "_", end: at + text.length };
  };

  const list = (start: number): List => {
    const args: WorldArgSpec[] = [];
    const checked: number[] = [];
    let variadic: WorldVariadic = null;
    let at = start;
    while (line[at] !== ")") {
      if (variadic !== null) fail("the further arguments must come last");
      const further = take(FURTHER, at);
      if (further === null) {
        const one = argument(at);
        args.push(one.spec);
        if (!one.unread) checked.push(args.length);
        at = one.end;
      } else {
        at += further[0].length;
        const word = further[1];
        if (word === "concat") {
          variadic = { kind: "concat", from: 0, separator: "" };
        } else if (word === "rest") {
          variadic = { kind: "pass-through", from: 0 };
        } else if (word === "each ") {
          const one = argument(at);
          variadic = { kind: "repeat", from: 0, each: one.spec };
          at = one.end;
        } else {
          const group = list(at);
          at = group.end;
          const mark = line[at] === "<" ? "<" : "";
          at += mark.length;
          const order = orderOf(mark, group.checked) as number[];
          variadic = { kind: "groups", from: 0, group: group.args, order };
        }
        const from = take(FROM, at);
        at += from?.[0].length ?? 0;
        variadic = { ...variadic, from: from === null ? args.length + 1 : Number(from[1]) };
      }
      if (line.startsWith(", ", at)) at += 2;
      else if (line[at] !== ")") fail(`", " or ")" expected at column ${at + 1}`);
    }
    return { args, checked, variadic, end: at + 1 };
  };

  const head = /^(\w+)\.(\w+)\(/.exec(line) ?? fail("no table.name(");
  const [, table, name] = head;
  if (!TABLES.includes(table!)) fail(`no table "${table}"`);
  const { args, checked, variadic, end } = list(head[0].length);
  const mark =
    /^(?:| <| @(?:\d+|v)(?:,(?:\d+|v))*)$/.exec(line.slice(end)) ?? fail("bad order mark");

  // The further arguments are checked where they start. Those passed through
  // are not checked at all.
  const steps: Step[] = [...checked];
  if (variadic !== null && variadic.kind !== "pass-through") {
    const before = checked.filter((n) => n < variadic.from).length;
    steps.splice(before, 0, "variadic");
  }
  return {
    table: table as WorldTable,
    name: name!,
    args,
    order: orderOf(mark[0].trim(), steps),
    variadic,
  };
}
