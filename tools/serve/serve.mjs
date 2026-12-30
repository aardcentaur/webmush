#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `make serve`: the client on this machine, for development and for the
// self-running test page. Starts the skeleton's fake MUD (skeleton-mud.mjs)
// and the real proxy binary, which serves the built client from dist/dev on
// every request (`--static`, so a rebuild needs no new binary) with the
// cross-origin isolation headers, and relays the WebSocket to the MUD under
// the target name `skeleton`. Both listen on 127.0.0.1 only, on ports from
// 8500 to 8599 that are checked free first.
//
//   node tools/serve/serve.mjs [--seconds N] [--bin PATH] [--storage] [--web-access URLS]
//                              [--fast-storage]
//
// With `--fast-storage` the test page's addresses ask for the engine's worker
// to open its files itself, with no file worker (`make serve STORAGE=fast`).
//
// `--web-access` lists the sites scripts may request, as the proxy's
// `web_access` (URLs separated by spaces or commas; none by default).
//
// With `--storage` the page is served on the storage measurement's own port
// (`STORAGE_PORT`), as `make skeleton-storage` serves it.
//
// Prints the addresses and runs until Ctrl-C, or for N seconds and then
// stops everything itself. The test page's printed addresses carry the port
// of a third server, the results receiver (results.mjs): a finished run posts
// its results there, and they are written to skeleton-results/ at the
// repository root and summarised here. The proxy pings every 5 s and closes a
// connection whose browser has not answered for 20 s, so a page asleep in a
// long dialog shows at once whether the browser keeps answering the pings.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startResultsReceiver, summarise } from "./results.mjs";
import { startSkeletonMud } from "./skeleton-mud.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEB = path.join(ROOT, "dist", "dev");
const FIRST_PORT = 8500;
const LAST_PORT = 8599;

/** Whether `port` can be bound on 127.0.0.1 now. */
export function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

/**
 * The storage measurement's own port: the page's origin, and so the browser
 * data its scratch folders live in, is the same at every run, and each run
 * can remove what another left. Never handed out to anything else.
 */
export const STORAGE_PORT = 8599;

/** `count` free ports from the range, lowest first, never the storage measurement's. */
export async function freePorts(count, first = FIRST_PORT, last = LAST_PORT) {
  const out = [];
  for (let p = first; p <= last && out.length < count; p++) {
    if (p !== STORAGE_PORT && (await portFree(p))) out.push(p);
  }
  if (out.length < count) throw new Error(`fewer than ${count} free ports in ${first}-${last}`);
  return out;
}

/** The URLs of a `--web-access` value: separated by spaces or commas. */
export function parseWebAccess(text) {
  return String(text ?? "")
    .split(/[\s,]+/)
    .filter((u) => u !== "");
}

/** The proxy's configuration for one MUD target and the results receiver's origin. */
export function proxyConfig(proxyPort, mudPort, reportPort, webAccess = []) {
  return [
    `listen = "127.0.0.1:${proxyPort}"`,
    "ping_interval = 5",
    "ping_timeout = 20",
    `web_access = [${webAccess.map((u) => JSON.stringify(u)).join(", ")}]`,
    `dev_connect_src = ["http://127.0.0.1:${reportPort}"]`,
    "",
    "[targets.skeleton]",
    `address = "127.0.0.1:${mudPort}"`,
    'title = "Skeleton MUD"',
    "",
  ].join("\n");
}

