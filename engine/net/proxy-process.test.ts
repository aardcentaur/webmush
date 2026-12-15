// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Shared by this folder's real-proxy tests (it holds no tests itself): the
// proxy binary and the conformance suite's fake MUD started as separate
// processes (spawned, not imported: engine/ may not import from proxy/),
// each ending itself after a time limit.
//
// Several gate runs may go at once on one machine, so no port is chosen in
// advance and hoped free: the fake MUD listens on ports the system chooses
// and prints the ones it bound; a proxy is given a port the system has just
// chosen and counts as started only when its own log says it is listening on
// that port. If another process took the port first, the proxy exits saying
// it cannot listen, and it is started again on a new one. Nothing waits a
// fixed time for something to be ready.

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

/** A started process with its output piped. */
export type Child = ChildProcessByStdio<null, Readable, Readable>;

/** Node's functions, as the helpers below take them. */
export const node = {
  spawn,
  existsSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  tmpdir,
  createServer,
  fileURLToPath,
};
export type Modules = typeof node;

const ROOT = new URL("../../", import.meta.url);
const BINARIES = ["proxy/target/debug/webmush-proxy", "proxy/target/release/webmush-proxy"];

/** The proxy binary, if built. */
export const binary = BINARIES.map((b) => new URL(b, ROOT)).find((u) => existsSync(u));

/** Why the real-proxy tests cannot run here, or false when they can. */
export const proxySkip: string | false = !binary
  ? `the proxy is not built (looked for ${BINARIES.join(", ")}); \`make check\` builds it`
  : false;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: nothing in ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * A port the system has just chosen as free on 127.0.0.1 (bound to port 0,
 * read back, released). Another process may take it before it is used: a
 * proxy started on it notices (`startProxy`); a port meant to have nothing
 * listening accepts that very small chance.
 */
export function freePort(m: Modules): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = m.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** A started process, its output so far, and whether it has exited. */
interface Started {
  readonly child: Child;
  log(): string;
  exited(): boolean;
}

/**
 * Starts `args` under tools/lib/watchdog.mjs so that it ends after `seconds`
 * of running time, or as soon as this process dies. Stop it with SIGTERM,
 * which the watchdog passes on: SIGKILL would stop only the watchdog. Resolves
 * once `ready` matches its output, or once it exits (then `exited()` is true).
 */
function spawnUntil(
  m: Modules,
  seconds: number,
  args: string[],
  ready: (log: string) => boolean,
): Promise<Started> {
  const watchdog = m.fileURLToPath(new URL("tools/lib/watchdog.mjs", ROOT));
  const child = m.spawn(process.execPath, [watchdog, "--limit", String(seconds), ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  let exited = false;
  const started: Started = { child, log: () => log, exited: () => exited };
  const settled = new Promise<Started>((resolve) => {
    const seen = (d: { toString(): string }) => {
      log += d.toString();
      if (ready(log)) resolve(started);
    };
    child.stdout.on("data", seen);
    child.stderr.on("data", seen);
    child.on("exit", () => {
      exited = true;
      resolve(started);
    });
  });
  return within(settled, 30000, "start").catch((e: unknown) => {
    child.kill("SIGTERM");
    throw e;
  });
}

/**
 * The fake MUD with the named behaviours (`echo`, `greet`, ...) on ports
 * the system chooses; resolves with the process and the ports it bound.
 */
export async function startFakeMud(
  m: Modules,
  names: readonly string[],
  seconds: number,
): Promise<{ child: Child; ports: Record<string, number> }> {
  const script = m.fileURLToPath(new URL("proxy/conformance/fakemud.mjs", ROOT));
  const spec = names.map((n) => `${n}=0`).join(",");
  const readyLine = /READY (\{.*\})/;
  const s = await spawnUntil(
    m,
    seconds,
    [process.execPath, script, "--ports", spec, "--seconds", String(Math.max(1, seconds - 5))],
    (log) => readyLine.test(log),
  );
  const found = readyLine.exec(s.log());
  if (found === null) throw new Error(`the fake MUD did not start: ${s.log()}`);
  return { child: s.child, ports: JSON.parse(found[1]!) as Record<string, number> };
}

const START_ATTEMPTS = 5;

/**
 * The proxy binary with the configuration `configFor(port)` writes, written
 * to `dir`, listening on a port the system has just chosen; resolves with
 * the process and its port once its log says it listens there.
 */
export async function startProxy(
  m: Modules,
  dir: string,
  seconds: number,
  configFor: (port: number) => string,
): Promise<{ child: Child; port: number }> {
  const failures: string[] = [];
  for (let attempt = 1; attempt <= START_ATTEMPTS; attempt++) {
    const port = await freePort(m);
    const cfg = `${dir}/proxy-${attempt}.toml`;
    m.writeFileSync(cfg, configFor(port));
    const listening = `listening on http://127.0.0.1:${port}/`;
    const s = await spawnUntil(m, seconds, [m.fileURLToPath(binary!), "--config", cfg], (log) =>
      log.includes(listening),
    );
    if (!s.exited() && s.log().includes(listening)) return { child: s.child, port };
    s.child.kill("SIGTERM");
    failures.push(`port ${port}: ${s.log().trim() || "no output"}`);
    if (!/cannot listen on/.test(s.log())) break;
  }
  throw new Error(`the proxy did not start: ${failures.join(" | ")}`);
}
