// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What every message between the engine (the worker) and the page carries,
// and the few plain types every other file here uses.

import * as s from "./schema.ts";

/**
 * The protocol's version. The page and the engine are
 * served together and must agree; a mismatch means a stale cached file and is
 * a start-up error shown to the player. Raise it whenever a message type in
 * this folder changes in a way the other side would notice.
 */
export const PROTOCOL_VERSION = 1;

export type ProtocolVersion = typeof PROTOCOL_VERSION;

/**
 * The fields every message has: the version it was written for, and its kind
 * (the field every message union here is discriminated on).
 *
 * Every message carries the version, not only `start` and `ready`, so that a
 * receiver checks each message the same way (`isEnvelope`) before dispatching
 * on its kind: a wrong version is reported, never ignored; an unknown kind is
 * ignored and logged, never fatal.
 */
export interface Envelope {
  readonly version: ProtocolVersion;
  readonly kind: string;
}

/** The envelope of one kind of message. */
export interface MessageBase<K extends string> extends Envelope {
  readonly kind: K;
}

/**
 * Whether a value received from the other side has the current envelope. A
 * receiver calls this first: `false` with a `version` field that differs is
 * a version mismatch (report it); `true` with a kind it does not know is an
 * unknown message (ignore it and log it).
 */
export function isEnvelope(value: unknown): value is Envelope {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return record["version"] === PROTOCOL_VERSION && typeof record["kind"] === "string";
}

/**
 * Bytes of text that belongs to the world: from the MUD, from scripts, from
 * world and plugin files, typed by the player, and names in the store.
 * Such text crosses as bytes, never decoded; the page
 * decodes for display with the world's encoding (`Encoding`) and encodes what
 * the player types with it. Text WebMUSH writes itself (reasons, diagnostics)
 * is a plain `string`.
 */
export type Bytes = Uint8Array;

/**
 * A colour as MUSHclient's scripts see it: red-green-blue in Windows'
 * `0x00BBGGRR` order. 0 to 0xFFFFFF.
 */
export type Rgb = number;

/**
 * How the page turns a world's bytes into characters: UTF-8
 * when the world says so, Windows-1252 otherwise. Named once per world, in
 * `status`, not on each line.
 */
export type Encoding = "utf-8" | "windows-1252";

export const ENCODINGS = ["utf-8", "windows-1252"] as const satisfies readonly Encoding[];

// Schemas (see schema.ts).

export const envelopeFields = <const K extends string>(kind: K) =>
  ({ version: s.literal(PROTOCOL_VERSION), kind: s.literal(kind) }) as const;
export const encodingSchema = s.oneOf(...ENCODINGS);
export const rgbSchema = s.integer;
