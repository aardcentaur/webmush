#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Conformance of the single-MUD binary (webmush-single), the proxy with one
// MUD's client, preloaded files and notices built in:
//
//   node proxy/conformance/single.mjs --bin SINGLE --static-bin PROXY \
//        --web FOLDER --defaults FILE [--only TEXT]
//
// FOLDER is the folder SINGLE embedded and FILE the defaults file it was
// built with. PROXY is an ordinary webmush-proxy, started with `--static
// FOLDER`: every file of FOLDER is fetched from both and must come back with
// the same status, bytes, content type, caching rule and isolation headers.
// The entity tags differ by design (strong, from the bytes, for embedded
// files; weak, from size and time, for files on disk) and so does gzip
// (embedded files may have a copy compressed at build time).
//
// Also checked: what the binary prints with no arguments and with each flag,
// configurations it must refuse (another target, another world, a placeholder
// address, missing required fields), the `client` and `targets` answers, a
// relayed connection to a fake MUD, and a refused other target.
//
// A binary is one of two kinds, which the defaults file tells apart: a named
// edition (its [binary] section has the license of the whole, the source
// address and the license text's size and SHA-256), whose --licenses prints
// its license text of the whole (bundle/COPYING.txt) first and whose version
// line ends with its source address; or WebMUSH itself (none of those keys),
// whose --licenses leads with its rules' text alone and then prints LICENSE
// and the notices, whose folder has no bundle/COPYING.txt, and whose version
// line names no source address.
//
// A binary may be built with its MUD's address (the defaults file's
// `[relay] address`). Then a configuration may leave `[targets.<t>]` out,
// and its example configuration has that section commented out, naming the
// built-in address. When its built-in `listen` is also a loopback IP address,
// it runs with no arguments, for this computer only: that case starts it on
// that fixed address and checks it serves the page and admits only the
// origin `http://<listen>`. If that port is already taken (another run of
// this suite, or the program left running by someone), the case is reported
// NOT RUN rather than failed. Nothing here connects to the built-in address.
//
// A binary may also be built with sites scripts may request (the defaults
// file's `[relay] web_access`). Then the no-argument run and a configuration
// without `web_access` answer `client` with that list as the relay
// normalizes it, and name the entries in the Content-Security-Policy header;
// a configuration with `web_access = []` allows none; the example
// configuration lists the entries. Without such a list, a configuration
// without the key allows none.
//
// Prints one PASS, FAIL or NOT RUN line per case, with what was seen, and the
// start-up time and resident memory of the binary. Exits 1 when a case
// failed. Every program started runs under tools/lib/watchdog.mjs, so it ends
// if this script dies, and is stopped by this script, even after a case gave
// up waiting for it; nothing here connects anywhere but loopback addresses.

import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { normalizeWebAccess } from "../../tools/bundle/rules.mjs";
import { limit, runNow, sleep } from "./clock.mjs";
import { startFakeMud } from "./fakemud.mjs";
import { connectRaw } from "./rawws.mjs";

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const BIN_GIVEN = opt("--bin") && path.resolve(opt("--bin"));
const STATIC_GIVEN = opt("--static-bin") && path.resolve(opt("--static-bin"));
const WEB = opt("--web") && path.resolve(opt("--web"));
const DEFAULTS_FILE = opt("--defaults") && path.resolve(opt("--defaults"));
const ONLY = opt("--only");
if (!BIN_GIVEN || !STATIC_GIVEN || !WEB || !DEFAULTS_FILE) {
  console.error(
    "usage: node single.mjs --bin SINGLE --static-bin PROXY --web FOLDER --defaults FILE " +
      "[--only TEXT]",
  );
  process.exit(2);
}
const TMP = mkdtempSync(path.join(os.tmpdir(), "webmush-single-conformance-"));
// Both binaries are run from copies in this run's folder: another gate's
// build may replace the given files while this run is going.
const BIN = path.join(TMP, "single");
const STATIC_BIN = path.join(TMP, "proxy");
copyFileSync(BIN_GIVEN, BIN);
copyFileSync(STATIC_GIVEN, STATIC_BIN);
chmodSync(BIN, 0o755);
chmodSync(STATIC_BIN, 0o755);
const ORIGIN = "http://players.test";

/**
 * The defaults file, `{ section: { key: value } }`. It is written by
 * tools/release/defaults.mjs with every value in JSON's notation, which TOML
 * shares for strings, numbers and lists of strings.
 */
function readDefaults(text) {
  const out = {};
  let section = null;
  for (const line of text.split("\n")) {
    const head = /^\[(\w+)\]$/.exec(line);
    if (head) {
      section = out[head[1]] = {};
      continue;
    }
    const kv = /^(\w+) = (.*)$/.exec(line);
    if (kv && section) section[kv[1]] = JSON.parse(kv[2]);
  }
  return out;
}
const D = readDefaults(readFileSync(DEFAULTS_FILE, "utf8"));
const NAME = D.binary.name;
const T = D.client.target;
/** Whether the binary is a named edition, with a license of the whole; else WebMUSH itself. */
const EDITION = D.binary.license !== undefined;
/** The MUD's address built into the binary, or undefined. */
const BUILT_IN_ADDRESS = D.relay?.address;
/** The built-in listening address, `host:port` (IPv6 in brackets). */
const BUILT_IN_LISTEN = D.relay?.listen;
/** The sites scripts may request built into the binary, as the defaults file writes them. */
const BUILT_IN_SITES = D.relay?.web_access ?? [];
/** The same, as the relay normalizes them: what `client` answers and the header names. */
const BUILT_IN_SITES_NORMALIZED = normalizeWebAccess(BUILT_IN_SITES);
/** The Content-Security-Policy header of a configuration with no `web_access` key. */
const CSP_BUILT_IN = ["connect-src 'self'", ...BUILT_IN_SITES_NORMALIZED].join(" ");

/**
 * `{ host, port }` of a `host:port` listening address whose host is a
 * loopback IP address (127.0.0.0/8 or ::1), else null: the addresses the
 * binary runs on with no arguments. A name such as localhost is not one.
 */
