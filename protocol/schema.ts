// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Run-time descriptions of the message types, for the conversation validator
// and for anything that must check a message it did not
// build itself.
//
// The TypeScript types in this folder are the authority. Each
// one has a schema written beside it, and a compile-time check
// (`Equal<Infer<typeof schema>, Type>`) fails the type check if the two ever
// differ, field by field, including which fields are optional and readonly.
// So the run-time check accepts exactly the values the types accept, apart
// from what a schema cannot see (an integer is checked as an integer here;
// TypeScript only knows `number`).

/** A run-time description of a value. Build them with the functions below. */
export type Schema =
  | { readonly t: "string" }
  | { readonly t: "number" }
  | { readonly t: "integer" }
  | { readonly t: "boolean" }
  | { readonly t: "null" }
  | { readonly t: "bytes" }
  | { readonly t: "shared" }
  | { readonly t: "literal"; readonly value: string | number | boolean }
  | { readonly t: "array"; readonly of: Schema }
  | {
      readonly t: "object";
      readonly fields: { readonly [name: string]: Field };
      /** A further check across the fields, run once they fit (see `refined`). */
      readonly also?: (value: Record<string, unknown>, path: string) => string[];
    }
  | { readonly t: "record"; readonly of: Schema }
  | { readonly t: "union"; readonly of: readonly Schema[] }
  | {
      readonly t: "custom";
      readonly name: string;
      readonly check: (value: unknown) => boolean;
      readonly explain: ((value: unknown, path: string) => string[]) | null;
    };

/** A field of an object: a schema, or an optional one. */
export type Field = Schema | { readonly t: "optional"; readonly of: Schema };

// biome-ignore lint/suspicious/noExplicitAny: any function, whatever it takes and returns
type AnyFn = (...args: any[]) => any;

/** The TypeScript type a schema describes. */
export type Infer<S> = S extends { t: "string" }
  ? string
  : S extends { t: "number" | "integer" }
    ? number
    : S extends { t: "boolean" }
      ? boolean
      : S extends { t: "null" }
        ? null
        : S extends { t: "bytes" }
          ? Uint8Array
          : S extends { t: "shared" }
            ? SharedArrayBuffer
            : S extends { t: "literal"; value: infer V }
              ? V
              : S extends { t: "array"; of: infer E }
                ? readonly Infer<E>[]
                : S extends { t: "object"; fields: infer F }
                  ? InferObject<F>
                  : S extends { t: "record"; of: infer E }
                    ? { readonly [key: string]: Infer<E> }
                    : S extends { t: "union"; of: infer U extends readonly unknown[] }
                      ? Infer<U[number]>
                      : S extends { t: "custom"; check: (value: unknown) => value is infer T }
                        ? T
                        : S extends { t: "custom"; check: AnyFn }
                          ? unknown
                          : never;

type OptionalKeys<F> = { [K in keyof F]: F[K] extends { t: "optional" } ? K : never }[keyof F];
type InferObject<F> = Flatten<
  { readonly [K in Exclude<keyof F, OptionalKeys<F>>]: Infer<F[K]> } & {
    readonly [K in OptionalKeys<F>]?: F[K] extends { of: infer E } ? Infer<E> : never;
  }
>;
export type Flatten<T> = { [K in keyof T]: T[K] };

/** True when two types are identical (not merely assignable). */
export type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;

// The builders. Each returns its schema with its exact type, so `Infer` can
// read it back.

export const string = { t: "string" } as const;
export const number = { t: "number" } as const;
/** A number that must be a whole number (TypeScript sees `number`). */
export const integer = { t: "integer" } as const;
export const boolean = { t: "boolean" } as const;
export const nil = { t: "null" } as const;
/** A `Uint8Array`. */
export const bytes = { t: "bytes" } as const;
/** A `SharedArrayBuffer`. */
export const shared = { t: "shared" } as const;

export const literal = <const V extends string | number | boolean>(value: V) =>
  ({ t: "literal", value }) as const;

/** One of several literals. */
export const oneOf = <const V extends readonly (string | number | boolean)[]>(...values: V) =>
  ({
    t: "union",
    of: values.map((value) => ({ t: "literal", value })) as unknown as {
      readonly [I in keyof V]: { readonly t: "literal"; readonly value: V[I] };
    },
  }) as const;

export const array = <const E extends Schema>(of: E) => ({ t: "array", of }) as const;
export const object = <const F extends { readonly [name: string]: Field }>(fields: F) =>
  ({ t: "object", fields }) as const;
/**
 * An object schema with a check across its fields that the fields' own
 * schemas cannot express (one field against another's length, say). `also`
 * runs only once every field fits, and returns the problems it finds, each
 * starting with its path. The object stays an object to anything that walks
 * the schema, and its type is its fields' type.
 */
export const refined = <
  const O extends { readonly t: "object"; readonly fields: { readonly [name: string]: Field } },
