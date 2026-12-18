// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import type { AnswerTable, AnswerValue } from "./ask.ts";
import type { Bytes } from "./envelope.ts";

export const WEB_LIMITS = {
  RESPONSE_BYTES: 16 * 1024 * 1024,
  BODY_BYTES: 1024 * 1024,
  IN_FLIGHT: 4,
  TIMEOUT_MS: 120_000,
} as const;

export const WEB_METHODS: readonly string[] = ["GET", "HEAD", "POST"];

/** The allow-list entry that allows every HTTPS site. */
export const WEB_ANY_SITE = "https:";

export type WebResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly statusLine: Bytes;
      readonly headers: readonly (readonly [Bytes, Bytes])[];
      readonly body: Bytes;
    }
  | { readonly ok: false; readonly message: Bytes };

/** The answer value: `{ true, status, statusLine, { [name] = value }, body }` or `{ false, message }`. */
export function webAnswer(r: WebResult): AnswerTable {
  if (!r.ok) return { kind: "table", array: [false, r.message], keyed: [] };
  const headers: AnswerTable = { kind: "table", array: [], keyed: r.headers };
  return { kind: "table", array: [true, r.status, r.statusLine, headers, r.body], keyed: [] };
}

const isTable = (v: AnswerValue | undefined): v is AnswerTable =>
  typeof v === "object" && v !== null && !(v instanceof Uint8Array);

/** The result an answer value holds, or null when it is not one `webAnswer` makes. */
export function readWebAnswer(v: AnswerValue): WebResult | null {
  if (!isTable(v) || v.keyed.length !== 0) return null;
  const [ok, a, b, c, d] = v.array;
  if (ok === false && v.array.length === 2 && a instanceof Uint8Array) {
    return { ok: false, message: a };
  }
  if (
    ok !== true ||
    v.array.length !== 5 ||
    typeof a !== "number" ||
    !(b instanceof Uint8Array) ||
    !isTable(c) ||
    c.array.length !== 0 ||
    !(d instanceof Uint8Array)
  ) {
    return null;
  }
  const headers: (readonly [Bytes, Bytes])[] = [];
  for (const [k, x] of c.keyed) {
    if (!(k instanceof Uint8Array) || !(x instanceof Uint8Array)) return null;
    headers.push([k, x]);
  }
  return { ok: true, status: a, statusLine: b, headers, body: d };
}