function loopbackListen(listen) {
  const m = /^(?:\[([^\]]+)\]|([^:\[\]]+)):(\d+)$/.exec(listen ?? "");
  if (!m || Number(m[3]) > 65535) return null;
  const host = m[1] ?? m[2];
  if (net.isIPv4(host) && host.split(".")[0] === "127") return { host, port: Number(m[3]) };
  if (m[1] !== undefined && net.isIPv6(host)) {
    const b = new net.BlockList();
    b.addAddress("::1", "ipv6");
    if (b.check(host, "ipv6")) return { host, port: Number(m[3]) };
  }
  return null;
}
/** Where the binary listens when run with no arguments, or null when it does not run so. */
const BARE = BUILT_IN_ADDRESS !== undefined ? loopbackListen(BUILT_IN_LISTEN) : null;

// ---------------------------------------------------------------- processes

const children = [];

/**
 * Starts `bin argv` under the watchdog, which ends it if this script dies.
 * The watchdog leads a process group of its own, so that the program can be
 * killed with it even if the watchdog cannot pass a signal on.
 */
function spawnWatched(bin, argv, watchdogArgs = []) {
  const child = spawn(process.execPath, [WATCHDOG, ...watchdogArgs, bin, ...argv], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  children.push(child);
  return child;
}

const running = (c) => c.exitCode === null && c.signalCode === null;

/**
 * Stops a program started with spawnWatched and waits for it: SIGTERM to the
 * watchdog, which passes it on and kills the program 5 s later if need be;
 * then, if the watchdog is still there, SIGKILL to its whole group.
 */
async function stop(child) {
  if (running(child)) {
    const gone = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    await Promise.race([gone, sleep(10000)]);
  }
  // A watchdog that has exited took its program with it.
  if (!running(child)) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // the group is already gone
  }
  await Promise.race([new Promise((r) => child.once("exit", r)), sleep(5000)]);
}

async function cleanup() {
  for (const c of children) await stop(c);
  rmSync(TMP, { recursive: true, force: true });
}
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(s, async () => {
    await cleanup();
    process.exit(1);
  });
}

// The child ends itself if this script dies (the same watchdog as run.mjs).
const WATCHDOG = fileURLToPath(new URL("../../tools/lib/watchdog.mjs", import.meta.url));

/**
 * Runs a binary that should exit by itself: `{ code, out, err }`. One still
 * running after 20 s is stopped before this returns.
 */
async function runToEnd(bin, argv) {
  const child = spawnWatched(bin, argv, ["--limit", "120"]);
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const exit = await Promise.race([
    new Promise((r) => child.on("exit", (code) => r({ code }))),
    limit(20000),
  ]);
  if (!exit) await stop(child);
  return { code: exit?.code ?? "no exit within 20 s", out, err };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, ms, step = 20) {
  const t0 = runNow();
  for (;;) {
    const v = fn();
    if (v || runNow() - t0 >= ms) return v;
    await sleep(step);
  }
}

/**
 * Starts a server on a port the system has just chosen; `configFor(port)`
 * gives its configuration. Started once its log says it listens there.
 * Returns `{ port, child, log, startMs }`.
 */
async function startServer(name, bin, configFor, extra = []) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const port = await freePort();
    const cfg = path.join(TMP, `${name}.toml`);
    writeFileSync(cfg, configFor(port));
    const t0 = performance.now();
    const child = spawnWatched(bin, ["--config", cfg, ...extra]);
    const proc = { name, port, child, log: "", exit: null, startMs: null };
    child.stdout.on("data", (d) => (proc.log += d));
    child.stderr.on("data", (d) => {
      proc.log += d;
      if (proc.startMs === null && proc.log.includes(`listening on http://127.0.0.1:${port}/`)) {
        proc.startMs = performance.now() - t0;
      }
    });
    child.on("exit", (code) => (proc.exit = { code }));
    await waitFor(() => proc.exit || proc.startMs !== null, 60000);
    if (proc.startMs !== null) return proc;
    if (!proc.exit) await stop(child);
    if (proc.exit && /cannot listen on/.test(proc.log)) continue;
    throw new Error(`${name} did not start: ${proc.log.trim()}`);
  }
  throw new Error(`${name}: no free port in 5 tries`);
}

/** Resident memory in KiB of the program a watcher runs (its one child). */
function rssKiB(watcher) {
  const kids = spawnSync("pgrep", ["-P", String(watcher.pid)], { encoding: "utf8" });
  const pid = kids.stdout.trim().split("\n")[0];
  if (!pid) return null;
  const ps = spawnSync("ps", ["-o", "rss=", "-p", pid], { encoding: "utf8" });
  const n = Number(ps.stdout.trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

function get(port, p, headers = {}, method = "GET", host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host, port, path: p, method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on(
          "end",
          () =>
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on("error", reject);
    limit(30000).then(() => req.destroy(new Error("timeout")));
    req.end();
  });
}

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const ISOLATION = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
  "x-content-type-options": "nosniff",
};
const missingIsolation = (h) =>
  Object.entries(ISOLATION).filter(([k, v]) => h[k] !== v).map(([k]) => k).join(",") || "none";
/** A name with a content hash is cached for a year when embedded, as the proxy's rule says. */
const hashedName = (rel) => {
  const base = rel.split("/").pop();
  const stem = base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : base;
  return stem.split(/[.-]/).some((p) => /^[0-9a-f]{8,64}$/.test(p));
};

// ---------------------------------------------------------------- cases

class Checks {
  rows = [];
  ok(name, pass, expected, saw) {
    this.rows.push({ name, pass: Boolean(pass), expected, saw });
    return Boolean(pass);
  }
  eq(name, saw, expected) {
    return this.ok(name, Object.is(saw, expected), JSON.stringify(expected), JSON.stringify(saw));
  }
  get failed() {
    return this.rows.filter((r) => !r.pass);
  }
  /** Why the case could not be run here; it then counts as neither passed nor failed. */
  notRun = null;
  skip(reason) {
    this.notRun = reason;
  }
}
const cases = [];
const test = (name, fn) => cases.push({ name, fn });

