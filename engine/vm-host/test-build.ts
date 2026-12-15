// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The VM's test build, loaded with the Lua nesting limit raised as far as
// the module allows and the host's cap on nested re-entries lifted with it,
// so that a script can exhaust the browser's stack and kill the module on
// purpose, by nesting Lua calls or by re-entering Lua through world
// functions. With the production module's limits nothing a
// script does can kill it, so this is how the self-running test page (and
// the engine's own tests) prove that the engine recovers from a dead
// module. The production engine never calls this: the page's worker loads
// it only when the test page asks for it by name (engine/worker.ts).
//
// `loadTestBuildVmHost` loads the same test build with the table's limits
// unchanged: scripts then run as on the module, except that the test
// build's `_webmush` helpers are there, among them `_webmush.lpeg_limit(n)`,
// `_webmush.parse_limit(n)`, `_webmush.sqlite_exprdepth(n)` and
// `_webmush.sqlite_limit(db, which, n)`, which raise one limit while scripts
// run. The test page uses them to measure how deep this browser's stack lets
// each kind of nesting go with every other limit as the table sets it, and
// to show that the page carries on after a death in its limits step.
//
// The test build is vm/build/probe (the same sources as the module, plus
// test hooks); `make build` copies it to dist/web/vm/build/probe/, beside
// the module. It is imported only when one of these functions runs, so a page
// that never asks for it never fetches it.

import type { VmHostOptions } from "../api/vm.ts";
import { type HostImpl, loadVmHostWith } from "./host.ts";
import type { WebmushVmFactory } from "./module.ts";

/** The highest nesting limit the module accepts. */
const NO_NESTING_LIMIT = 50000;
/** Nested re-entries: far more than any stack holds. */
const NO_REENTRY_CAP = 100000;

async function testBuild(): Promise<WebmushVmFactory> {
  const build = await import("../../vm/build/probe/webmush-vm.js");
  return build.default as WebmushVmFactory;
}

/** A host on the test build, whose Lua nesting limit and re-entry cap are
 * effectively gone: a script that nests or re-enters deep enough kills it.
 * The re-entry weight and every other limit are the table's. */
export async function loadKillableVmHost(options: VmHostOptions = {}): Promise<HostImpl> {
  return loadVmHostWith(await testBuild(), options, {
    limitsOverride: { luaNesting: NO_NESTING_LIMIT, reentryCap: NO_REENTRY_CAP },
  });
}

/** A host on the test build with the table's limits for this browser
 * engine; its scripts can raise the lpeg limit with `_webmush.lpeg_limit`. */
export async function loadTestBuildVmHost(options: VmHostOptions = {}): Promise<HostImpl> {
  return loadVmHostWith(await testBuild(), options);
}
