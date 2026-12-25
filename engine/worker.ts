// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The engine's worker entry: the browser's side of the engine. The page
// starts this file as a module worker (`new Worker(url, { type: "module" })`)
// and talks to it only through the messages in protocol/. Everything here is
// a browser call; what the worker does with each message is
// worker-engine.ts, which Node's tests run without a browser.
//
// The bundle (the store's read-only layer) is fetched from
// `../bundle/webmush.bundle`, relative to this file, before the store starts.
// When this copy was built is read from the `build.json` the build writes
// in the client's root (`../build.json`), for `GetInfo (73)`.
//
// Test hooks, for the self-running test page only, chosen by query
// parameters on this file's own address (the page names the worker):
//   ?skeleton    registers one tiny replacement module, `webmush.selftest`,
//                which a production page never offers to scripts.
//   &killable    (with ?skeleton) loads the VM's test build with its Lua
//                nesting limit raised, in place of the module, so that a
//                script can kill it on purpose (vm-host/test-build.ts); the
//                test page's "kill" step and its nested-pcall measurement.
//   &testbuild   (with ?skeleton) loads the VM's test build with this
//                browser engine's limits unchanged; its scripts can raise
//                the lpeg capture nesting limit (`_webmush.lpeg_limit`). The
//                test page's nested-capture measurement, and its run that
//                kills the module inside the limits step on purpose.
//   &forceother  (with ?skeleton) takes the limits of the `other` column
//                (Safari's) whatever the browser, by describing the browser
//                to the VM host as an unrecognised one. For trying those
//                limits in another browser; the page reports it as forced.
//   &nostorage   (with ?skeleton) keeps the store in memory, as when the
//                browser refuses its private file system (a private
//                window); `ready` lists "no-storage" in `forced` as well as
//                in `degraded`.
//   &limithandles=N
//                (with ?skeleton) lets the store hold at most N files open
//                at once and refuses the next as Safari does, whatever the
//                browser. The store then keeps the player's small files
//                together in a pack, as it does where the browser has such
//                a limit. N is a whole number of at least 16. The store
//                remembers the limit it met for this browser, so later
//                loads without the hook go on keeping a pack.

import type { EngineToPage } from "../protocol/messages.ts";
import { transferables } from "../protocol/transfer.ts";
import { type GlyphScope, glyphSourceFor } from "./miniwin/fonts-runtime.ts";
import { SETTINGS_TIMEOUT_MS } from "../protocol/client-settings.ts";
import { createWireConnector } from "./net/wire.ts";
import { setBuildFacts } from "./script/functions/info-engine.ts";
import { limitHandles, MIN_LIMIT, SAFARI_MEASURED } from "./storage/handle-limit.ts";
import { browserEnvironment } from "./storage/opfs-backend.ts";
import { startStorage } from "./storage/start.ts";
import { loadVmHost } from "./vm-host/host.ts";
import { loadKillableVmHost, loadTestBuildVmHost } from "./vm-host/test-build.ts";
import { EngineWorker } from "./worker-engine.ts";
import { SELFTEST_MODULES } from "./worker-selftest.ts";
import type { CoreEventLoop } from "./api/core.ts";

interface WorkerScope {
  readonly location: { readonly href: string };
  postMessage(message: unknown, options?: { transfer?: Transferable[] }): void;
  addEventListener(type: "message", listener: (e: MessageEvent) => void): void;
  addEventListener(type: "messageerror", listener: (e: MessageEvent) => void): void;
}

/**
 * The core's event loop: `post` is a message to this worker itself (a
 * zero-delay timer would be clamped to several milliseconds once nested),
 * `after` a timer.
 */
function workerLoop(): CoreEventLoop {
  const channel = new MessageChannel();
  const queue: (() => void)[] = [];
  channel.port1.onmessage = () => queue.shift()?.();
  return {
    post(run) {
      queue.push(run);
      channel.port2.postMessage(0);
    },
    after(ms, run) {
      const timer = setTimeout(run, ms);
      return { cancel: () => clearTimeout(timer) };
    },
  };
}

const scope = globalThis as unknown as WorkerScope;
const here = new URL(scope.location.href);
const testHooks = here.searchParams.has("skeleton");
const killable = testHooks && here.searchParams.has("killable");
const testBuild = testHooks && here.searchParams.has("testbuild");
// Not a real browser's description: the host's engine detection does not
// recognise it and takes the `other` column.
const forcedUserAgent =
  testHooks && here.searchParams.has("forceother")
    ? "WebMUSH test page: limits column forced to other"
    : null;
const noStorage = testHooks && here.searchParams.has("nostorage");
const askedLimit = testHooks ? Number(here.searchParams.get("limithandles") ?? "") : 0;
const imposedLimit = Number.isInteger(askedLimit) && askedLimit >= MIN_LIMIT ? askedLimit : null;

void fetch(new URL("../build.json", here), { cache: "no-cache" })
  .then((r) => (r.ok ? r.text() : null))
  .then(setBuildFacts, () => setBuildFacts(null));

const engine = new EngineWorker({
  post: (message: EngineToPage) => scope.postMessage(message, { transfer: transferables(message) }),
  fetchBundle: async () => {
    const url = new URL("../bundle/webmush.bundle", here);
    try {
      const r = await fetch(url, { cache: "no-cache" });
      if (!r.ok) return `${url.pathname} answered ${r.status}`;
      return new Uint8Array(await r.arrayBuffer());
    } catch (e) {
      return `${url.pathname} could not be fetched: ${String(e)}`;
    }
  },
  // The server's settings, beside the wire and relative to the same root:
  // the engine reads them itself rather than taking the page's word.
  fetchClient: async () => {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), SETTINGS_TIMEOUT_MS);
    try {
      const r = await fetch(new URL("../client", here), { cache: "no-store", signal: stop.signal });
      return { status: r.status, body: await r.text() };
    } catch (e) {
      return { error: stop.signal.aborted ? `no answer in ${SETTINGS_TIMEOUT_MS} ms` : String(e) };
    } finally {
      clearTimeout(timer);
    }
  },
  startStorage: (options) => {
    const env = imposedLimit === null ? null : browserEnvironment();
    if (imposedLimit === null || env === null) return startStorage(options);
    return startStorage(options, { opfs: limitHandles(env, imposedLimit, SAFARI_MEASURED) });
  },
  loadHost: (given) => {
    const options = forcedUserAgent === null ? given : { ...given, userAgent: forcedUserAgent };
    if (killable) return loadKillableVmHost(options);
    if (testBuild) return loadTestBuildVmHost(options);
    return loadVmHost(options);
  },
  // The wire is relative to the client's root, which holds this file's
  // folder (`engine/`): the page that started it may sit deeper (the test
  // pages do), so the page's own address is not the base.
  connector: () => createWireConnector({ base: new URL("../", here) }),
  clock: { now: () => Date.now() },
  loop: workerLoop(),
  wait: (i32, index, value, timeoutMs) => void Atomics.wait(i32, index, value, timeoutMs),
  glyphs: () => glyphSourceFor(globalThis as unknown as GlyphScope, []),
  ...(testHooks ? { modules: SELFTEST_MODULES } : {}),
  ...(noStorage ? { forced: ["no-storage"] as const } : {}),
});

scope.addEventListener("message", (e: MessageEvent) => engine.receive(e.data));
scope.addEventListener("messageerror", () => engine.log("error", "a message could not be read"));