let E, S, W, N, EX, mud;
const flat = (s) => s.split(/\s+/).filter(Boolean).join(" ");

if (BARE) {
  test("no arguments: runs for this computer only, with built-in settings", async (t) => {
    const { host, port } = BARE;
    const first = `${NAME}: running for this computer only, with built-in settings; ` +
      `for a server, see ${NAME} --print-example-config`;
    const listening = `listening on http://${BUILT_IN_LISTEN}/`;
    const child = spawnWatched(BIN, []);
    let out = "";
    let err = "";
    let exit = null;
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (code) => (exit = { code }));
    try {
      await waitFor(() => exit || err.includes(listening), 60000);
      if (exit && /cannot listen on/.test(err)) {
        t.skip(`${BUILT_IN_LISTEN} is in use here: ${err.trim().split("\n").pop()}`);
        return "";
      }
      t.eq("first line on standard error", err.split("\n")[0], first);
      t.ok(`listens on ${BUILT_IN_LISTEN}`, err.includes(listening), listening, err.trim());
      if (exit || !err.includes(listening)) return `exit ${exit?.code ?? "none"}`;
      const obs = [];
      const root = await get(port, "/", {}, "GET", host);
      t.eq("GET /: status", root.status, 307);
      t.eq("GET /: Location", root.headers.location, "ui/");
      t.eq("GET /: cache control", root.headers["cache-control"], "no-store");
      t.eq("GET /: isolation headers missing", missingIsolation(root.headers), "none");
      obs.push(`GET /: ${root.status} ${root.headers.location}`);
      const own = `http://${BUILT_IN_LISTEN}`;
      const c = await get(port, "/client", { Origin: own }, "GET", host);
      t.eq("client: HTTP status", c.status, 200);
      t.eq("client: target", JSON.parse(c.body.toString("utf8")).target, T);
      // The built-in sites, normalized, and the header naming them.
      t.eq(
        "client: the built-in web access",
        JSON.stringify(JSON.parse(c.body.toString("utf8")).webAccess),
        JSON.stringify(BUILT_IN_SITES_NORMALIZED),
      );
      t.eq("client: Content-Security-Policy", c.headers["content-security-policy"], CSP_BUILT_IN);
      obs.push(`client: ${c.status}, CSP ${c.headers["content-security-policy"]}`);
      // A target it does not serve is refused after the origin is checked,
      // so the page's own origin is let in without reaching the MUD.
      const ws = await connectRaw({ host, port, path: "/ws?target=other", origin: own });
      const end = await Promise.race([ws.ended, limit(5000)]);
      ws.destroy();
      t.eq(`origin ${own}: HTTP status`, ws.status, 101);
      t.eq(`origin ${own}: close code for another target`, end?.code, 4001);
      obs.push(`origin ${own}: ${ws.status}, then ${end?.code}`);
      for (const foreign of [ORIGIN, "http://elsewhere.test"]) {
        const f = await connectRaw({ host, port, path: `/ws?target=${T}`, origin: foreign });
        f.destroy();
        t.eq(`foreign origin ${foreign}: HTTP status`, f.status, 403);
        obs.push(`origin ${foreign}: ${f.status}`);
      }
      return `${obs.join("; ")}; first line: ${err.split("\n")[0]}`;
    } finally {
      await stop(child);
    }
  });
} else test("no arguments: says what it needs and exits 2", async (t) => {
  const r = await runToEnd(BIN, []);
  t.eq("exit code", r.code, 2);
  t.eq("nothing on standard output", r.out, "");
  for (
    const s of [
      "no configuration file given",
      "listen",
      "allowed_origins",
      `[targets.${T}]`,
      "--config FILE",
      "--print-example-config",
      "--version",
      "--licenses",
    ]
  ) {
    t.ok(`says ${s}`, r.err.includes(s), `stderr with ${s}`, r.err.slice(0, 80));
  }
  return `exit ${r.code}; first line: ${r.err.split("\n")[0]}`;
});

if (BARE) {
  test("--help prints the usage, with running for this computer, and exits 0", async (t) => {
    const h = await runToEnd(BIN, ["--help"]);
    const wrong = await runToEnd(BIN, ["--no-such-flag"]);
    t.eq("exit code", h.code, 0);
    t.eq("nothing on standard error", h.err, "");
    const text = flat(h.out);
    for (
      const s of [
        `${NAME} run for this computer only, with built-in settings`,
        `open http://${BUILT_IN_LISTEN}/ in the browser`,
        `To start on this computer: ${NAME} (then open http://${BUILT_IN_LISTEN}/ in the browser)`,
        `To start on a server: ${NAME} --print-example-config > ${NAME}.toml`,
        `[targets.${T}] address the MUD's host and telnet port; built in as ` +
        `${JSON.stringify(BUILT_IN_ADDRESS)}, so it may be left out`,
        "listen",
        "allowed_origins",
        "--config FILE",
        "--print-example-config",
        "--version",
        "--licenses",
      ]
    ) {
      t.ok(`says ${s}`, text.includes(s), s, h.out.slice(0, 80));
    }
    t.eq("an unknown argument: exit code", wrong.code, 2);
    t.ok(
      "an unknown argument's text ends with it",
      wrong.err.endsWith(h.out),
      "same text",
      wrong.err.slice(0, 60),
    );
    return `exit ${h.code}, ${h.out.split("\n").length} lines`;
  });
} else test("--help prints the same text on standard output and exits 0", async (t) => {
  const h = await runToEnd(BIN, ["--help"]);
  const none = await runToEnd(BIN, []);
  t.eq("exit code", h.code, 0);
  t.ok(
    "the no-argument text ends with it",
    none.err.endsWith(h.out),
    "same text",
    h.out.slice(0, 60),
  );
  return `exit ${h.code}, ${h.out.split("\n").length} lines`;
});

