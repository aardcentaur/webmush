// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The run-time schemas: what `check` reports, and that `Equal` (which keeps
// every schema identical to its type) notices the differences that matter.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as s from "./schema.ts";

const point = s.object({ x: s.integer, y: s.integer, label: s.optional(s.string) });

interface Point {
  readonly x: number;
  readonly y: number;
  readonly label?: string;
}
interface PointRequiredLabel {
  readonly x: number;
  readonly y: number;
  readonly label: string;
}
interface PointWithoutLabel {
  readonly x: number;
  readonly y: number;
}

export const same: s.Equal<s.Infer<typeof point>, Point> = true;
// @ts-expect-error -- an optional field is not a required one.
export const required: s.Equal<s.Infer<typeof point>, PointRequiredLabel> = true;
// @ts-expect-error -- a schema with a field the type lacks is not the type.
export const fewer: s.Equal<s.Infer<typeof point>, PointWithoutLabel> = true;

test("check accepts a fitting value and names each problem's path", () => {
  assert.deepEqual(s.check(point, { x: 1, y: 2 }), []);
  assert.deepEqual(s.check(point, { x: 1, y: 2, label: "a" }), []);
  assert.deepEqual(s.check(point, { x: 1.5, y: 2 }), ["$.x: expected a whole number"]);
  assert.deepEqual(s.check(point, { x: 1 }), ["$.y: missing"]);
  assert.deepEqual(s.check(point, { x: 1, y: 2, z: 3 }), ["$.z: not a field of this type"]);
  assert.deepEqual(s.check(point, { x: 1, y: 2, label: undefined }), [
    "$.label: expected a string",
  ]);
});

test("a union reports the problems of the member its discriminant names", () => {
  const shape = s.union(
    s.object({ op: s.literal("dot"), at: point }),
    s.object({ op: s.literal("line"), from: point, to: point }),
  );
  assert.deepEqual(s.check(shape, { op: "line", from: { x: 0, y: 0 }, to: { x: 1 } }), [
    "$.to.y: missing",
  ]);
  assert.match(s.check(shape, { op: "circle" })[0] ?? "", /matches none of the 2 forms/);
});

test("bytes, shared memory and records", () => {
  assert.deepEqual(s.check(s.bytes, new Uint8Array(1)), []);
  assert.deepEqual(s.check(s.bytes, [1]), ["$: expected a Uint8Array"]);
  assert.deepEqual(s.check(s.shared, new SharedArrayBuffer(8)), []);
  assert.deepEqual(s.check(s.shared, new ArrayBuffer(8)), ["$: expected a SharedArrayBuffer"]);
  const fields = s.record(s.union(s.bytes, s.number));
  assert.deepEqual(s.check(fields, { a: 1, b: new Uint8Array(0) }), []);
  assert.notDeepEqual(s.check(fields, { a: "text" }), []);
});

const span = s.refined(s.object({ from: s.integer, to: s.integer }), (v, path) =>
  (v["from"] as number) <= (v["to"] as number) ? [] : [`${path}: from after to`],
);
export const refinedSame: s.Equal<
  s.Infer<typeof span>,
  { readonly from: number; readonly to: number }
> = true;

test("a refined object checks across its fields once they fit, and stays an object", () => {
  assert.equal(span.t, "object");
  assert.deepEqual(s.check(span, { from: 1, to: 2 }), []);
  assert.deepEqual(s.check(span, { from: 3, to: 2 }), ["$: from after to"]);
  assert.deepEqual(s.check(span, { from: 3 }), ["$.to: missing"], "not run on a bad object");
  assert.deepEqual(
    s.check(s.array(span), [
      { from: 0, to: 0 },
      { from: 2, to: 1 },
    ]),
    ["$[1]: from after to"],
  );
});
