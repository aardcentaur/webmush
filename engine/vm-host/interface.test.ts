// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The host as code outside this folder sees it: through the shared types
// only (`LoadVmHost`, `VmHost`, `VmHostOptions`), the store option, the
// regular-expression service and the count of open files are all there.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "../api/storage.ts";
import type { LoadVmHost, VmHost, VmHostOptions } from "../api/vm.ts";
import { loadVmHost } from "./host.ts";
import { b } from "./testing.test.ts";

const load: LoadVmHost = loadVmHost;

test("the store is a load option of the shared type", () => {
  // Compile-time: `storage` is a member of the shared options.
  const withStore = (storage: Storage): VmHostOptions => ({ storage, userAgent: "node" });
  assert.equal(typeof withStore, "function");
  const none: VmHostOptions = {};
  assert.equal(none.storage, undefined);
});

test("the regular-expression service and open files through the shared interface", async () => {
  const host: VmHost = await load({ userAgent: "node" });
  const compiled = host.regex.compile(b("^a(b)c$"), 0);
  assert.equal(compiled.kind, "ok");
  if (compiled.kind !== "ok") return;
  const m = host.regex.exec(compiled.regex, b("abc"), 0, 0);
  assert.equal(m.kind, "match");
  host.regex.free(compiled.regex);
  assert.equal(host.openFiles, 0, "no store: nothing is held open on one");
});