test("--version: one line with the name, platform, page build time and bundle", async (t) => {
  const r = await runToEnd(BIN, ["--version"]);
  const line = r.out.replace(/\n$/, "");
  t.eq("exit code", r.code, 0);
  t.eq("one line", line.includes("\n"), false);
  t.ok("starts with the name", line.startsWith(`${NAME} `), `${NAME} ...`, line);
  t.ok("the page's build time", line.includes(D.binary.page_built), D.binary.page_built, line);
  const bundle = D.binary.bundle_bytes > 0
    ? `bundle ${D.binary.bundle_bytes} bytes, sha256 ${D.binary.bundle_sha256}`
    : "no preloaded bundle";
  t.ok("the bundle", line.includes(bundle), bundle, line);
  if (EDITION) {
    const source = `; source code ${D.binary.source}`;
    t.ok("where the source code is", line.endsWith(source), source, line);
  } else {
    t.ok("ends with the bundle, no source address", line.endsWith(`; ${bundle}`), bundle, line);
    t.eq("no source code part", line.includes("source code"), false);
  }
  return line;
});

if (EDITION) {
  test("--licenses and --notices: every notice file whole, and the license of the whole", async (t) => {
    const a = await runToEnd(BIN, ["--licenses"]);
    const b = await runToEnd(BIN, ["--notices"]);
    t.eq("--licenses exit code", a.code, 0);
    t.eq("--notices exit code", b.code, 0);
    t.eq("both print the same", a.out === b.out, true);
    const sizes = [];
    // The license text of the whole may come from a package whose files are
    // not to be shown: only its size and hash are ever printed.
    for (
      const f of ["LICENSE", "THIRD_PARTY_NOTICES.txt", "bundle/NOTICES.txt", "bundle/COPYING.txt"]
    ) {
      const bytes = readFileSync(path.join(WEB, f));
      sizes.push(`${f} ${bytes.length} bytes sha256 ${sha256(bytes).slice(0, 16)}`);
      t.ok(
        `holds ${f} whole`,
        a.out.includes(bytes.toString("utf8")),
        "the file's text",
        "not whole",
      );
    }
    const last = readFileSync(path.join(WEB, "bundle/COPYING.txt"), "utf8");
    // The build's lead lines first, then the license of the whole, WebMUSH's
    // own license and the notices.
    const lead = D.binary.lead.join(" ");
    t.ok("leads with the build's lines, in order", flat(a.out).startsWith(lead), lead, "not first");
    const order = ["bundle/COPYING.txt", "LICENSE", "bundle/NOTICES.txt", "THIRD_PARTY_NOTICES.txt"]
      .map((f) => a.out.indexOf(readFileSync(path.join(WEB, f), "utf8").trimEnd()));
    t.ok(
      "the license text of the whole, LICENSE, then the notices, in that order",
      order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
      "in order",
      `at ${order.join(", ")}`,
    );
    t.eq("license text size as built", Buffer.byteLength(last), D.binary.license_text_bytes);
    t.eq("license text sha256 as built", sha256(Buffer.from(last)), D.binary.license_text_sha256);
    const statement = `${D.binary.product} is licensed under ${D.binary.license}.`;
    t.ok("states the license of the whole", flat(a.out).includes(statement), statement, "absent");
    return `${a.out.length} chars in all: ${sizes.join(", ")}`;
  });
} else {
  test("--licenses and --notices: the rules' lead alone, LICENSE, every notice file whole", async (t) => {
    const a = await runToEnd(BIN, ["--licenses"]);
    const b = await runToEnd(BIN, ["--notices"]);
    t.eq("--licenses exit code", a.code, 0);
    t.eq("--notices exit code", b.code, 0);
    t.eq("both print the same", a.out === b.out, true);
    const files = ["LICENSE", "THIRD_PARTY_NOTICES.txt", "bundle/NOTICES.txt"];
    const sizes = [];
    for (const f of files) {
      const bytes = readFileSync(path.join(WEB, f));
      sizes.push(`${f} ${bytes.length} bytes sha256 ${sha256(bytes).slice(0, 16)}`);
      t.ok(
        `holds ${f} whole`,
        a.out.includes(bytes.toString("utf8")),
        "the file's text",
        "not whole",
      );
    }
    // The lead is the rules' text, word for word, and nothing else comes
    // before the first file: no license sentence, no source address.
    const rule = "=".repeat(79);
    const before = a.out.slice(0, a.out.indexOf(`\n${rule}\n`));
    const lead = D.binary.lead.join(" ");
    t.eq("before the first file: the lead alone", flat(before), lead);
    const order = files.map((f) => a.out.indexOf(`\n${rule}\n${f}: `));
    t.ok(
      "LICENSE, then THIRD_PARTY_NOTICES.txt, then bundle/NOTICES.txt, in that order",
      order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
      "in order",
      `at ${order.join(", ")}`,
    );
    const copying = existsSync(path.join(WEB, "bundle/COPYING.txt"));
    t.eq("the folder has no license text of a whole", copying, false);
    t.eq("no bundle/COPYING.txt heading", a.out.includes(`\nbundle/COPYING.txt: `), false);
    return `${a.out.length} chars in all: ${sizes.join(", ")}`;
  });
}