>(
  of: O,
  also: (value: Record<string, unknown>, path: string) => string[],
) => ({ ...of, also }) as const;
export const optional = <const E extends Schema>(of: E) => ({ t: "optional", of }) as const;
/** An object with any string keys, every value of one schema. */
export const record = <const E extends Schema>(of: E) => ({ t: "record", of }) as const;
export const union = <const U extends readonly Schema[]>(...of: U) => ({ t: "union", of }) as const;
export const nullable = <const E extends Schema>(of: E) => union(of, nil);
/**
 * A check written by hand (for a recursive type, or one built from a table).
 * `explain`, if given, says what is wrong when `check` fails.
 */
export const custom = <T>(
  name: string,
  check: (value: unknown) => value is T,
  explain: ((value: unknown, path: string) => string[]) | null = null,
) => ({ t: "custom", name, check, explain }) as const;

/**
 * Checks a value against a schema. Returns the problems found, each starting
 * with the path to the bad part (`$` is the value itself); an empty list
 * means the value fits. Objects may not carry fields their schema does not
 * name.
 */
export function check(schema: Schema, value: unknown, path = "$"): string[] {
  switch (schema.t) {
    case "string":
      return typeof value === "string" ? [] : [`${path}: expected a string`];
    case "number":
      return typeof value === "number" ? [] : [`${path}: expected a number`];
    case "integer":
      return Number.isInteger(value) ? [] : [`${path}: expected a whole number`];
    case "boolean":
      return typeof value === "boolean" ? [] : [`${path}: expected a boolean`];
    case "null":
      return value === null ? [] : [`${path}: expected null`];
    case "bytes":
      return value instanceof Uint8Array ? [] : [`${path}: expected a Uint8Array`];
    case "shared":
      return value instanceof SharedArrayBuffer ? [] : [`${path}: expected a SharedArrayBuffer`];
    case "literal":
      return value === schema.value
        ? []
        : [`${path}: expected ${JSON.stringify(schema.value)}, found ${describe(value)}`];
    case "custom": {
      if (schema.check(value)) return [];
      const why = schema.explain?.(value, path) ?? [];
      return why.length > 0 ? why : [`${path}: expected ${schema.name}`];
    }
    case "array":
      if (!Array.isArray(value)) return [`${path}: expected an array`];
      return value.flatMap((item, i) => check(schema.of, item, `${path}[${i}]`));
    case "record": {
      if (!isPlainObject(value)) return [`${path}: expected an object`];
      return Object.entries(value).flatMap(([k, v]) => check(schema.of, v, `${path}.${k}`));
    }
    case "object": {
      if (!isPlainObject(value)) return [`${path}: expected an object`];
      const out: string[] = [];
      for (const [name, field] of Object.entries(schema.fields)) {
        const present = Object.hasOwn(value, name);
        if (field.t === "optional") {
          if (present) out.push(...check(field.of, value[name], `${path}.${name}`));
        } else if (!present) {
          out.push(`${path}.${name}: missing`);
        } else {
          out.push(...check(field, value[name], `${path}.${name}`));
        }
      }
      for (const name of Object.keys(value)) {
        if (!Object.hasOwn(schema.fields, name)) {
          out.push(`${path}.${name}: not a field of this type`);
        }
      }
      if (out.length === 0 && schema.also !== undefined) out.push(...schema.also(value, path));
      return out;
    }
    case "union": {
      const results = schema.of.map((member) => check(member, value, path));
      if (results.some((problems) => problems.length === 0)) return [];
      // Report the problems of the member that was meant: the one whose
      // literal fields (the discriminants) match, else the closest.
      const meant = schema.of.flatMap((m, i) => (literalsMatch(m, value) ? [i] : []));
      if (meant.length === 0 && schema.of.some((m) => m.t === "object")) {
        return [`${path}: matches none of the ${schema.of.length} forms (${describe(value)})`];
      }
      const pool = meant.length > 0 ? meant : schema.of.map((_m, i) => i);
      let best: string[] = [];
      for (const i of pool) {
        const problems = results[i] ?? [];
        if (best.length === 0 || problems.length < best.length) best = problems;
      }
      return best;
    }
  }
}

function literalsMatch(member: Schema, value: unknown): boolean {
  if (member.t !== "object" || !isPlainObject(value)) return false;
  let any = false;
  for (const [name, field] of Object.entries(member.fields)) {
    if (field.t !== "literal") continue;
    any = true;
    if (value[name] !== field.value) return false;
  }
  return any;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function describe(value: unknown): string {
  if (value instanceof Uint8Array) return "a Uint8Array";
  if (Array.isArray(value)) return "an array";
  if (isPlainObject(value)) {
    const tag = value["kind"] ?? value["op"] ?? value["type"];
    return typeof tag === "string" ? `an object of kind ${JSON.stringify(tag)}` : "an object";
  }
  return JSON.stringify(value) ?? String(value);
}