/** The plain refusal when the page's own fixed port is taken. */
export function portBusy(port) {
  return (
    `port ${port} is in use. The storage measurement always serves its page on ` +
    `127.0.0.1:${port}, so that its scratch data stays at one site address and each run can ` +
    `remove what an earlier one left. Stop whatever uses it (lsof -nP -iTCP:${port}) and run ` +
    "again."
  );
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** The results folder, at the repository root. */
export const RESULTS_DIR = path.join(ROOT, "skeleton-results");

/** The ready-made addresses of the test page, with every parameter in them. */
export function skeletonAddresses(base, reportPort, fastStorage = false) {
  const page = `${base}/ui/dev/skeleton/index.html`;
  // the engine's worker opens its files itself, with no file worker
  const fast = fastStorage ? "&faststorage" : "";
  return {
    auto: `${page}?restart&wait60&secondtab&attacks&kill&measure${fast}&report=${reportPort}`,
    hand: `${page}?restart&mode=hand${fast}&report=${reportPort}`,
    measure: `${page}?restart&measurerun${fast}&report=${reportPort}`,
    storage: `${base}/bench/handles/index.html?report=${reportPort}`,
  };
}

/**
 * Starts the fake MUD, the proxy and the results receiver. `onResults` is
 * called for each run the page reports. Resolves once all three listen; the
 * result's `stopped` settles when everything has stopped.
 * @param {{
 *   seconds?: number,
 *   bin: string,
 *   onResults?: (saved: { name: string, file: string, results: any }) => void,
 *   log?: (line: string) => void,
 *   pagePort?: number | null,
 *   webAccess?: string[],
 *   fastStorage?: boolean,
 * }} options
 */
export async function startServe({
  seconds = 0,
  bin,
  onResults,
  log = console.log,
  pagePort = null,
  webAccess = [],
  fastStorage = false,
}) {
  if (!existsSync(bin)) throw new Error(`no proxy binary at ${bin}: run make build`);
  if (!existsSync(path.join(WEB, "ui", "index.html"))) {
    throw new Error(`no client in ${WEB}: run make build-dev`);
  }
  if (pagePort !== null && !(await portFree(pagePort))) throw new Error(portBusy(pagePort));
  const [mudPort, freeProxyPort, reportPort] = await freePorts(3);
  const proxyPort = pagePort ?? freeProxyPort;
  const base = `http://127.0.0.1:${proxyPort}`;
  const mud = await startSkeletonMud(mudPort, (t) => log(`mud: ${t}`));
  const receiver = await startResultsReceiver({
    port: reportPort,
    origin: base,
    dir: RESULTS_DIR,
    onSaved: (saved) => {
      for (const line of summarise(saved.results)) log(line);
      log(`results saved: ${path.relative(ROOT, saved.file)}`);
      onResults?.(saved);
    },
  });
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-serve-"));
  const config = path.join(dir, "proxy.toml");
  writeFileSync(config, proxyConfig(proxyPort, mudPort, reportPort, webAccess));
  const proxy = spawn(bin, ["--config", config, "--static", WEB], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  let ending = false;
  /** @type {(why: string) => void} */
  let markStopped = () => {};
  const stopped = new Promise((resolve) => (markStopped = resolve));
  let timer = null;
  const stop = async (why) => {
    if (ending) return stopped;
    ending = true;
    if (timer !== null) clearTimeout(timer);
    log(`serve: stopping (${why})`);
    proxy.kill("SIGTERM");
    receiver.server.closeAllConnections?.();
    await Promise.all([
      mud.close(),
      /** @type {Promise<void>} */ (new Promise((r) => receiver.server.close(() => r()))),
    ]);
    rmSync(dir, { recursive: true, force: true });
    markStopped(why);
    return stopped;
  };
  proxy.on("exit", (code) => void stop(`the proxy ended with ${code}`));
  if (seconds > 0) timer = setTimeout(() => void stop(`${seconds} s are up`), seconds * 1000);
  const addresses = skeletonAddresses(base, reportPort, fastStorage);
  log(`serve: fake MUD on 127.0.0.1:${mudPort} (proxy target "skeleton")`);
  log(
    `serve: results receiver on 127.0.0.1:${reportPort}, writing to ${path.relative(
      ROOT,
      RESULTS_DIR,
    )}/`,
  );
  log(`serve: client      ${base}/ui/`);
  log("");
  log("Automatic run: open this and do not touch the page; about two minutes:");
  log(`  ${addresses.auto}`);
  log("By-hand run: the page asks for two actions, an answer and a click:");
  log(`  ${addresses.hand}`);
  log("Measurement run: open this and do not touch the page; it kills the VM's test build");
  log("many times on purpose and reloads itself between parts:");
  log(`  ${addresses.measure}`);
  log("Storage measurement: open this and do not touch the page; it measures the browser's");
  log("private file system in scratch folders it removes afterwards:");
  log(`  ${addresses.storage}`);
  log("");
  log(seconds > 0 ? `serve: ends by itself in ${seconds} s` : "serve: Ctrl-C to stop");
  return { base, addresses, reportPort, stop, stopped };
}

export const DEFAULT_BIN = path.join(ROOT, "proxy", "target", "release", "webmush-proxy");

async function main() {
  const seconds = Number(arg("seconds") ?? 0);
  // `--storage`: on the storage measurement's own port, as `make skeleton-storage` serves it
  const serve = await startServe({
    seconds,
    bin: arg("bin") ?? DEFAULT_BIN,
    pagePort: process.argv.includes("--storage") ? STORAGE_PORT : null,
    webAccess: parseWebAccess(arg("web-access")),
    fastStorage: process.argv.includes("--fast-storage"),
  });
  process.on("SIGINT", () => void serve.stop("Ctrl-C"));
  process.on("SIGTERM", () => void serve.stop("terminated"));
  await serve.stopped;
  setTimeout(() => process.exit(0), 300);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`serve: ${e.message}`);
    process.exit(1);
  });
}