if (BUILT_IN_ADDRESS !== undefined) {
  test(
    "--print-example-config: the built-in address commented out; runs as printed and with an address",
    async (t) => {
      const r = await runToEnd(BIN, ["--print-example-config"]);
      t.eq("exit code", r.code, 0);
      for (
        const k of [
          "listen",
          "allowed_origins",
          `[targets.${T}]`,
          "max_connections",
          "record_dir",
          "send_mud_address",
        ]
      ) {
        t.ok(`mentions ${k}`, r.out.includes(k), k, "absent");
      }
      const block = `\n# [targets.${T}]\n# address = ${JSON.stringify(BUILT_IN_ADDRESS)}\n`;
      t.ok("the built-in address, commented out", r.out.includes(block), block, "absent");
      const live = r.out.split("\n").filter((l) => /^\s*\[targets/.test(l));
      t.eq("no [targets] section in effect", live.join(" | "), "");
      t.eq("no placeholder", r.out.includes(D.binary.placeholder_address), false);
      const marked = r.out.split("\n").filter((l) => l.includes("CHANGE:"));
      t.eq("lines marked CHANGE", marked.length, 1);
      t.ok(
        "only allowed_origins is marked CHANGE",
        /^# REQUIRED\. CHANGE: the address players open/.test(marked[0] ?? ""),
        "# REQUIRED. CHANGE: the address players open ...",
        marked[0],
      );
      const withPort = (port) => r.out.replace(/^listen = .*$/m, `listen = "127.0.0.1:${port}"`);
      // As printed but for its port, which may be taken here: it runs with
      // the built-in address.
      if (BUILT_IN_SITES.length > 0) {
        const list = `\nweb_access = [\n${BUILT_IN_SITES.map((s) => `  ${JSON.stringify(s)},\n`).join("")}]\n`;
        t.ok("the built-in sites as the list's values", r.out.includes(list), list, "absent");
        const note = "\n# The entries below are built in; a list given here replaces them.\nweb_access = [";
        t.ok("says they are built in and a list replaces them", r.out.includes(note), note, "absent");
      }
      const asIs = await startServer("example-as-printed", BIN, withPort);
      const c0 = await get(asIs.port, "/client");
      t.eq("as printed: it starts and answers client", c0.status, 200);
      t.eq(
        "as printed: the web access",
        JSON.stringify(JSON.parse(c0.body.toString("utf8")).webAccess),
        JSON.stringify(BUILT_IN_SITES_NORMALIZED),
      );
      const tg = await get(asIs.port, "/targets");
      t.eq(
        "as printed: targets",
        tg.body.toString("utf8"),
        JSON.stringify([{ name: T, title: D.client.title }]),
      );
      await stop(asIs.child);
      const block2 = `\n[targets.${T}]\naddress = "127.0.0.1:${mud.ports.echo}"\n`;
      EX = await startServer("example", BIN, (port) => withPort(port).replace(block, block2));
      const c = await get(EX.port, "/client");
      t.eq("with an address: it starts and answers client", c.status, 200);
      const warned = EX.log.split("\n").filter((l) =>
        l.startsWith(`warning: target "${T}" is at a private address (127.0.0.1)`)
      );
      t.eq("with an address: the private address is warned of once", warned.length, 1);
      // The address given replaces the built-in one: the fake MUD echoes.
      const origin = /^allowed_origins = \["([^"]+)"\]$/m.exec(r.out)?.[1];
      const ws = await connectRaw({ port: EX.port, path: `/ws?target=${T}`, origin });
      t.eq("with an address: HTTP status", ws.status, 101);
      await ws.until(() => ws.events.some((e) => e.op === "text"), 10000);
      ws.sendBinary(Buffer.from("look\r\n"));
      await ws.until(() => ws.binary().length >= 6, 10000);
      t.eq("with an address: relayed both ways", ws.binary().toString("latin1"), "look\r\n");
      ws.close(1000);
      await Promise.race([ws.ended, sleep(3000)]);
      ws.destroy();
      await stop(EX.child);
      return `${r.out.split("\n").length} lines; as printed: client ${c0.status}; ` +
        `with an address: relayed ${JSON.stringify(ws.binary().toString("latin1"))}`;
    },
  );
} else test("--print-example-config: refused until its address is changed, then it runs", async (t) => {
  const r = await runToEnd(BIN, ["--print-example-config"]);
  t.eq("exit code", r.code, 0);
  for (
    const k of [
      "listen",
      "allowed_origins",
      `[targets.${T}]`,
      "max_connections",
      "record_dir",
      "send_mud_address",
    ]
  ) {
    t.ok(`mentions ${k}`, r.out.includes(k), k, "absent");
  }
  const file = path.join(TMP, "example-as-printed.toml");
  writeFileSync(file, r.out);
  const asIs = await runToEnd(BIN, ["--config", file]);
  t.eq("unchanged: exit code", asIs.code, 2);
  t.ok("unchanged: names the placeholder", /placeholder/.test(asIs.err), "placeholder", asIs.err);
  EX = await startServer("example", BIN, (port) =>
    r.out
      .replace(/^listen = .*$/m, `listen = "127.0.0.1:${port}"`)
      .replace(D.binary.placeholder_address, `127.0.0.1:${mud.ports.echo}`));
  const c = await get(EX.port, "/client");
  t.eq("changed: it starts and answers client", c.status, 200);
  // The MUD is on loopback and the setting is on by default: the operator is
  // warned once, at start, that clients are told a private address.
  const warned = EX.log.split("\n").filter((l) =>
    l.startsWith(`warning: target "${T}" is at a private address (127.0.0.1)`)
  );
  t.eq("changed: the private address is warned of once", warned.length, 1);
  return `${r.out.split("\n").length} lines; unchanged: ${asIs.err.trim().split("\n")[0]}`;
});

