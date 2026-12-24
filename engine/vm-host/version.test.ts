// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The host refuses a module whose interface version it does not know.

import assert from "node:assert/strict";
import { test } from "node:test";
import createWebmushVM from "../../vm/dist/webmush-vm.js";
import { loadVmHostWith } from "./host.ts";
import type { WebmushVmFactory, WebmushVmImports } from "./module.ts";

const real = createWebmushVM as WebmushVmFactory;

/** The real module with its version export replaced (or removed). */
function withVersion(version: (() => number) | undefined): WebmushVmFactory {
  return async (options: WebmushVmImports) => {
    const M = (await real(options)) as Record<string, unknown>;
    if (version) M["_vm_version"] = version;
    else delete M["_vm_version"];
    return M;
  };
}

test("the module as built reports interface version 14 (world functions, files on a store, regular expressions, the lpeg limit, SQLite's C interface, the identity of a file for write-ahead logging, a plain state, set-up chunks, the sleep import, scaled alpha blending, image decoding, a lookup that reports its error, the MIME library, Double Metaphone, the blend modes, AdjustColour) and loads", async () => {
  const M = (await real({})) as { _vm_version(): number };
  assert.equal(M._vm_version(), 14);
  const host = await loadVmHostWith(real);
  assert.equal(host.death, null);
});

test("a module reporting an unknown version is refused", async () => {
  await assert.rejects(
    loadVmHostWith(withVersion(() => 15)),
    /VM module implements interface version 15/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 13)),
    /VM module implements interface version 13/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 12)),
    /VM module implements interface version 12/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 11)),
    /VM module implements interface version 11/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 10)),
    /VM module implements interface version 10/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 9)),
    /VM module implements interface version 9/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 8)),
    /VM module implements interface version 8/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 7)),
    /VM module implements interface version 7/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 6)),
    /VM module implements interface version 6/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 5)),
    /VM module implements interface version 5/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 4)),
    /VM module implements interface version 4/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 3)),
    /VM module implements interface version 3/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 2)),
    /VM module implements interface version 2/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 1)),
    /VM module implements interface version 1/,
  );
  await assert.rejects(
    loadVmHostWith(withVersion(() => 0)),
    /VM module implements interface version 0/,
  );
});

test("a module without a version export is refused", async () => {
  await assert.rejects(loadVmHostWith(withVersion(undefined)), /version \(none\)/);
});
