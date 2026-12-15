// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Receiving a message from the worker: check its envelope, then call the one
// handler for its kind. The handler table is declared with
// `satisfies PageHandlers<...>` (core.ts), so a kind without a handler, or a
// handler without a kind, is a type error.

import { isEnvelope, PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { Handlers } from "../protocol/handlers.ts";

/** What the receiver does with a value it cannot dispatch. */
export interface ReceiveReport {
  /** The value says it was written for another protocol version: a stale file. */
  mismatch(value: unknown, version: unknown): void;
  /** A kind this page does not know, or something that is not a message at all. */
  unknown(value: unknown): void;
  /** A handler threw: the message was malformed, or the page has a bug. */
  failed(kind: string, error: unknown): void;
}

/**
 * Calls the handler for a message's kind. The cast is the one place the
 * compiler cannot follow (it does not relate `handlers[kind]` to `message`);
 * `Handlers` has already checked that each handler takes its own kind.
 */
export function dispatch<M extends { readonly kind: string }, C>(
  handlers: Handlers<M, C>,
  message: M,
  context: C,
): void {
  const handler = handlers[message.kind as M["kind"]] as (message: M, context: C) => void;
  handler(message, context);
}

/**
 * Dispatches anything received from the other side. A value with another
 * version is reported as a mismatch (never trusted); an unknown kind is
 * ignored and reported, never fatal; a handler that throws is reported and
 * the page carries on.
 */
export function receive<M extends { readonly kind: string }, C>(
  handlers: Handlers<M, C>,
  value: unknown,
  context: C,
  report: ReceiveReport,
): void {
  if (!isEnvelope(value)) {
    const version =
      typeof value === "object" && value !== null
        ? (value as Record<string, unknown>)["version"]
        : undefined;
    if (version !== undefined && version !== PROTOCOL_VERSION) report.mismatch(value, version);
    else report.unknown(value);
    return;
  }
  if (!Object.hasOwn(handlers, value.kind)) {
    report.unknown(value);
    return;
  }
  try {
    dispatch(handlers, value as unknown as M, context);
  } catch (error) {
    report.failed(value.kind, error);
  }
}