test("configurations it must refuse stop it at start, naming the field (exit 2)", async (t) => {
  const base = `listen = "127.0.0.1:1"\nallowed_origins = ["${ORIGIN}"]\n`;
  const mine = `[targets.${T}]\naddress = "127.0.0.1:1"\n`;
  const bad = [
    ["no listen", `allowed_origins = ["${ORIGIN}"]\n${mine}`, "listen: required"],
    ["no origins", `listen = "127.0.0.1:1"\n${mine}`, "allowed_origins: required"],
    // With a built-in address, leaving the MUD out is accepted (checked below).
    ...(BUILT_IN_ADDRESS === undefined ? [["no MUD", base, `targets.${T}.address: required`]] : []),
    [
      "another target",
      `${base}${mine}[targets.other]\naddress = "127.0.0.1:2"\n`,
      "targets.other:",
    ],
    ["only another target", `${base}[targets.other]\naddress = "127.0.0.1:2"\n`, "targets.other:"],
    ["many mode", `${base}${mine}[client]\nmode = "many"\n`, "client.mode:"],
    ["another world", `${base}${mine}[client]\nworld = "worlds\\\\Other.mcl"\n`, "client.world:"],
    ["another client target", `${base}${mine}[client]\ntarget = "other"\n`, "client.target:"],
    [
      "the placeholder address",
      `${base}[targets.${T}]\naddress = "${D.binary.placeholder_address}"\n`,
      "placeholder",
    ],
    ["an unknown field", `${base}colour = 1\n${mine}`, "colour"],
    ["a bad origin", `listen = "127.0.0.1:1"\nallowed_origins = ["x"]\n${mine}`, "allowed_origins"],
    ["broken TOML", `${base}${mine}listen =\n`, "TOML"],
    [
      "web access over http",
      `${base}web_access = ["http://example.org/"]\n${mine}`,
      'web_access: "http://example.org/" does not start with https://',
    ],
    [
      "web access at an address",
      `${base}web_access = ["https://127.0.0.1/"]\n${mine}`,
      "web_access: \"https://127.0.0.1/\" is an IP address",
    ],
    [
      "a bad dev_connect_src",
      `${base}dev_connect_src = ["http://example.org:80"]\n${mine}`,
      "dev_connect_src:",
    ],
  ];
  const obs = [];
  for (const [label, text, want] of bad) {
    const file = path.join(TMP, `bad-${label.replace(/ /g, "-")}.toml`);
    writeFileSync(file, text);
    const r = await runToEnd(BIN, ["--config", file]);
    obs.push(`${label}: ${r.code}`);
    t.eq(`${label}: exit code`, r.code, 2);
    t.ok(`${label}: the message`, r.err.includes(want), want, r.err.trim().slice(0, 160));
  }
  const missing = await runToEnd(BIN, ["--config", path.join(TMP, "absent.toml")]);
  t.eq("a missing file: exit code", missing.code, 2);
  t.ok("a missing file: says so", missing.err.includes("cannot read"), "cannot read", missing.err);
  const extra = await runToEnd(BIN, ["--config", path.join(TMP, "absent.toml"), "--static", WEB]);
  t.eq("--static is not an option of this binary: exit code", extra.code, 2);
  return obs.join("; ");
});

if (BUILT_IN_ADDRESS !== undefined) {
  test("no [targets] section: accepted, using the built-in address", async (t) => {
    const p = await startServer(
      "no-targets",
      BIN,
      (port) => `listen = "127.0.0.1:${port}"\nallowed_origins = ["${ORIGIN}"]\n`,
    );
    try {
      t.ok("it starts", p.startMs !== null, "listening", p.log.trim());
      const lines = p.log.split("\n");
      t.ok("the log names the one target", lines.includes(`targets: ${T}`), `targets: ${T}`, p.log);
      const r = await get(p.port, "/targets");
      t.eq("targets", r.body.toString("utf8"), JSON.stringify([{ name: T, title: D.client.title }]));
      const c = await get(p.port, "/client");
      t.eq("client: HTTP status", c.status, 200);
      return `started; ${r.body.toString("utf8")}`;
    } finally {
      await stop(p.child);
    }
  });
}

test("every embedded file is served as --static serves it, byte for byte", async (t) => {
  const files = readdirSync(WEB, { recursive: true })
    .map((n) => String(n).split(path.sep).join("/"))
    .filter((rel) => statSync(path.join(WEB, rel)).isFile())
    .sort();
  let checked = 0;
  let gzipped = 0;
  let bytes = 0;
  const differences = [];
  for (const rel of files) {
    const disk = readFileSync(path.join(WEB, rel));
    const url = "/" + rel.split("/").map(encodeURIComponent).join("/");
    const e = await get(E.port, url);
    const s = await get(S.port, url);
    const where = rel.length > 60 ? `...${rel.slice(-57)}` : rel;
    const same = (what, a, b) => {
      if (a !== b) differences.push(`${where}: ${what} embedded ${a}, --static ${b}`);
    };
    same("status", e.status, s.status);
    if (e.status !== 200) {
      differences.push(`${where}: status ${e.status}`);
      continue;
    }
    if (!e.body.equals(disk)) differences.push(`${where}: embedded body differs from the file`);
    if (!s.body.equals(disk)) differences.push(`${where}: --static body differs from the file`);
    same("content-type", e.headers["content-type"], s.headers["content-type"]);
    same("content-length", e.headers["content-length"], s.headers["content-length"]);
    const cache = hashedName(rel)
      ? "public, max-age=31536000, immutable"
      : s.headers["cache-control"];
    same("cache-control", e.headers["cache-control"], cache);
    same("isolation headers missing", missingIsolation(e.headers), missingIsolation(s.headers));
    if (missingIsolation(e.headers) !== "none") differences.push(`${where}: isolation headers`);
    if (!/^"[0-9a-f]{16}"$/.test(e.headers.etag ?? "")) {
      differences.push(`${where}: embedded ETag ${e.headers.etag} is not strong`);
    }
    const z = await get(E.port, url, { "Accept-Encoding": "gzip" });
    if (z.headers["content-encoding"] === "gzip") {
      gzipped++;
      if (!gunzipSync(z.body).equals(disk)) differences.push(`${where}: gzip copy differs`);
      if (z.headers.vary !== "accept-encoding") differences.push(`${where}: no Vary`);
    } else if (!z.body.equals(disk)) {
      differences.push(`${where}: body with Accept-Encoding differs`);
    }
    checked++;
    bytes += disk.length;
  }
  for (const p of ["/no/such/file.js", "/", "/../LICENSE"]) {
    const e = await get(E.port, p);
    const s = await get(S.port, p);
    if (e.status !== s.status) {
      differences.push(`${p}: status embedded ${e.status}, --static ${s.status}`);
    }
    if (missingIsolation(e.headers) !== "none") differences.push(`${p}: isolation headers`);
  }
  t.ok("files compared", checked === files.length && checked > 0, `${files.length}`, `${checked}`);
  t.eq("differences", differences.slice(0, 10).join(" | ") || "none", "none");
  return `${checked} files, ${bytes} bytes, identical in status, bytes, content type, length, ` +
    `caching and isolation headers; ${gzipped} also served gzipped`;
});

