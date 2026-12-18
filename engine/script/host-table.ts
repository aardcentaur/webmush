// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The signatures of the private host functions (table "host"): functions that
// WebMUSH's replacement modules call to reach the engine and that MUSHclient
// does not have. They are bound with the world and utils functions
// (binding.ts), checked, passed and answered the same way, but they are in no
// global and in no table a script can reach: the VM hands them only to the
// set-up chunks that `VmHost.runSetup` runs (preload.ts), so a script sees
// exactly the names MUSHclient has.
//
// They are not part of WORLD_SIGNATURES, which is what MUSHclient 5.07 has
// and what `utils.functionlist` describes.

import type { WorldArgSpec, WorldSignature } from "../api/world.ts";

const NUMBER: WorldArgSpec = { kind: "number" };
const BOOLEAN: WorldArgSpec = { kind: "boolean" };

const host = (
  name: string,
  args: readonly WorldArgSpec[],
  variadic: WorldSignature["variadic"] = null,
): WorldSignature => ({
  table: "host",
  name,
  args,
  order: args.map((_, i) => i + 1),
  variadic,
});

export const HOST_SIGNATURES: readonly WorldSignature[] = [
  // `llthreads2` (functions/threads.ts)
  host("thread_supported", []),
  // the code may hold zero bytes (bytecode), so the whole string is read
  host("thread_new", [{ kind: "string", whole: true }], { kind: "pass-through", from: 2 }),
  host("thread_start", [NUMBER, BOOLEAN, BOOLEAN]),
  host("thread_alive", [NUMBER]),
  host("thread_join", [NUMBER, NUMBER]),
  host("thread_flags", [NUMBER]),
  host("thread_interrupt", [NUMBER, BOOLEAN]),
  host("thread_release", [NUMBER]),
  // web requests
  host("web_request", [{ kind: "any" }]),
];
