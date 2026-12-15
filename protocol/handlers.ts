// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The handler check: each side declares one handler
// per message it receives, in an object typed with `PageHandlers` (the page)
// or `EngineHandlers` (the engine). The compiler then fails if a handler is
// missing (a message type with no handler on the side that receives it) or if
// there is a handler for a kind that has no message type. No run-time scan.
//
// The pattern each side copies is in handlers.example.test.ts; the proof that
// a missing or extra handler fails to type-check is handlers.test.ts.

import type { EngineToPage, PageToEngine } from "./messages.ts";

/** One handler per kind of message `M`, each given that kind's exact type. */
export type Handlers<M extends { readonly kind: string }, Context = void> = {
  readonly [K in M["kind"]]: (message: Extract<M, { readonly kind: K }>, context: Context) => void;
};

/** What the page must handle: every message the engine sends. */
export type PageHandlers<Context = void> = Handlers<EngineToPage, Context>;

/** What the engine must handle: every message the page sends. */
export type EngineHandlers<Context = void> = Handlers<PageToEngine, Context>;