test("the bundle: length and SHA-256 as on disk, a strong ETag, 304 on a revisit", async (t) => {
  if (D.binary.bundle_bytes === 0) {
    t.ok("this build has no bundle (a test build)", true);
    return "no bundle in this build";
  }
  const disk = readFileSync(path.join(WEB, "bundle/webmush.bundle"));
  const r = await get(E.port, "/bundle/webmush.bundle");
  t.eq("HTTP status", r.status, 200);
  t.eq("length", r.body.length, disk.length);
  t.eq("length as built", r.body.length, D.binary.bundle_bytes);
  t.eq("sha256", sha256(r.body), sha256(disk));
  t.eq("sha256 as built", sha256(r.body), D.binary.bundle_sha256);
  const again = await get(E.port, "/bundle/webmush.bundle", { "If-None-Match": r.headers.etag });
  t.eq("revisit: HTTP status", again.status, 304);
  t.eq("revisit: body", again.body.length, 0);
  const z = await get(E.port, "/bundle/webmush.bundle", { "Accept-Encoding": "gzip" });
  const enc = z.headers["content-encoding"] ?? "none";
  return `${r.body.length} bytes, sha256 ${sha256(r.body)}, ETag ${r.headers.etag}; ` +
    `with gzip accepted: ${enc}, ${z.body.length} bytes sent`;
});

test("the root and /ui lead to the page: 307 to ui/, as with --static", async (t) => {
  const obs = [];
  for (const [p, method] of [["/", "GET"], ["/", "HEAD"], ["/?q=1", "GET"], ["/ui", "GET"]]) {
    const e = await get(E.port, p, {}, method);
    const s = await get(S.port, p, {}, method);
    obs.push(`${method} ${p}: ${e.status} ${e.headers.location}`);
    t.eq(`${method} ${p}: status`, e.status, 307);
    t.eq(`${method} ${p}: Location`, e.headers.location, "ui/");
    t.eq(`${method} ${p}: cache control`, e.headers["cache-control"], "no-store");
    t.eq(`${method} ${p}: isolation headers missing`, missingIsolation(e.headers), "none");
    t.eq(
      `${method} ${p}: the same as --static`,
      `${e.status} ${e.headers.location}`,
      `${s.status} ${s.headers.location}`,
    );
  }
  const page = await get(E.port, "/ui/");
  t.eq("/ui/ is the page", page.status, 200);
  const next = new URL("ui/", "https://front.example/mud/").pathname;
  t.eq("under a prefix the browser goes to", next, "/mud/ui/");
  return obs.join("; ");
});

test("client: the built-in single-mode settings, no address", async (t) => {
  const r = await get(E.port, "/client");
  const text = r.body.toString("utf8");
  const want = JSON.stringify({
    mode: "single",
    target: T,
    world: D.client.world,
    title: D.client.title,
    knownSites: ["127.0.0.1"],
    skipPlugins: D.client.skip_plugins,
    // A configuration without `web_access`: the built-in sites, if any.
    webAccess: BUILT_IN_SITES_NORMALIZED,
    maskTypingDefault: D.client.mask_typing_default === true,
  });
  t.eq("HTTP status", r.status, 200);
  t.eq("content type", r.headers["content-type"], "application/json");
  t.eq("cache control", r.headers["cache-control"], "no-store");
  t.eq("isolation headers missing", missingIsolation(r.headers), "none");
  t.eq("body", text, want);
  t.eq("the MUD's port in the body", text.includes(String(mud.ports.echo)), false);
  return text;
});

const CSP_EMPTY = "connect-src 'self'";
const CSP_LISTED = "connect-src 'self' https://example.org/ https://api.example.org:8443/v1/ " +
  "http://127.0.0.1:8741";

test("the content security policy is exact on every response, with an empty list and with a list", async (t) => {
  const obs = [];
  const check = (label, r, status, want) => {
    obs.push(`${label} ${r.status}`);
    t.eq(`${label}: HTTP status`, r.status, status);
    t.eq(`${label}: Content-Security-Policy`, r.headers["content-security-policy"], want);
  };
  // With built-in sites, a configuration allows none only with `web_access = []`.
  const empty = BUILT_IN_SITES.length > 0 ? N : E;
  for (const [name, p, want] of [["empty list", empty, CSP_EMPTY], ["list", W, CSP_LISTED]]) {
    check(`${name}: client page`, await get(p.port, "/ui/"), 200, want);
    check(`${name}: client`, await get(p.port, "/client"), 200, want);
    check(`${name}: targets`, await get(p.port, "/targets"), 200, want);
    check(`${name}: 404`, await get(p.port, "/no/such/file.js"), 404, want);
    check(`${name}: POST`, await get(p.port, "/", {}, "POST"), 405, want);
    check(`${name}: root redirect`, await get(p.port, "/"), 307, want);
    const foreign = await connectRaw({
      port: p.port,
      path: `/ws?target=${T}`,
      origin: "http://elsewhere.test",
    });
    foreign.destroy();
    check(`${name}: foreign origin`, foreign, 403, want);
  }
  const c = await get(W.port, "/client");
  t.eq(
    "the list in client, normalised, without the dev origin",
    JSON.stringify(JSON.parse(c.body.toString("utf8")).webAccess),
    '["https://example.org/","https://api.example.org:8443/v1/"]',
  );
  t.eq("the dev origin is not in client", c.body.toString("utf8").includes("8741"), false);
  return obs.join("; ");
});

if (BUILT_IN_SITES.length > 0) {
  test("built-in web access: used without the key, replaced by a list, even an empty one", async (t) => {
    const obs = [];
    const answer = async (p) => {
      const c = await get(p.port, "/client");
      return {
        status: c.status,
        list: JSON.stringify(JSON.parse(c.body.toString("utf8")).webAccess),
        csp: c.headers["content-security-policy"],
      };
    };
    const without = await answer(E);
    t.eq("without the key: client status", without.status, 200);
    t.eq("without the key: the built-in list", without.list, JSON.stringify(BUILT_IN_SITES_NORMALIZED));
    t.eq("without the key: Content-Security-Policy", without.csp, CSP_BUILT_IN);
    for (const entry of BUILT_IN_SITES_NORMALIZED) {
      t.ok(`the header names ${entry}`, without.csp?.split(" ").includes(entry), entry, without.csp);
    }
    obs.push(`without the key: ${without.list}, CSP ${without.csp}`);
    const none = await answer(N);
    t.eq("web_access = []: client status", none.status, 200);
    t.eq("web_access = []: no site", none.list, "[]");
    t.eq("web_access = []: Content-Security-Policy", none.csp, CSP_EMPTY);
    obs.push(`web_access = []: ${none.list}, CSP ${none.csp}`);
    const listed = await answer(W);
    t.eq(
      "a list of its own replaces the built-in one",
      listed.list,
      '["https://example.org/","https://api.example.org:8443/v1/"]',
    );
    obs.push(`a list of its own: ${listed.list}`);
    return obs.join("; ");
  });
}

test("targets: the one MUD only", async (t) => {
  const r = await get(E.port, "/targets");
  const want = JSON.stringify([{ name: T, title: D.client.title }]);
  t.eq("body", r.body.toString("utf8"), want);
  return r.body.toString("utf8");
});

test("the one MUD is relayed; any other target is refused 4001; a foreign page 403", async (t) => {
  const ws = await connectRaw({ port: E.port, path: `/ws?target=${T}`, origin: ORIGIN });
  t.eq("own target: HTTP status", ws.status, 101);
  await ws.until(() => ws.events.some((e) => e.op === "text"), 10000);
  ws.sendBinary(Buffer.from("look\r\n"));
  await ws.until(() => ws.binary().length >= 6, 10000);
  t.eq("own target: relayed both ways", ws.binary().toString("latin1"), "look\r\n");
  ws.close(1000);
  await Promise.race([ws.ended, sleep(3000)]);
  ws.destroy();
  const obs = [`${T}: ${ws.status}, echoed ${JSON.stringify(ws.binary().toString("latin1"))}`];
  for (const other of ["other", "hold", "echo"]) {
    const o = await connectRaw({ port: E.port, path: `/ws?target=${other}`, origin: ORIGIN });
    const end = await Promise.race([o.ended, limit(5000)]);
    o.destroy();
    obs.push(`${other}: ${end?.code} ${end?.reason}`);
    t.eq(`${other}: close code`, end?.code, 4001);
    t.eq(`${other}: reason`, end?.reason, "unknown target");
  }
  const foreign = await connectRaw({
    port: E.port,
    path: `/ws?target=${T}`,
    origin: "http://elsewhere.test",
  });
  foreign.destroy();
  t.eq("foreign origin: HTTP status", foreign.status, 403);
  obs.push(`foreign origin: ${foreign.status}`);
  return obs.join("; ");
});

// ---------------------------------------------------------------- main

async function main() {
  mud = await startFakeMud({ echo: 0 });
  const single = (port) =>
    `listen = "127.0.0.1:${port}"\nallowed_origins = ["${ORIGIN}"]\n` +
    `[targets.${T}]\naddress = "127.0.0.1:${mud.ports.echo}"\n`;
  E = await startServer("embedded", BIN, single);
  W = await startServer(
    "web-access",
    BIN,
    (port) =>
      `web_access = ["https://example.org", "https://Api.Example.org:8443/v1/"]\n` +
      `dev_connect_src = ["http://127.0.0.1:8741/"]\n${single(port)}`,
  );
  if (BUILT_IN_SITES.length > 0) {
    N = await startServer("no-web-access", BIN, (port) => `web_access = []\n${single(port)}`);
  }
  S = await startServer(
    "static",
    STATIC_BIN,
    (port) => `listen = "127.0.0.1:${port}"\n`,
    ["--static", WEB],
  );
  const rssStart = rssKiB(E.child);
  console.log(`single: ${BIN_GIVEN}\n  ${E.log.split("\n").filter(Boolean).join("\n  ")}`);
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  for (const c of cases) {
    if (ONLY && !c.name.includes(ONLY)) continue;
    const t = new Checks();
    let info = "";
    try {
      info = (await c.fn(t)) ?? "";
    } catch (e) {
      t.ok("the case ran to its end", false, "no error", `error: ${e?.message ?? e}`);
    }
    if (t.notRun !== null && t.failed.length === 0) {
      notRun++;
      console.log(`NOT RUN  ${c.name}\n      why: ${t.notRun}`);
      continue;
    }
    if (t.rows.length === 0) t.ok("the case made a check", false, "one", "none");
    const ok = t.failed.length === 0;
    if (ok) passed++;
    else failed++;
    const lines = [info];
    for (const r of t.failed) lines.push(`  - ${r.name}: expected ${r.expected}; saw ${r.saw}`);
    console.log(`${ok ? "PASS" : "FAIL"}  ${c.name}\n      observed: ${lines.join("\n      ")}`);
  }
  const rssAfter = rssKiB(E.child);
  const mib = (k) => (k === null ? "unknown" : `${(k / 1024).toFixed(1)} MiB`);
  console.log(
    `start-up (spawn to listening): ${E.startMs.toFixed(0)} ms; resident memory: ` +
      `${mib(rssStart)} at rest after start, ${mib(rssAfter)} after the cases`,
  );
  console.log(
    `single-MUD conformance: ${passed} passed, ${failed} failed, ${notRun} not run`,
  );
  return failed === 0 ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  console.log(`FAIL  setup: ${e?.stack ?? e}`);
}
mud?.stop();
await cleanup();
process.exit(code);
