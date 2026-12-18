#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The proxy's wire conformance suite: checks a proxy binary from the outside
// against WebMUSH's wire protocol. Runs against any proxy binary:
//
//   node proxy/conformance/run.mjs --bin proxy/target/debug/webmush-proxy
//
// Starts eight proxies with different configurations (one from the shipped
// example configuration, one listening on every interface), a fake MUD (in this process), and one stopped
// listener for the "timed out" case, all on 127.0.0.1. Every case
// prints one PASS or FAIL line with what was observed; a case is a list of
// named checks, and a failing case names each check that failed with what it
// expected and what it saw. Every process it starts is ended before it exits,
// and the whole run ends itself after RUN_LIMIT_S seconds of running time even
// if a case hangs.
//
// Several runs may go at once on one machine (gates of several workers), so
// nothing is shared between runs: every file (configurations, the recording
// folder, the --static folder, a copy of the binary under test) is in a
// temporary folder of this run, removed at the end; the fake MUD and the
// stopped listener listen on ports the system chooses (port 0) and report;
// a proxy is given a port the system has just chosen, and counts as started
// only when its own log says it is listening on that port (if another process
// took the port first, the proxy exits and is started again on a new one).
// Nothing waits a fixed time for something to be ready: a case waits for the
// log line, the connection or the file it needs, within a generous limit.
//
// Every limit counts running time only (see clock.mjs): a sleeping Mac or a
// stopped process does not make a limit overdue. A case that measures the
// proxy's own timing is run again once if a pause happened during it, and
// says so. Node 24, no dependencies.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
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
import { limit, onBeat, pausedMs, pauseNote, pauses, runNow, sleep } from "./clock.mjs";
import { connectRaw, OP } from "./rawws.mjs";
import { BLAST_BYTES, DRIP_BYTES, pattern, PAYLOAD_GREET, startFakeMud } from "./fakemud.mjs";
import { lanConfig } from "../../tools/bundle/lan.mjs";

const RUN_LIMIT_S = 420;

const args = process.argv.slice(2);
const binArg = args[args.indexOf("--bin") + 1];
if (!args.includes("--bin") || !binArg) {
  console.error("usage: node run.mjs --bin PATH_TO_PROXY [--only NAME_SUBSTRING]");
  process.exit(2);
}
const BIN_GIVEN = path.resolve(binArg);
const ONLY = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
const TMP = mkdtempSync(path.join(os.tmpdir(), "webmush-wire-conformance-"));
// The binary is copied into this run's folder and run from there: another
// gate's build may replace the one given while this run is still starting
// proxies, and every proxy of one run must be the same build.
const BIN = path.join(TMP, "webmush-proxy");

// The folder the proxy embeds at build time: the client's build output, or
// WEBMUSH_WEB_DIR as the proxy's build script reads it.
const WEB_DIR = process.env.WEBMUSH_WEB_DIR
  ? path.resolve(process.env.WEBMUSH_WEB_DIR)
  : path.resolve(import.meta.dirname, "../../dist/web");

/**
 * The `.js` files of the build output now, as `{ rel, size }`. Another gate
 * may be rewriting the folder at this moment, so an empty or missing folder
 * is looked at again for a while before it counts as empty.
 */
async function builtJs() {
  const list = () => {
    const out = [];
    try {
      for (const n of readdirSync(WEB_DIR, { recursive: true })) {
        const rel = String(n).split(path.sep).join("/");
        if (!rel.endsWith(".js") || !/^[A-Za-z0-9._/-]+$/.test(rel)) continue;
        try {
          out.push({ rel, size: statSync(path.join(WEB_DIR, rel)).size });
        } catch {
          // gone since the listing
        }
      }
    } catch {
      // a missing folder is reported like an empty one
    }
    return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  };
  let found = list();
  if (found.length === 0) {
    await waitFor(() => (found = list()).length > 0, 30000, 250);
  }
  return found;
}

/**
 * One JavaScript file the proxy under test has embedded, found by asking it
 * for the build output's files in turn (first in sorted order, or the largest
 * first with `largest`), so that no case depends on one file's name, and a
 * build output changed since the binary was built cannot mislead a case:
 * `[{ rel, size }, null]`, or `[null, why]`.
 */
async function embeddedJs(largest = false) {
  const files = await builtJs();
  if (files.length === 0) {
    return [
      null,
      `no .js file in the build output ${WEB_DIR} to ask the proxy for; run \`make build\` ` +
      "(or the gate's build stage) before building the proxy",
    ];
  }
  if (largest) files.sort((a, b) => b.size - a.size);
  for (const f of files) {
    const r = await get(P1.port, `/${f.rel}`);
    if (r.status === 200) return [{ rel: f.rel, size: r.body.length }, null];
  }
  return [null, `the proxy serves none of the ${files.length} .js files in ${WEB_DIR}`];
}

// ---------------------------------------------------------------- processes

const children = [];
const cleanups = [];
let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const f of cleanups.reverse()) {
    try {
      await f();
    } catch {
      // keep going: every child must still be ended
    }
  }
  for (const c of children) {
    try {
      c.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(TMP, { recursive: true, force: true });
}
let hardStopped = false;
const stopHardStop = onBeat(() => {
  if (hardStopped || runNow() <= RUN_LIMIT_S * 1000) return;
  hardStopped = true;
  console.log(
    `FAIL  the suite did not finish within ${RUN_LIMIT_S} s of running time; stopping everything`,
  );
  cleanup().then(() => process.exit(1));
});
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(s, async () => {
    await cleanup();
    process.exit(1);
  });
}

/**
 * A port the system has just chosen as free on 127.0.0.1 (bound to port 0,
 * read back, released). Another process may still take it before it is used,
 * so whoever uses it must notice a failed bind (startProxy does) or accept
 * that very small chance (the "refused" target, which nothing listens on).
 */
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

/** Polls `fn` until it returns a true value or `ms` of running time pass; returns its last value. */
async function waitFor(fn, ms, step = 25) {
  const t0 = runNow();
  for (;;) {
    const v = fn();
    if (v || runNow() - t0 >= ms) return v;
    await sleep(step);
  }
}

/**
 * Runs `argv` under tools/lib/watchdog.mjs, which ends the child if this
 * suite dies and passes SIGTERM on to the child, killing it if it has not
 * left within 5 s. It has no time limit of its own.
 */
const WATCHDOG = fileURLToPath(new URL("../../tools/lib/watchdog.mjs", import.meta.url));
const watched = (argv) => [WATCHDOG, ...argv];

const START_ATTEMPTS = 5;
const START_LIMIT_MS = 60000;

/**
 * Starts a proxy on a port the system has just chosen; `configFor(port)` is
 * its configuration text. It counts as started when its own log says it
 * listens on that port, so a port another process holds can never be
 * mistaken for it: that proxy exits ("cannot listen") and another port is
 * tried. The proxy also ends itself if this suite dies.
 */
async function startProxy(name, configFor, extraArgs = [], host = "127.0.0.1") {
  const failures = [];
  for (let attempt = 1; attempt <= START_ATTEMPTS; attempt++) {
    const port = await freePort();
    const cfg = path.join(TMP, `${name}.toml`);
    writeFileSync(cfg, configFor(port));
    const child = spawn(process.execPath, watched([BIN, "--config", cfg, ...extraArgs]), {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    const proc = { name, port, child, log: "", exit: null };
    child.stdout.on("data", (d) => (proc.log += d));
    child.stderr.on("data", (d) => (proc.log += d));
    proc.exited = new Promise((r) =>
      child.on("exit", (code, sig) => {
        proc.exit = { code, sig };
        r(proc.exit);
      })
    );
    const listening = `listening on http://${host}:${port}/`;
    await waitFor(() => proc.exit || proc.log.includes(listening), START_LIMIT_MS);
    if (proc.exit || !proc.log.includes(listening)) {
      if (!proc.exit) child.kill("SIGKILL");
      failures.push(`port ${port}: ${proc.log.trim() || "no output"}`);
      if (proc.exit && /cannot listen on/.test(proc.log)) continue;
      throw new Error(`${name} did not start: ${failures.join(" | ")}`);
    }
    cleanups.push(async () => {
      if (proc.exit) return;
      child.kill("SIGTERM");
      await Promise.race([proc.exited, sleep(7000)]);
    });
    // It listens; make sure it also answers before any case uses it.
    let status = 0;
    const t0 = runNow();
    while (status !== 200 && runNow() - t0 < START_LIMIT_MS) {
      try {
        status = (await get(port, "/targets")).status;
      } catch {
        await sleep(100);
      }
    }
    if (status !== 200) throw new Error(`${name} listens but does not answer: ${proc.log}`);
    return proc;
  }
  throw new Error(
    `${name}: no port could be listened on in ${START_ATTEMPTS} tries: ${failures.join(" | ")}`,
  );
}

/** A listener whose process is stopped and whose queue is full: connects time out. */
async function startBlackhole() {
  const code = `const s=require('net').createServer(()=>{});` +
    `s.listen({port:0,host:'127.0.0.1',backlog:1},` +
    `()=>console.log('READY '+process.pid+' '+s.address().port))`;
  const child = spawn(process.execPath, watched([process.execPath, "-e", code]), {
    stdio: ["ignore", "pipe", "ignore"],
  });
  children.push(child);
  // The listener's own process id: stopping the watchdog would not stop it.
  const [pid, port] = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
      const m = /READY (\d+) (\d+)/.exec(out);
      if (m) resolve([Number(m[1]), Number(m[2])]);
    });
    child.on("exit", () => reject(new Error("blackhole listener exited")));
  });
  process.kill(pid, "SIGSTOP");
  const fillers = [];
  let full = false;
  for (let i = 0; i < 64 && !full; i++) {
    const s = net.connect({ host: "127.0.0.1", port });
    s.on("error", () => {});
    fillers.push(s);
    full = !(await new Promise((r) => {
      s.once("connect", () => r(true));
      limit(500).then(() => r(false));
    }));
  }
  cleanups.push(() => {
    for (const s of fillers) s.destroy();
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
    child.kill("SIGKILL");
  });
  return { port, full, fillers: fillers.length };
}

// ---------------------------------------------------------------- HTTP

function get(port, p, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: p, method, headers, agent: false },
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
    limit(10000).then(() => req.destroy(new Error("timeout")));
    req.end();
  });
}

const ISOLATION = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
};
function missingIsolation(headers) {
  return Object.entries(ISOLATION)
    .filter(([k, v]) => headers[k] !== v)
    .map(([k]) => k);
}

// ---------------------------------------------------------------- cases

/**
 * The checks of one case. Every check has a name and, when it fails, what it
 * expected and what it saw, so that a failing case says which part failed.
 * A case passes when it ran to its end and every check passed.
 */
function show(v) {
  if (typeof v === "string") return JSON.stringify(v);
  if (v === undefined) return "undefined";
  if (v !== null && typeof v === "object" && !Buffer.isBuffer(v)) return JSON.stringify(v);
  return String(v);
}
class Checks {
  rows = [];
  notes = [];
  /** Records a check; `expected` and `saw` are shown when it fails. */
  ok(name, pass, expected, saw) {
    this.rows.push({ name, pass: Boolean(pass), expected, saw });
    return Boolean(pass);
  }
  eq(name, saw, expected) {
    return this.ok(name, Object.is(saw, expected), show(expected), show(saw));
  }
  /** The close frame `end` has this code and reason. */
  close(name, end, code, reason) {
    const want = reason === undefined ? `${code}` : `${code} "${reason}"`;
    const pass = end?.code === code && (reason === undefined || end.reason === reason);
    return this.ok(name, pass, `close ${want}`, `close ${fmtClose(end)}`);
  }
  /** Two buffers are byte for byte equal (says where they first differ). */
  bytes(name, got, want) {
    const pass = got.equals(want);
    let saw = `${got.length} bytes, equal`;
    if (!pass) {
      let at = 0;
      while (at < got.length && at < want.length && got[at] === want[at]) at++;
      saw = `${got.length} bytes, first difference at byte ${at}`;
    }
    return this.ok(name, pass, `${want.length} identical bytes`, saw);
  }
  note(text) {
    this.notes.push(text);
  }
  get failed() {
    return this.rows.filter((r) => !r.pass);
  }
}

const results = [];
const cases = [];
/** `timing`: the case measures the proxy's own time, so a pause makes it void. */
const test = (name, fn, { timing = false } = {}) => cases.push({ name, fn, timing });

/** The `connected` control message's object, or null when the text is not one. */
function connectedMessage(text) {
  try {
    const v = JSON.parse(text);
    return typeof v === "object" && v !== null && v.t === "connected" ? v : null;
  } catch {
    return null;
  }
}
function connected(ws) {
  return ws.events.some((e) => e.op === "text" && connectedMessage(String(e.data)) !== null);
}
/** The connected message as the default configuration sends it for a MUD on loopback. */
const CONNECTED_LOOPBACK = '{"t":"connected","address":"127.0.0.1"}';
async function openWs(port, target, o = {}) {
  const ws = await connectRaw({ port, path: `/ws?target=${target}`, ...o });
  if (ws.status !== 101) throw new Error(`handshake answered ${ws.status}: ${ws.body.trim()}`);
  return ws;
}
async function openConnected(port, target, o = {}) {
  const ws = await openWs(port, target, o);
  const ok = await ws.until(() => connected(ws) || ws.closeFrame, 10000);
  if (!ok || !connected(ws)) {
    throw new Error(`no connected message (close ${JSON.stringify(ws.closeFrame)})`);
  }
  return ws;
}
async function closeAndWait(ws) {
  ws.close(1000);
  await Promise.race([ws.ended, sleep(3000)]);
  ws.destroy();
}
const fmtClose = (c) => (c ? `${c.code} "${c.reason}"` : "none");
/** The close the socket ended with, or null when nothing came within `ms`. */
const endOf = (ws, ms) => Promise.race([ws.ended, limit(ms)]);

let P1, P2, P3, P4, P5, P6, P7, P8, P9, P10, mud, ports, blackhole, staticDir, recordDir;
// P5 exists for the host name that does not resolve: a lookup's time depends
// on the machine's resolver, so it gets a connect_timeout well above what a
// lookup normally takes, and is the only target on it.
const P5_CONNECT_TIMEOUT_S = 10;

test("handshake with the subprotocol: 101, webmush.wire.1 selected, no compression", async (t) => {
  const ws = await connectRaw({
    port: P1.port,
    path: "/ws?target=hold",
    headers: { "Sec-WebSocket-Extensions": "permessage-deflate; client_max_window_bits" },
  });
  const proto = ws.headers["sec-websocket-protocol"];
  const ext = ws.headers["sec-websocket-extensions"];
  t.eq("HTTP status", ws.status, 101);
  t.eq("Sec-WebSocket-Accept is the key's digest", ws.acceptOk, true);
  t.eq("selected subprotocol", proto, "webmush.wire.1");
  t.eq("Sec-WebSocket-Extensions (compression is not accepted)", ext, undefined);
  if (ws.status === 101) await closeAndWait(ws);
  return `status ${ws.status}, accept ${ws.acceptOk}, protocol ${proto}, extensions ${ext}`;
});

test("handshake without the subprotocol is refused", async (t) => {
  const none = await connectRaw({ port: P1.port, path: "/ws?target=hold", protocols: [] });
  const other = await connectRaw({
    port: P1.port,
    path: "/ws?target=hold",
    protocols: ["webmush.wire.2"],
  });
  none.destroy();
  other.destroy();
  t.eq("HTTP status with no subprotocol offered", none.status, 400);
  t.eq("HTTP status with only webmush.wire.2 offered", other.status, 400);
  return `none offered: ${none.status}; only webmush.wire.2: ${other.status}`;
});

test("origins: allowed, foreign, missing, and the default list", async (t) => {
  const obs = [];
  const tryOrigin = async (name, port, origin, want) => {
    const ws = await connectRaw({ port, path: "/ws?target=hold", origin });
    obs.push(`${port === P1.port ? "P1" : "P2"} ${origin ?? "(none)"}: ${ws.status}`);
    t.eq(`${name}: HTTP status`, ws.status, want);
    if (ws.status === 101) await closeAndWait(ws);
    else ws.destroy();
  };
  await tryOrigin("listed origin", P1.port, "http://allowed.example", 101);
  await tryOrigin("listed origin in other case", P1.port, "http://ALLOWED.example", 101);
  await tryOrigin("foreign origin", P1.port, "http://evil.example", 403);
  await tryOrigin('origin "null"', P1.port, "null", 403);
  await tryOrigin("no origin, allow_no_origin on", P1.port, undefined, 101);
  await tryOrigin("no origin, default", P2.port, undefined, 403);
  await tryOrigin("default list, 127.0.0.1", P2.port, `http://127.0.0.1:${P2.port}`, 101);
  await tryOrigin("default list, localhost", P2.port, `http://localhost:${P2.port}`, 101);
  await tryOrigin("default list, foreign", P2.port, "http://allowed.example", 403);
  return obs.join("; ");
});

test('unknown target: 4001 "unknown target", no connected message', async (t) => {
  const obs = [];
  for (
    const p of ["/ws?target=nope", "/ws", "/ws?target=bad%20name", "/ws?target=" + "x".repeat(65)]
  ) {
    const ws = await connectRaw({ port: P1.port, path: p });
    const end = await endOf(ws, 5000);
    obs.push(`${p.slice(0, 24)}: ${ws.status} ${fmtClose(end)}`);
    const label = p.slice(0, 24);
    t.eq(`${label}: HTTP status`, ws.status, 101);
    t.close(`${label}: close`, end, 4001, "unknown target");
    t.eq(`${label}: a connected message arrived`, connected(ws), false);
    ws.destroy();
  }
  return obs.join("; ");
});

for (
  const [target, word] of [["refused", "refused"], ["slow", "timed out"], [
    "nohost",
    "no such host",
  ]]
) {
  test(`connect failure: target ${target} closes 4002 "${word}"`, async (t) => {
    if (target === "slow" && !blackhole.full) {
      t.ok(
        "the stopped listener's queue is full",
        false,
        "full",
        `not full after ${blackhole.fillers} sockets`,
      );
      return "";
    }
    const t0 = runNow();
    const ws = await openWs(target === "nohost" ? P5.port : P1.port, target);
    const end = await endOf(ws, 15000);
    const ms = Math.round(runNow() - t0);
    ws.destroy();
    t.eq("a connected message arrived", connected(ws), false);
    if (target === "nohost") {
      // A lookup that fails is "no such host"; a lookup that is still going
      // when connect_timeout ends is "timed out" and takes that whole time.
      // Both are what the wire rules give, and which one happened depends on
      // the machine's resolver; the case says which.
      const noHost = end?.code === 4002 && end.reason === "no such host";
      const timedOut = end?.code === 4002 && end.reason === "timed out" &&
        ms >= P5_CONNECT_TIMEOUT_S * 1000 - 100;
      t.ok(
        'closes 4002 "no such host", or 4002 "timed out" after the whole connect_timeout',
        noHost || timedOut,
        `4002 "no such host", or 4002 "timed out" at >= ${P5_CONNECT_TIMEOUT_S * 1000 - 100} ms`,
        `${fmtClose(end)} at ${ms} ms`,
      );
      if (timedOut) {
        t.note(
          `the lookup did not fail within ${P5_CONNECT_TIMEOUT_S} s on this machine, so the "no such host" word was not exercised`,
        );
      }
    } else {
      t.close("close", end, 4002, word);
      if (target === "slow") {
        t.ok("took the connect_timeout (1 s)", ms >= 900, ">= 900 ms", `${ms} ms`);
      }
    }
    return `${fmtClose(end)} after ${ms} ms, connected message: ${connected(ws)}`;
  }, { timing: true });
}

test("connected arrives before any data (MUD writes on accept)", async (t) => {
  const ws = await openWs(P1.port, "greet");
  t.eq("the connection ended within 15 s", await ws.until(() => ws.closeFrame, 15000), true);
  const first = ws.events[0];
  const firstData = ws.events.findIndex((e) => e.op === "binary");
  t.eq("first event is a text frame", first?.op, "text");
  t.eq(
    "first event is the connected message, with the fake MUD's address",
    first ? String(first.data) : undefined,
    CONNECTED_LOOPBACK,
  );
  t.ok("data follows it", firstData > 0, "index of the first data event > 0", `${firstData}`);
  ws.destroy();
  return `first event ${first?.op} ${
    first ? String(first.data).slice(0, 30) : ""
  }, first data at event ${firstData}`;
});

test('send_mud_address = false: the connected message is exactly {"t":"connected"}', async (t) => {
  const ws = await openConnected(P9.port, "greet");
  const first = ws.events[0];
  await closeAndWait(ws);
  t.eq("first event is a text frame", first?.op, "text");
  t.eq("first event", first ? String(first.data) : undefined, '{"t":"connected"}');
  return `first event ${first?.op} ${first ? String(first.data) : ""}`;
});

test("a target at a private address is warned of once in the log while the setting is on", async (t) => {
  const warnings = (proc, target) =>
    proc.log.split("\n").filter((l) =>
      l.startsWith(`warning: target "${target}" is at a private address (127.0.0.1)`)
    );
  // Each target of P1 is a literal loopback address, warned of at start;
  // the connections made since then add no second line.
  const p1 = warnings(P1, "greet");
  t.eq("warnings for greet on p1 (setting on)", p1.length, 1);
  t.ok(
    "the warning names the setting that stops it",
    p1[0]?.includes("clients are told") && p1[0]?.includes("send_mud_address = false"),
    "says clients are told it and names send_mud_address = false",
    p1[0] ?? "none",
  );
  t.eq("warnings on p9 (setting off)", P9.log.includes("warning: target"), false);
  return `p1: ${p1[0] ?? "none"}; p9 warnings: ${P9.log.includes("warning: target")}`;
});

test("data both ways in 1-byte pieces (client 1-byte messages; MUD 1-byte segments)", async (t) => {
  const ws = await openConnected(P1.port, "echo");
  const sent = pattern(1000, 5);
  for (let i = 0; i < sent.length; i++) ws.sendBinary(sent.subarray(i, i + 1));
  t.eq(
    "echo complete within 20 s",
    await ws.until(() => ws.binary().length >= sent.length, 20000),
    true,
  );
  const echoed = ws.binary();
  await closeAndWait(ws);
  const d = await openConnected(P1.port, "drip");
  t.eq(
    "drip complete within 20 s",
    await d.until(() => d.binary().length >= DRIP_BYTES.length, 20000),
    true,
  );
  const dripped = d.binary();
  const frames = d.events.filter((e) => e.op === "binary").length;
  await closeAndWait(d);
  t.bytes("echoed bytes", echoed, sent);
  t.bytes("dripped bytes", dripped, DRIP_BYTES);
  return `echo ${echoed.length}/${sent.length} bytes exact ${
    echoed.equals(sent)
  }; drip ${dripped.length}/${DRIP_BYTES.length} bytes in ${frames} frames, exact ${
    dripped.equals(DRIP_BYTES)
  }`;
});

test("data both ways in 1 MiB pieces; proxy frames at most 16 KiB", async (t) => {
  const ws = await openConnected(P1.port, "echo");
  const sent = pattern(4 * 1048576, 9);
  for (let i = 0; i < 4; i++) ws.sendBinary(sent.subarray(i * 1048576, (i + 1) * 1048576));
  await ws.until(() => ws.binary().length >= sent.length || ws.closeFrame, 60000);
  const got = ws.binary();
  const maxFrame = ws.maxFrame;
  const close = ws.closeFrame;
  await closeAndWait(ws);
  t.bytes("echoed bytes", got, sent);
  t.ok("largest frame from the proxy", maxFrame <= 16384, "<= 16384 bytes", `${maxFrame} bytes`);
  t.eq("an early close", fmtClose(close), "none");
  return `${got.length}/${sent.length} bytes exact ${
    got.equals(sent)
  }, largest frame ${maxFrame}, early close ${fmtClose(close)}`;
});

test("a text frame from the client closes 1003", async (t) => {
  const before = connCount("hold");
  const ws = await openConnected(P1.port, "hold");
  ws.send(OP.text, Buffer.from("look"));
  const end = await endOf(ws, 10000);
  const rec = await newConn("hold", before);
  ws.destroy();
  t.ok("the MUD saw the connection", rec !== null, "a new connection", "none");
  // Whatever reached the MUD has arrived once it sees the connection end.
  await waitFor(() => rec?.fin || rec?.closed, LOG_WAIT_MS);
  const leaked = rec ? Buffer.concat(rec.received).length : 0;
  t.close("close", end, 1003);
  t.eq("bytes reaching the MUD", leaked, 0);
  return `${fmtClose(end)}; bytes reaching the MUD ${leaked}`;
});

test("a message over 1 MiB closes 1009 (one frame, and in fragments)", async (t) => {
  const obs = [];
  for (const how of ["one frame", "fragments"]) {
    const ws = await openConnected(P1.port, "hold");
    const big = pattern(1048577, 2);
    if (how === "one frame") ws.sendBinary(big);
    else {
      ws.send(OP.binary, big.subarray(0, 400000), false);
      ws.send(OP.cont, big.subarray(400000, 800000), false);
      ws.send(OP.cont, big.subarray(800000), true);
    }
    const end = await endOf(ws, 10000);
    obs.push(`${how}: ${fmtClose(end)}`);
    t.close(`${how}: close`, end, 1009);
    ws.destroy();
  }
  return obs.join("; ");
});

test('the MUD closing: 4000 "mud closed" after all its bytes', async (t) => {
  const ws = await openWs(P1.port, "greet");
  const end = await endOf(ws, 20000);
  const got = ws.binary();
  const closeIdx = ws.events.findIndex((e) => e.op === "close");
  const lastData = ws.events.findLastIndex((e) => e.op === "binary");
  ws.destroy();
  t.close("close", end, 4000, "mud closed");
  t.bytes("bytes received", got, PAYLOAD_GREET);
  t.ok(
    "the close comes after the last data",
    lastData < closeIdx,
    "last data event before the close event",
    `last data event ${lastData}, close event ${closeIdx}`,
  );
  return `${fmtClose(end)}; ${got.length}/${PAYLOAD_GREET.length} bytes exact ${
    got.equals(PAYLOAD_GREET)
  }, close after the last data ${lastData < closeIdx}`;
});

test('the MUD resetting: 4003 "mud error" after the bytes before it', async (t) => {
  const ws = await openWs(P1.port, "reset");
  const end = await endOf(ws, 10000);
  const got = ws.binary().toString("latin1");
  ws.destroy();
  t.close("close", end, 4003, "mud error");
  t.eq("data before the close", got, "bye");
  return `${fmtClose(end)}; data before it ${JSON.stringify(got)}`;
});

test("the client closing: proxy sends everything to the MUD, closes TCP, answers 1000", async (t) => {
  const before = connCount("hold");
  const ws = await openConnected(P1.port, "hold");
  const parts = [Buffer.from("one"), Buffer.from("two"), pattern(100000, 4)];
  for (const p of parts) ws.sendBinary(p);
  ws.close(1000);
  const end = await endOf(ws, 10000);
  const rec = await newConn("hold", before);
  const finOk = Boolean(await waitFor(() => rec?.fin, 15000));
  const got = rec ? Buffer.concat(rec.received) : Buffer.alloc(0);
  const want = Buffer.concat(parts);
  ws.destroy();
  t.close("the proxy's answer", end, 1000);
  t.bytes("bytes the MUD received", got, want);
  t.eq("the MUD saw the connection end (FIN) within 15 s", finOk, true);
  return `close answer ${fmtClose(end)}; MUD got ${got.length}/${want.length} bytes exact ${
    got.equals(want)
  }, then FIN ${finOk}`;
});

test("a client that stops reading for 10 s loses nothing; the MUD is held back meanwhile", async (t) => {
  const ws = await openConnected(P1.port, "blast");
  ws.sock.pause();
  await sleep(10000);
  const acceptedWhilePaused = mud.blast.accepted;
  const doneWhilePaused = mud.blast.done;
  ws.sock.resume();
  await ws.until(() => ws.binary().length >= BLAST_BYTES || ws.closeFrame, 90000);
  await Promise.race([ws.ended, sleep(5000)]);
  const got = ws.binary();
  const chunk = pattern(64 * 1024, 3);
  let exact = got.length === BLAST_BYTES;
  for (let p = 0; exact && p < got.length; p += chunk.length) {
    exact = got.subarray(p, p + chunk.length).equals(chunk);
  }
  const end = ws.closeFrame;
  ws.destroy();
  const mib = (n) => (n / 1048576).toFixed(1);
  t.ok(
    "all bytes arrived, in order",
    exact,
    `${mib(BLAST_BYTES)} MiB of the pattern`,
    `${mib(got.length)} MiB, exact ${exact}`,
  );
  t.eq("the MUD finished sending while the client was not reading", doneWhilePaused, false);
  t.ok(
    "the MUD's kernel took less than everything while the client was not reading",
    acceptedWhilePaused < BLAST_BYTES,
    `< ${BLAST_BYTES} bytes`,
    `${acceptedWhilePaused} bytes`,
  );
  t.close("close", end, 4000);
  return `while paused 10 s the MUD's kernel took ${mib(acceptedWhilePaused)} of ${
    mib(BLAST_BYTES)
  } MiB (finished: ${doneWhilePaused}); afterwards ${mib(got.length)} MiB exact ${exact}, then ${
    fmtClose(end)
  }`;
});

test("a MUD that stops reading holds the client back; nothing is lost", async (t) => {
  const before = connCount("stall");
  const ws = await openConnected(P1.port, "stall");
  const total = 32 * 1048576;
  const sent = pattern(1048576, 8);
  let flushed = 0;
  for (let i = 0; i < 32; i++) {
    ws.send(OP.binary, sent, true, (e) => !e && (flushed += sent.length));
  }
  await sleep(5000);
  const flushedWhileStalled = flushed;
  const rec = await newConn("stall", before);
  if (!rec) {
    t.ok("the MUD saw the connection", false, "a new connection", "none");
    ws.destroy();
    return "";
  }
  rec.resume();
  const t0 = runNow();
  while (Buffer.concat(rec.received).length < total && runNow() - t0 < 90000) await sleep(50);
  const got = Buffer.concat(rec.received);
  let exact = got.length === total;
  for (let p = 0; exact && p < total; p += sent.length) {
    exact = got.subarray(p, p + sent.length).equals(sent);
  }
  const close = ws.closeFrame;
  await closeAndWait(ws);
  const mib = (n) => (n / 1048576).toFixed(1);
  t.ok(
    "the MUD received everything, in order",
    exact,
    `${mib(total)} MiB of the pattern`,
    `${mib(got.length)} MiB, exact ${exact}`,
  );
  t.ok(
    "the client's kernel took less than everything while the MUD read nothing",
    flushedWhileStalled < total,
    `< ${total} bytes`,
    `${flushedWhileStalled} bytes`,
  );
  t.eq("an early close", fmtClose(close), "none");
  return `while the MUD read nothing for 5 s the client's kernel took ${
    mib(flushedWhileStalled)
  } of 32 MiB; afterwards the MUD got ${mib(got.length)} MiB exact ${exact}`;
});

test(
  "pings arrive at the configured interval (0.5 s) and answered pings keep it open",
  async (t) => {
    const ws = await openConnected(P3.port, "hold");
    await sleep(3500);
    const pings = ws.events.filter((e) => e.op === "ping").map((e) => e.t);
    const gaps = pings.slice(1).map((t, i) => Math.round(t - pings[i]));
    const sorted = [...gaps].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const open = !ws.closeFrame && ws.closedAt === null;
    await closeAndWait(ws);
    t.ok("pings in 3.5 s", pings.length >= 4, ">= 4", `${pings.length}`);
    t.ok(
      "median gap",
      median >= 400 && median <= 800,
      "400-800 ms",
      `${median} ms (gaps ${gaps.join(",")})`,
    );
    const stray = gaps.filter((g) => g < 250 || g > 2000);
    t.ok("every gap", stray.length === 0, "250-2000 ms", `outside: ${stray.join(",")} ms`);
    t.eq("still open after 3.5 s with ping_timeout 2 s", open, true);
    return `${pings.length} pings in 3.5 s, gaps ${
      gaps.join(",")
    } ms (median ${median}); still open after 3.5 s with ping_timeout 2 s: ${open}`;
  },
  { timing: true },
);

test('a client that does not answer pings is closed 4005 "ping timeout"', async (t) => {
  const ws = await openConnected(P3.port, "hold", { autoPong: false });
  const t0 = runNow();
  const end = await endOf(ws, 10000);
  const ms = Math.round(runNow() - t0);
  const pings = ws.events.filter((e) => e.op === "ping").length;
  ws.destroy();
  t.close("close", end, 4005, "ping timeout");
  t.ok(
    "time to the close (ping_timeout 2 s)",
    ms >= 1900 && ms <= 8000,
    "1900-8000 ms",
    `${ms} ms`,
  );
  return `${fmtClose(end)} after ${ms} ms (ping_timeout 2 s), ${pings} pings unanswered`;
}, { timing: true });

test("connection limits: 4004 per client and in all (X-Forwarded-For from a trusted proxy)", async (t) => {
  const xff = (ip) => ({
    headers: { "X-Forwarded-For": `6.6.6.6, ${ip}` },
    origin: `http://127.0.0.1:${P2.port}`,
  });
  const obs = [];
  // Other cases' connections must have left before the limits are counted.
  t.eq("P2 has no connections left from earlier cases", await idle(P2), true);
  const tryOne = async (ip) => {
    const ws = await openWs(P2.port, "hold", xff(ip));
    await ws.until(() => connected(ws) || ws.closeFrame, 10000);
    obs.push(`${ip}: ${connected(ws) ? "connected" : fmtClose(ws.closeFrame)}`);
    return ws;
  };
  const a1 = await tryOne("10.0.0.1");
  const a2 = await tryOne("10.0.0.1");
  const a3 = await tryOne("10.0.0.1"); // per client: 2
  const b1 = await tryOne("10.0.0.2"); // total now 3
  const c1 = await tryOne("10.0.0.3"); // total: 3
  const closing = logMark(P2);
  await closeAndWait(a1);
  // Its place is free once the proxy has logged its end.
  await logLinesSince(P2, closing, "client=10.0.0.1 code=1000");
  const a4 = await tryOne("10.0.0.1"); // a place is free again
  t.eq("second connection from 10.0.0.1 connected", connected(a2), true);
  t.close("third connection from 10.0.0.1", a3.closeFrame, 4004, "too many connections");
  t.eq("first connection from 10.0.0.2 connected", connected(b1), true);
  t.close("connection from 10.0.0.3 over the total", c1.closeFrame, 4004);
  t.eq("connection from 10.0.0.1 after one was closed connected", connected(a4), true);
  for (const w of [a2, a3, b1, c1, a4]) await closeAndWait(w);
  // An untrusted peer's X-Forwarded-For is ignored: P1 counts all of these as
  // 127.0.0.1, and its default per-client limit is 4.
  t.eq("P2 has no connections left", await idle(P2), true);
  t.eq("P1 has no connections left from earlier cases", await idle(P1), true);
  const many = [];
  for (let i = 0; i < 5; i++) {
    const ws = await openWs(P1.port, "hold", { headers: { "X-Forwarded-For": `10.1.0.${i}` } });
    await ws.until(() => connected(ws) || ws.closeFrame, 10000);
    many.push(ws);
  }
  const fifth = many[4].closeFrame;
  const firstFour = many.slice(0, 4).map(connected);
  for (const w of many) await closeAndWait(w);
  await idle(P1);
  obs.push(
    `untrusted X-Forwarded-For: four connected ${firstFour.every(Boolean)}, fifth ${
      fmtClose(fifth)
    }`,
  );
  t.eq("untrusted X-Forwarded-For: first four connected", firstFour.join(), "true,true,true,true");
  t.close("untrusted X-Forwarded-For: fifth connection", fifth, 4004);
  return obs.join("; ");
});

test("the isolation headers are on every response, errors included", async (t) => {
  const [found, missing] = await embeddedJs();
  if (missing) {
    t.ok("an embedded .js file to ask for", false, "a .js file", missing);
    return "";
  }
  const embedded = `/${found.rel}`;
  const obs = [];
  const check = (label, status, headers, wantStatus) => {
    const lacking = missingIsolation(headers);
    obs.push(`${label} ${status}${lacking.length ? " missing " + lacking.join(",") : ""}`);
    t.eq(`${label}: HTTP status`, status, wantStatus);
    t.eq(`${label}: isolation headers missing`, lacking.join(",") || "none", "none");
  };
  let r = await get(P1.port, "/targets");
  check("targets", r.status, r.headers, 200);
  r = await get(P1.port, "/no/such/file.js");
  check("404", r.status, r.headers, 404);
  r = await get(P1.port, "/../../etc/passwd");
  check("traversal", r.status, r.headers, 404);
  r = await get(P1.port, "/", {}, "POST");
  check("POST", r.status, r.headers, 405);
  r = await get(P1.port, "/ws?target=echo");
  check("ws without upgrade", r.status, r.headers, 400);
  r = await get(P1.port, embedded);
  check(`embedded file ${embedded}`, r.status, r.headers, 200);
  let ws = await connectRaw({
    port: P1.port,
    path: "/ws?target=echo",
    origin: "http://evil.example",
  });
  check("ws foreign origin", ws.status, ws.headers, 403);
  ws.destroy();
  ws = await connectRaw({ port: P1.port, path: "/ws?target=echo", protocols: [] });
  check("ws no subprotocol", ws.status, ws.headers, 400);
  ws.destroy();
  ws = await connectRaw({ port: P1.port, path: "/ws?target=hold" });
  check("ws upgrade", ws.status, ws.headers, 101);
  await closeAndWait(ws);
  r = await get(P4.port, "/missing.html");
  check("404 --static", r.status, r.headers, 404);
  r = await get(P4.port, "/sub/");
  check("--static index", r.status, r.headers, 200);
  r = await get(P4.port, "/");
  check("--static root (a redirect)", r.status, r.headers, 307);
  r = await get(P1.port, "/");
  check("embedded root (a redirect)", r.status, r.headers, 307);
  return obs.join("; ");
});

test('the target closing at once: connected, then 4000 "mud closed", no data', async (t) => {
  const ws = await openWs(P1.port, "shut");
  const end = await endOf(ws, 10000);
  const first = ws.events[0];
  const data = ws.binary().length;
  ws.destroy();
  t.close("close", end, 4000, "mud closed");
  t.eq("data bytes", data, 0);
  t.eq("first event is a text frame", first?.op, "text");
  t.eq(
    "first event is the connected message",
    first ? String(first.data) : undefined,
    CONNECTED_LOOPBACK,
  );
  return `${fmtClose(end)}; first event ${first?.op}; data bytes ${data}`;
});

/** Where a proxy's log ends now: lines written after this belong to what happens next. */
const logMark = (proc) => proc.log.length;
/** How long a log line may take to arrive after what it reports (running time). */
const LOG_WAIT_MS = 10000;
/**
 * The whole log lines of a proxy written after `mark` that mention `marker`,
 * once one of them satisfies `want` (any line, by default), or what there is
 * after LOG_WAIT_MS. A busy machine may deliver a line late; nothing here
 * assumes how late.
 */
async function logLinesSince(proc, mark, marker, want = () => true) {
  const lines = () =>
    proc.log.slice(mark).split("\n").slice(0, -1).filter((l) => l.includes(marker));
  await waitFor(() => lines().some(want), LOG_WAIT_MS);
  return lines();
}
/**
 * Waits until every connection the proxy logged as open has its close line,
 * so that the next step's limits start from no connections (a client's close
 * reaches the proxy, and frees its place, a little after the client sees it).
 */
async function idle(proc) {
  const count = (re) => proc.log.split("\n").filter((l) => re.test(l)).length;
  const settled = () => count(/^\[\d+\] close target=/) >= count(/^\[\d+\] open target=/);
  return Boolean(await waitFor(settled, LOG_WAIT_MS));
}
/** The fake MUD's newest connection to `name` once there are more than `before`. */
async function newConn(name, before) {
  const list = () => mud.conns.filter((c) => c.name === name);
  await waitFor(() => list().length > before, LOG_WAIT_MS);
  const all = list();
  return all.length > before ? all.at(-1) : null;
}
const connCount = (name) => mud.conns.filter((c) => c.name === name).length;

test("every refusal says why in the operator's log, and the log holds nothing typed", async (t) => {
  const obs = [];
  // The log lines checked are only those written since just before the step:
  // another case that was refused the same way must not satisfy this one.
  const logged = async (label, proc, mark, marker, pattern) => {
    const lines = await logLinesSince(proc, mark, marker, (l) => pattern.test(l));
    const hit = lines.some((l) => pattern.test(l));
    obs.push(`${label}: ${hit ? "logged" : "NOT LOGGED"}`);
    t.ok(
      `${label}: the log says why`,
      hit,
      `a line since the request matching ${pattern} (containing ${JSON.stringify(marker)})`,
      `${lines.length} such lines: ${JSON.stringify(lines)}`,
    );
  };

  // A foreign origin: HTTP 403, and the line names the origin and the setting.
  let mark = logMark(P1);
  let ws = await connectRaw({
    port: P1.port,
    path: "/ws?target=hold",
    origin: "http://evil-log.example",
  });
  t.eq("foreign origin: HTTP status", ws.status, 403);
  ws.destroy();
  await logged(
    "foreign origin",
    P1,
    mark,
    "evil-log.example",
    /refused client=127\.0\.0\.1 http=403 why=origin "http:\/\/evil-log\.example" is not in allowed_origins/,
  );

  // No Origin at all, where that is not allowed.
  mark = logMark(P2);
  ws = await connectRaw({ port: P2.port, path: "/ws?target=hold" });
  t.eq("missing origin: HTTP status", ws.status, 403);
  ws.destroy();
  await logged(
    "missing origin",
    P2,
    mark,
    "no Origin header",
    /refused client=127\.0\.0\.1 http=403 why=the request has no Origin header/,
  );

  // Not offering the subprotocol, and not an upgrade at all.
  mark = logMark(P1);
  ws = await connectRaw({ port: P1.port, path: "/ws?target=hold", protocols: [] });
  t.eq("no subprotocol: HTTP status", ws.status, 400);
  ws.destroy();
  await logged(
    "no subprotocol",
    P1,
    mark,
    "did not offer",
    /http=400 why=the client did not offer the webmush\.wire\.1 subprotocol/,
  );
  mark = logMark(P1);
  const plain = await get(P1.port, "/ws?target=hold");
  t.eq("plain GET of the socket address: HTTP status", plain.status, 400);
  await logged(
    "plain GET of the socket address",
    P1,
    mark,
    "not a WebSocket",
    /http=400 why=not a WebSocket upgrade request/,
  );

  // An unknown name, and a malformed one: close 4001.
  for (
    const [name, path, pattern] of [
      [
        "unknown target",
        "/ws?target=nope-log",
        /refused: target "nope-log" is not in the configuration/,
      ],
      ["no target", "/ws", /refused: the request names no valid target/],
    ]
  ) {
    mark = logMark(P1);
    ws = await connectRaw({ port: P1.port, path });
    const end = await endOf(ws, 5000);
    t.close(`${name}: close`, end, 4001, "unknown target");
    ws.destroy();
    await logged(name, P1, mark, "refused:", pattern);
  }

  // The limits: the line says which one.
  const xff = (ip) => ({
    headers: { "X-Forwarded-For": ip },
    origin: `http://127.0.0.1:${P2.port}`,
  });
  const held = [];
  t.eq("P2 has no connections left from earlier cases", await idle(P2), true);
  const hold = async (ip) => {
    const w = await openWs(P2.port, "hold", xff(ip));
    await w.until(() => connected(w) || w.closeFrame, 10000);
    t.eq(`holding a connection for ${ip}: connected`, connected(w), true);
    held.push(w);
  };
  const refusedFor = async (label, ip, pattern) => {
    const m = logMark(P2);
    const w = await openWs(P2.port, "hold", xff(ip));
    await w.until(() => w.closeFrame, 10000);
    t.close(`${label}: close`, w.closeFrame, 4004, "too many connections");
    w.destroy();
    await logged(label, P2, m, `from ${ip}`, pattern);
  };
  await hold("10.2.0.1");
  await hold("10.2.0.1");
  await refusedFor(
    "per-client limit",
    "10.2.0.1",
    /too many connections from 10\.2\.0\.1: the limit of 2 connections from one client address is reached/,
  );
  await hold("10.2.0.2");
  await refusedFor(
    "total limit",
    "10.2.0.3",
    /too many connections from 10\.2\.0\.3: the limit of 3 connections in all is reached/,
  );
  for (const w of held) await closeAndWait(w);
  await idle(P2);

  // The target refusing, not resolving, closing at once; and a player's text.
  // The name that does not resolve is on P5 (see there): "no such host", or
  // "timed out" if the lookup outlasts its connect_timeout; the log must say
  // the same word the client was sent.
  for (
    const [proc, target, words] of [[P1, "refused", ["refused"]], [P5, "nohost", [
      "no such host",
      "timed out",
    ]]]
  ) {
    const m = logMark(proc);
    const w = await openWs(proc.port, target);
    const end = await endOf(w, 15000 + (target === "nohost" ? P5_CONNECT_TIMEOUT_S * 1000 : 0));
    const word = end?.reason;
    t.ok(
      `target ${target}: close`,
      end?.code === 4002 && words.includes(word),
      `4002 ${words.map((x) => `"${x}"`).join(" or ")}`,
      fmtClose(end),
    );
    w.destroy();
    if (target === "nohost" && word === "timed out") {
      t.note("the lookup of the unresolvable name outlasted connect_timeout on this machine");
    }
    await logged(
      `target ${target}`,
      proc,
      m,
      `could not connect to target="${target}"`,
      new RegExp(`could not connect to target="${target}" \\(${word ?? words[0]}\\)`),
    );
  }
  const markShut = logMark(P1);
  const shut = await openWs(P1.port, "shut");
  await endOf(shut, 10000);
  shut.destroy();
  await logged(
    "target closing at once",
    P1,
    markShut,
    'target="shut"',
    /close target="shut" client=127\.0\.0\.1 code=4000 client->mud=0 mud->client=0 seconds=\S+ why="the target closed the connection without sending anything"/,
  );
  const h = await openConnected(P1.port, "hold");
  h.sendBinary(Buffer.from("PLAYER-SECRET-log-check\r\n"));
  await closeAndWait(h);
  await idle(P1);
  const leaked = [P1, P2, P5].some((p) => p.log.includes("PLAYER-SECRET"));
  obs.push(`player text in the logs: ${leaked}`);
  t.eq("player text in the logs", leaked, false);
  return obs.join("; ");
});

test("targets: names and titles as JSON, no addresses", async (t) => {
  const r = await get(P1.port, "/targets");
  const body = r.body.toString("utf8");
  let list;
  try {
    list = JSON.parse(body);
  } catch {
    list = null;
  }
  const names = Array.isArray(list) ? list.map((x) => x.name) : [];
  const echo = list?.find((x) => x.name === "echo");
  const leaks = [String(ports.echo), "127.0.0.1", "invalid"].filter((s) => body.includes(s));
  t.eq("HTTP status", r.status, 200);
  t.eq("content type", r.headers["content-type"], "application/json");
  t.eq("the body is a list", Array.isArray(list), true);
  t.eq(
    "every entry has exactly name and title",
    Array.isArray(list) && list.every((x) => Object.keys(x).sort().join() === "name,title"),
    true,
  );
  t.eq("names are sorted", names.join(), [...names].sort().join());
  t.eq("echo's title", echo?.title, "Echo");
  t.eq("hold's title (defaults to the name)", list?.find((x) => x.name === "hold")?.title, "hold");
  t.eq("addresses in the body", leaks.join(",") || "none", "none");
  const other = await get(P5.port, "/targets");
  const otherBody = other.body.toString("utf8");
  t.eq("the unresolvable name's address in its proxy's body", otherBody.includes("invalid"), false);
  t.eq("its proxy lists the name", otherBody.includes('"nohost"'), true);
  return `${r.status} ${r.headers["content-type"]}; ${list?.length} targets ${
    names.join(",")
  }; echo title ${echo?.title}; leaked ${leaks.join(",") || "nothing"}`;
});

/** A GET of `client` (or `targets`) parsed: status, headers, body text and JSON (null if not JSON). */
async function getJson(port, p) {
  const r = await get(port, p);
  const text = r.body.toString("utf8");
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // reported by the caller's checks
  }
  return { ...r, text, json };
}
/** The address parts of a proxy's targets that appear in a body; "none" when none. */
function leaked(body, parts) {
  return parts.filter((s) => body.includes(s)).join(",") || "none";
}
/** The checks every `client` reply gets: status, type, never cached, isolation headers. */
function clientReplyChecks(t, r) {
  t.eq("HTTP status", r.status, 200);
  t.eq("content type", r.headers["content-type"], "application/json");
  t.eq("cache control", r.headers["cache-control"], "no-store");
  t.eq("isolation headers missing", missingIsolation(r.headers).join(",") || "none", "none");
}

test("client: many mode, nulls and empty lists, when there is no [client] section", async (t) => {
  const r = await getJson(P1.port, "/client");
  clientReplyChecks(t, r);
  t.eq(
    "body",
    r.text,
    '{"mode":"many","target":null,"world":null,"title":null,"knownSites":[],"skipPlugins":[],' +
      '"webAccess":[],"maskTypingDefault":false}',
  );
  t.eq("addresses in the body", leaked(r.text, ["127.0.0.1", String(ports.echo)]), "none");
  return `${r.status} ${r.headers["content-type"]} ${r.headers["cache-control"]}: ${r.text}`;
});

test("client: single mode, the section as JSON, title from the target, no address", async (t) => {
  const r = await getJson(P6.port, "/client");
  clientReplyChecks(t, r);
  t.eq(
    "body",
    r.text,
    '{"mode":"single","target":"hold","world":"worlds\\\\Hold.mcl","title":"Hold MUD",' +
      '"knownSites":["hold.example.org","10.9.8.7"],"skipPlugins":["Automatic_Backup.xml"],' +
      '"webAccess":["https://raw.githubusercontent.com/owner/repo/","https://api.example.org:8443/v1/"],' +
      '"maskTypingDefault":true}',
  );
  t.eq("the world as the page reads it", r.json?.world, "worlds\\Hold.mcl");
  t.eq(
    "addresses in the body",
    leaked(r.text, ["127.0.0.1", String(ports.hold), String(ports.greet)]),
    "none",
  );
  const notes = P6.log.split("\n").filter((l) => l.startsWith("note: [client]"));
  t.eq("start-up notes about the other targets", notes.length, 1);
  t.ok(
    "the note names the target not offered",
    notes[0]?.includes("(greet)"),
    'a note naming "(greet)"',
    JSON.stringify(notes),
  );
  return `${r.status}: ${r.text}; note: ${notes[0] ?? "none"}`;
});

test("targets in single mode lists only the configured target", async (t) => {
  const r = await getJson(P6.port, "/targets");
  t.eq("HTTP status", r.status, 200);
  t.eq("body", r.text, '[{"name":"hold","title":"Hold MUD"}]');
  return `${r.status}: ${r.text}`;
});

test("single mode: another configured target is refused as an unknown one, and the log says why", async (t) => {
  const obs = [];
  const mark = logMark(P6);
  for (const target of ["greet", "nope"]) {
    const ws = await connectRaw({ port: P6.port, path: `/ws?target=${target}` });
    const end = await endOf(ws, 5000);
    obs.push(`${target}: ${ws.status} ${fmtClose(end)}`);
    t.eq(`${target}: HTTP status`, ws.status, 101);
    t.close(`${target}: close`, end, 4001, "unknown target");
    t.eq(`${target}: a connected message arrived`, connected(ws), false);
    t.eq(`${target}: data bytes`, ws.binary().length, 0);
    ws.destroy();
  }
  const refusal = await logLinesSince(
    P6,
    mark,
    'target "greet" is not offered',
    (l) => l.includes('configured for one MUD, target "hold"'),
  );
  t.ok(
    "the refusal line says the client is configured for one MUD",
    refusal.some((l) => l.includes('configured for one MUD, target "hold"')),
    'a line with "configured for one MUD, target \\"hold\\""',
    JSON.stringify(refusal),
  );
  const closeLine = (await logLinesSince(P6, mark, 'close target="greet"'))[0];
  t.ok(
    "the close line has code 4001 and says why",
    /code=4001 .*why="the proxy is configured for one MUD and this target is not it"/.test(
      closeLine ?? "",
    ),
    "code=4001 and the single-mode reason",
    show(closeLine),
  );
  const ws = await openConnected(P6.port, "hold");
  obs.push("hold: connected");
  t.eq("the configured target connects", connected(ws), true);
  await closeAndWait(ws);
  return obs.join("; ") + `; log: ${refusal[0] ?? "none"}`;
});

test("the example configuration starts, and serves its [client] section", async (t) => {
  const r = await getJson(P7.port, "/client");
  clientReplyChecks(t, r);
  t.eq(
    "body",
    r.text,
    '{"mode":"single","target":"mud","world":"worlds\\\\Example MUD.mcl",' +
      '"title":"Example MUD","knownSites":["mud.example.org"],"skipPlugins":[],' +
      '"webAccess":[],"maskTypingDefault":false}',
  );
  t.eq("address in the body", leaked(r.text, ["mud.example.org:4000", "4000"]), "none");
  const targets = await getJson(P7.port, "/targets");
  t.eq("targets", targets.text, '[{"name":"mud","title":"Example MUD"}]');
  t.eq("start-up notes", P7.log.includes("note: [client]"), false);
  return `${r.status}: ${r.text}; targets ${targets.text}`;
});

test("a [client] section the proxy cannot use stops it at start with the reason", async (t) => {
  const obs = [];
  const bad = [
    [
      'mode = "single"\ntarget = "greet"\nworld = "worlds\\\\a.mcl"',
      'client.target: "greet" is not one of the configured targets (the configured targets are hold)',
    ],
    [
      'mode = "single"\ntarget = "hold"\nworld = "C:\\\\worlds\\\\a.mcl"',
      "names a drive",
    ],
    ['mode = "single"\ntarget = "hold"', "client.world: required"],
    ['world = "a.mcl"', 'client.world: only used when mode = "single"'],
  ];
  for (const [i, [section, want]] of bad.entries()) {
    const cfg = path.join(TMP, `bad-client-${i}.toml`);
    writeFileSync(
      cfg,
      `listen = "127.0.0.1:0"\n[targets.hold]\naddress = "127.0.0.1:${ports.hold}"\n` +
        `[client]\n${section}\n`,
    );
    const child = spawn(process.execPath, watched([BIN, "--config", cfg]), {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const exit = await Promise.race([
      new Promise((r) => child.on("exit", (code) => r({ code }))),
      limit(10000),
    ]);
    if (!exit) child.kill("SIGKILL");
    obs.push(`${i}: exit ${exit?.code} ${err.trim().slice(0, 120)}`);
    t.eq(`case ${i}: exit code`, exit?.code, 2);
    t.ok(
      `case ${i}: the message`,
      err.includes(want),
      `stderr containing ${show(want)}`,
      show(err),
    );
  }
  return obs.join("; ");
});

const CSP_EMPTY = "connect-src 'self'";
const CSP_LISTED = "connect-src 'self' https://example.org/ https://api.example.org:8443/v1/ " +
  "http://127.0.0.1:8741";
const CSP_SINGLE = "connect-src 'self' https://raw.githubusercontent.com/owner/repo/ " +
  "https://api.example.org:8443/v1/";

test("the content security policy is exact on every response: empty list, and a list", async (t) => {
  const [found, missing] = await embeddedJs();
  if (missing) {
    t.ok("an embedded .js file to ask for", false, "a .js file", missing);
    return "";
  }
  const obs = [];
  const check = (label, r, status, want) => {
    const h = r.headers["content-security-policy"];
    obs.push(`${label} ${r.status}`);
    t.eq(`${label}: HTTP status`, r.status, status);
    t.eq(`${label}: Content-Security-Policy`, h, want);
  };
  const each = async (name, p, want, file, extra) => {
    check(`${name} embedded file`, await get(p.port, `/${file}`), 200, want);
    check(`${name} client`, await get(p.port, "/client"), 200, want);
    check(`${name} targets`, await get(p.port, "/targets"), 200, want);
    check(`${name} 404`, await get(p.port, "/no/such/file.js"), 404, want);
    check(`${name} POST`, await get(p.port, "/", {}, "POST"), 405, want);
    check(`${name} root redirect`, await get(p.port, "/"), 307, want);
    check(`${name} ws without upgrade`, await get(p.port, "/ws?target=hold"), 400, want);
    const ws = await connectRaw({
      port: p.port,
      path: "/ws?target=hold",
      origin: "http://evil.example",
    });
    check(`${name} ws foreign origin`, ws, 403, want);
    ws.destroy();
    await extra?.();
  };
  await each("empty list:", P1, CSP_EMPTY, found.rel);
  await each("single mode with a list:", P6, CSP_SINGLE, found.rel);
  await each("list and dev_connect_src:", P10, CSP_LISTED, found.rel);
  check("--static file", await get(P4.port, "/vm.wasm"), 200, CSP_EMPTY);
  check("--static 404", await get(P4.port, "/missing.html"), 404, CSP_EMPTY);
  const ws = await connectRaw({ port: P10.port, path: "/ws?target=hold" });
  check("ws upgrade", ws, 101, CSP_LISTED);
  await closeAndWait(ws);
  const policy = await get(P1.port, "/targets");
  t.eq(
    "only connect-src is set",
    policy.headers["content-security-policy"].split(";").length,
    1,
  );
  return obs.join("; ");
});

test("client: webAccess is the normalised list in both modes, and never holds dev_connect_src", async (t) => {
  const many = await getJson(P10.port, "/client");
  clientReplyChecks(t, many);
  t.eq("many mode", many.json?.mode, "many");
  t.eq(
    "many mode: webAccess list",
    JSON.stringify(many.json?.webAccess),
    '["https://example.org/","https://api.example.org:8443/v1/"]',
  );
  t.eq("many mode: no dev origin in the body", many.text.includes("8741"), false);
  const empty = await getJson(P1.port, "/client");
  t.eq("many mode with no list: webAccess", JSON.stringify(empty.json?.webAccess), "[]");
  const single = await getJson(P6.port, "/client");
  t.eq("single mode", single.json?.mode, "single");
  t.eq(
    "single mode: webAccess, lower-cased and without the duplicate",
    JSON.stringify(single.json?.webAccess),
    '["https://raw.githubusercontent.com/owner/repo/","https://api.example.org:8443/v1/"]',
  );
  return `${many.text}; ${single.text}`;
});

test("a web_access or dev_connect_src entry the proxy cannot use stops it at start with the reason", async (t) => {
  const obs = [];
  const bad = [
    ['web_access = ["http://example.org/"]', 'web_access: "http://example.org/" does not start with https://'],
    ['web_access = ["https://127.0.0.1/"]', "is an IP address, not a host name"],
    ['web_access = ["https://localhost/x"]', "is localhost"],
    ['web_access = ["https://user@example.org/"]', "has credentials"],
    ['web_access = ["https://example.org/?q=1"]', "has a query"],
    ['web_access = ["https://example.org/#f"]', "has a fragment"],
    ['web_access = ["https://example.org/a,b"]', "has a comma or semicolon"],
    ['dev_connect_src = ["http://example.org:80"]', "dev_connect_src: \"http://example.org:80\" is not a loopback origin"],
  ];
  for (const [i, [line, want]] of bad.entries()) {
    const cfg = path.join(TMP, `bad-web-access-${i}.toml`);
    writeFileSync(cfg, `listen = "127.0.0.1:0"\n${line}\n`);
    const child = spawn(process.execPath, watched([BIN, "--config", cfg]), {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const exit = await Promise.race([
      new Promise((r) => child.on("exit", (code) => r({ code }))),
      limit(10000),
    ]);
    if (!exit) child.kill("SIGKILL");
    obs.push(`${i}: exit ${exit?.code} ${err.trim().slice(0, 120)}`);
    t.eq(`case ${i}: exit code`, exit?.code, 2);
    t.ok(
      `case ${i}: the message`,
      err.includes(want),
      `stderr containing ${show(want)}`,
      show(err),
    );
  }
  return obs.join("; ");
});

test("client files: content types, cache lifetimes, ETag, embedded and --static", async (t) => {
  const [found, missing] = await embeddedJs();
  if (missing) {
    t.ok("an embedded .js file to ask for", false, "a .js file", missing);
    return "";
  }
  const embedded = `/${found.rel}`;
  const obs = [];
  const want = async (port, p, type, cache, headers = {}, status = 200) => {
    const r = await get(port, p, headers);
    const which = `${port === P1.port ? "embedded" : "static"} ${p}`;
    obs.push(
      `${which}: ${r.status} ${r.headers["content-type"] ?? ""} ${r.headers["cache-control"]}`,
    );
    t.eq(`${which}: HTTP status`, r.status, status);
    if (type !== null) t.eq(`${which}: content type`, r.headers["content-type"], type);
    t.eq(`${which}: cache control`, r.headers["cache-control"], cache);
    return r;
  };
  const js = await want(P1.port, embedded, "text/javascript; charset=utf-8", "no-cache");
  const etag = js.headers.etag;
  const again = await want(P1.port, embedded, null, "no-cache", { "If-None-Match": etag }, 304);
  t.eq("the embedded file has an ETag", Boolean(etag), true);
  t.eq("304 body length", again.body.length, 0);
  await want(P4.port, "/vm.wasm", "application/wasm", "no-cache");
  await want(P4.port, "/app.3f9a01c2.mjs", "text/javascript; charset=utf-8", "no-cache");
  await want(P4.port, "/sub/", "text/html; charset=utf-8", "no-cache");
  return obs.join("; ") + `; ETag ${etag}`;
});

test("the root and /ui lead to the client page: 307, relative, never cached, under a prefix too", async (t) => {
  const obs = [];
  for (const [label, port] of [["embedded", P1.port], ["--static", P4.port]]) {
    for (const [p, method] of [["/", "GET"], ["/", "HEAD"], ["/?x=1", "GET"], ["/ui", "GET"]]) {
      const r = await get(port, p, {}, method);
      const what = `${label} ${method} ${p}`;
      obs.push(`${what}: ${r.status} ${r.headers.location}`);
      t.eq(`${what}: HTTP status`, r.status, 307);
      t.eq(`${what}: Location`, r.headers.location, "ui/");
      t.eq(`${what}: cache control`, r.headers["cache-control"], "no-store");
      t.eq(
        `${what}: isolation headers missing`,
        missingIsolation(r.headers).join(",") || "none",
        "none",
      );
      t.eq(`${what}: nosniff`, r.headers["x-content-type-options"], "nosniff");
      if (method === "HEAD") t.eq(`${what}: body`, r.body.length, 0);
    }
    // Only those paths: anything else unknown is still not found.
    for (const p of ["/index.html", "/u", "/uix", "/x/"]) {
      const r = await get(port, p);
      const want = label === "--static" && p === "/index.html" ? 200 : 404;
      t.eq(`${label} ${p}: HTTP status`, r.status, want);
    }
  }
  // A front that mounts the relay under a prefix forwards /webmush/ as / and
  // /webmush/ui as /ui (proxy_pass with the trailing slash). The browser
  // resolves the relative Location against the address it asked for.
  for (const [asked, forwarded] of [["/webmush/", "/"], ["/webmush/ui", "/ui"]]) {
    const r = await get(P1.port, forwarded);
    const next = new URL(r.headers.location ?? "", `https://front.example${asked}`).pathname;
    obs.push(`${asked} (forwarded as ${forwarded}): to ${next}`);
    t.eq(`prefix ${asked}: the browser goes to`, next, "/webmush/ui/");
  }
  // The page itself: /ui/ names it already, and is not redirected.
  const page = await get(P1.port, "/ui/");
  const direct = await get(P1.port, "/ui/index.html");
  obs.push(`embedded /ui/: ${page.status}`);
  t.eq("embedded /ui/: HTTP status", page.status, direct.status);
  t.eq("embedded /ui/: the page", page.body.equals(direct.body), true);
  return obs.join("; ");
});

// Invented addresses (set aside for documentation) for the listen-on-the-network case.
const LAN_NAMES = { addresses: ["192.0.2.10", "198.51.100.7"], hostname: "Invented-Host.local" };

test("listening on 0.0.0.0 (LAN=1): the added page addresses are accepted, others refused", async (t) => {
  const port = P8.port;
  const obs = [];
  const cases = [
    [`http://192.0.2.10:${port}`, 101],
    [`http://198.51.100.7:${port}`, 101],
    [`http://invented-host.local:${port}`, 101],
    [`http://127.0.0.1:${port}`, 101],
    [`http://localhost:${port}`, 101],
    [`http://192.0.2.11:${port}`, 403],
    [`http://192.0.2.10:${port + 1}`, 403],
    [`https://192.0.2.10:${port}`, 403],
    [undefined, 403],
  ];
  for (const [origin, want] of cases) {
    const ws = await connectRaw({ port, path: "/ws?target=hold", origin });
    obs.push(`${origin ?? "(none)"}: ${ws.status}`);
    t.eq(`${origin ?? "no Origin"}: HTTP status`, ws.status, want);
    if (ws.status === 101) await closeAndWait(ws);
    else ws.destroy();
  }
  t.ok(
    "it said it listens on 0.0.0.0",
    P8.log.includes(`listening on http://0.0.0.0:${port}/`),
    "yes",
    "no",
  );
  return obs.join("; ");
});

test("a second visit: validators per representation (gzip and plain), 304 without a body", async (t) => {
  // The largest, so that a gzip copy exists.
  const [big] = await embeddedJs(true);
  if (!big || big.size < 4096) {
    t.ok(
      "a .js file of 4 KiB or more in the build output",
      false,
      "one",
      big ? `${big.size} bytes` : "none",
    );
    return "";
  }
  const url = `/${big.rel}`;
  const gz = { "Accept-Encoding": "gzip" };
  const first = await get(P1.port, url, gz);
  const plain = await get(P1.port, url);
  const eg = first.headers.etag;
  const ep = plain.headers.etag;
  const obs = [
    `first visit ${first.status} ${
      first.headers["content-encoding"]
    } ${eg}; plain ${plain.status} ${ep}`,
  ];
  t.eq("gzip request: HTTP status", first.status, 200);
  t.eq("gzip request: content encoding", first.headers["content-encoding"], "gzip");
  t.eq("gzip request: Vary", first.headers.vary, "accept-encoding");
  t.eq("plain request: HTTP status", plain.status, 200);
  t.eq("plain request: content encoding", plain.headers["content-encoding"], undefined);
  t.ok(
    "both representations have an ETag, and they differ",
    Boolean(eg) && Boolean(ep) && eg !== ep,
    "two different tags",
    `gzip ${eg}, plain ${ep}`,
  );
  const second = await get(P1.port, url, { ...gz, "If-None-Match": eg });
  obs.push(`revisit with its tag: ${second.status}, ${second.body.length} body bytes`);
  t.eq("revisit with its tag: HTTP status", second.status, 304);
  t.eq("revisit with its tag: body length", second.body.length, 0);
  t.eq("revisit with its tag: ETag", second.headers.etag, eg);
  t.eq("revisit with its tag: cache control", second.headers["cache-control"], "no-cache");
  t.eq(
    "revisit with its tag: isolation headers missing",
    missingIsolation(second.headers).join(",") || "none",
    "none",
  );
  // A tag from the other representation, or a stale one, brings the whole file.
  const crossed = await get(P1.port, url, { ...gz, "If-None-Match": ep });
  const stale = await get(P1.port, url, { ...gz, "If-None-Match": '"0000000000000000"' });
  const several = await get(P1.port, url, { ...gz, "If-None-Match": `"x", W/${eg}` });
  obs.push(
    `other representation's tag ${crossed.status}; stale tag ${stale.status}; list with a weak match ${several.status}`,
  );
  t.eq("the other representation's tag: HTTP status", crossed.status, 200);
  t.eq("a stale tag: HTTP status", stale.status, 200);
  t.eq("a list with a weak match: HTTP status", several.status, 304);
  const plainAgain = await get(P1.port, url, { "If-None-Match": ep });
  t.eq("plain revisit: HTTP status", plainAgain.status, 304);
  obs.push(`plain revisit ${plainAgain.status}`);
  return obs.join("; ");
});

test("--static files: a weak ETag, 304 while unchanged, the new file once changed", async (t) => {
  const file = path.join(staticDir, "changing.js");
  writeFileSync(file, "export const a = 1;\n");
  const first = await get(P4.port, "/changing.js");
  const tag = first.headers.etag;
  const same = await get(P4.port, "/changing.js", { "If-None-Match": tag });
  await sleep(20);
  writeFileSync(file, "export const a = 22222;\n");
  const changed = await get(P4.port, "/changing.js", { "If-None-Match": tag });
  t.eq("first: HTTP status", first.status, 200);
  t.ok(
    "first: a weak ETag of size and time",
    /^W\/"[0-9a-f]+-[0-9a-f]+"$/.test(tag ?? ""),
    'W/"hex-hex"',
    show(tag),
  );
  t.eq("unchanged: HTTP status", same.status, 304);
  t.eq("unchanged: body length", same.body.length, 0);
  t.eq("unchanged: cache control", same.headers["cache-control"], "no-cache");
  t.eq("changed: HTTP status", changed.status, 200);
  t.ok(
    "changed: a new ETag",
    changed.headers.etag !== tag,
    `not ${show(tag)}`,
    show(changed.headers.etag),
  );
  t.eq("changed: body", changed.body.toString(), "export const a = 22222;\n");
  return `first ${first.status} ${tag}; unchanged ${same.status}; changed ${changed.status} ${changed.headers.etag}`;
});

// What a player might type at a login, with telnet commands around and
// inside it: the recording must hold none of it. Cut across frames, beside
// telnet commands, with an escaped 255 (IAC IAC) inside the text, and inside
// a subnegotiation.
const IAC = 255;
const TYPED_FRAMES = [
  Buffer.concat([Buffer.from("PLAYER-SEC"), Buffer.from([IAC, 251, 31])]), // IAC WILL NAWS
  Buffer.from("RET-hun"),
  Buffer.concat([Buffer.from([IAC]), Buffer.from([IAC]), Buffer.from("ter2\r\n")]),
  Buffer.concat([
    Buffer.from([IAC, 250, 24, 0]),
    Buffer.from("PLAYER-SECRET-sb"),
    Buffer.from([IAC, IAC, IAC, 240]),
  ]),
  Buffer.concat([Buffer.from([IAC]), Buffer.from([253, 1]), Buffer.from("PLAYER-SECRET-end\n")]),
];
const TYPED_PIECES = ["PLAYER-SEC", "RET-hun", "ter2\r\n", "PLAYER-SECRET", "SECRET-sb"];

test("record_dir keeps bytes from the MUD only; typed text is in no file; the log has no payload", async (t) => {
  const mark = logMark(P4);
  const g = await openWs(P4.port, "greet");
  await Promise.race([g.ended, sleep(15000)]);
  g.destroy();
  const before = connCount("hold");
  const h = await openConnected(P4.port, "hold");
  // Frames sent one by one, so that the pieces arrive as separate frames.
  for (const f of TYPED_FRAMES) {
    await new Promise((r) => h.send(OP.binary, f, true, r));
  }
  const rec = await newConn("hold", before);
  const typed = Buffer.concat(TYPED_FRAMES);
  await waitFor(() => rec && Buffer.concat(rec.received).length >= typed.length, LOG_WAIT_MS);
  await closeAndWait(h);
  // A recording is complete once the proxy has logged its connection's end.
  // Waited for on whole lines, the same lines that are counted below: a log
  // line may arrive in more than one piece, and a test on the raw text could
  // see the start of a line the count does not have yet.
  const closeOf = (n) => (l) => l.includes(`close target="${n}"`);
  const bothClosed = () => {
    const whole = P4.log.slice(mark).split("\n").slice(0, -1);
    return whole.some(closeOf("greet")) && whole.some(closeOf("hold"));
  };
  await waitFor(bothClosed, LOG_WAIT_MS);
  const ends = await logLinesSince(P4, mark, "close target=");
  const files = readdirSync(recordDir).sort();
  const contents = files.map((f) => readFileSync(path.join(recordDir, f)));
  const greetFile = files.findIndex((f) => f.endsWith("-greet.bin"));
  const holdFile = files.findIndex((f) => f.endsWith("-hold.bin"));
  const found = TYPED_PIECES.filter((piece) => contents.some((c) => c.includes(piece)));
  const logLeak = TYPED_PIECES.filter((piece) => P4.log.includes(piece));
  const closeLines = P4.log.split("\n").filter((l) => /close target=/.test(l));
  const badShape = closeLines.filter((l) =>
    !/target="[^"]*" client=\S+ code=\d+ client->mud=\d+ mud->client=\d+ seconds=/.test(l)
  );
  t.ok("both connections logged their end", ends.length >= 2, ">= 2 close lines", `${ends.length}`);
  t.bytes(
    "the MUD received what was typed, unchanged",
    rec ? Buffer.concat(rec.received) : Buffer.alloc(0),
    typed,
  );
  t.eq("recording files", files.length, 2);
  t.ok("a recording for greet", greetFile >= 0, "a file ending -greet.bin", files.join(","));
  if (greetFile >= 0) t.bytes("greet recording", contents[greetFile], PAYLOAD_GREET);
  t.ok("a recording for hold", holdFile >= 0, "a file ending -hold.bin", files.join(","));
  if (holdFile >= 0) t.eq("hold recording length", contents[holdFile].length, 0);
  t.eq("typed text in the recordings", found.join(",") || "none", "none");
  t.eq("typed text in the log", logLeak.join(",") || "none", "none");
  t.ok("close lines in the log", closeLines.length >= 2, ">= 2", `${closeLines.length}`);
  t.ok(
    "close line shape",
    badShape.length === 0,
    "all close lines in the documented shape",
    JSON.stringify(badShape),
  );
  return `${files.length} files (${
    files.map((f, i) => `${f.replace(/^\d+-/, "")} ${contents[i].length} B`).join(", ")
  }); typed text in recordings ${found.join(",") || "none"}, in log ${
    logLeak.join(",") || "none"
  }; ${closeLines.length} close lines, shape ok ${badShape.length === 0}`;
});

test("shutdown (SIGTERM): open connections close 1001 and the proxy exits", async (t) => {
  const ws = await openConnected(P4.port, "hold");
  const t0 = runNow();
  P4.child.kill("SIGTERM");
  const end = await endOf(ws, 8000);
  const exit = await Promise.race([P4.exited, limit(8000)]);
  ws.destroy();
  t.close("close", end, 1001);
  t.ok("the proxy exits with code 0", exit?.code === 0, "exit code 0", JSON.stringify(exit));
  return `${fmtClose(end)} after ${Math.round(runNow() - t0)} ms; proxy exit ${
    JSON.stringify(exit)
  }`;
});

// ---------------------------------------------------------------- main

/** Runs a case once; every check it records is kept, a throw is one more failed check. */
async function runOnce(c) {
  const t = new Checks();
  let info = "";
  try {
    info = (await c.fn(t)) ?? "";
  } catch (e) {
    t.ok("the case ran to its end", false, "no error", `error: ${e?.message ?? e}`);
  }
  if (t.rows.length === 0) t.ok("the case made at least one check", false, "one or more", "none");
  return { t, info };
}

const describe = ({ t, info }) => {
  const lines = [info, ...t.notes.map((n) => `note: ${n}`)].filter(Boolean);
  const bad = t.failed;
  if (bad.length) {
    lines.push(`${bad.length} of ${t.rows.length} checks failed:`);
    for (const r of bad) lines.push(`  - ${r.name}: expected ${r.expected}; saw ${r.saw}`);
  }
  return lines;
};

/**
 * Copies the binary under test into this run's folder. The given file may be
 * missing for a moment while another build replaces it, so a failed copy is
 * tried again for a while.
 */
async function copyBinary() {
  const t0 = runNow();
  for (;;) {
    try {
      copyFileSync(BIN_GIVEN, BIN);
      chmodSync(BIN, 0o755);
      return;
    } catch (e) {
      if (runNow() - t0 > 30000) throw new Error(`cannot copy ${BIN_GIVEN}: ${e.message}`);
      await sleep(200);
    }
  }
}

async function main() {
  await copyBinary();
  console.log(`proxy: ${BIN_GIVEN} (run from a copy in this run's folder)`);

  mud = await startFakeMud({
    echo: 0,
    greet: 0,
    drip: 0,
    reset: 0,
    blast: 0,
    hold: 0,
    stall: 0,
    shut: 0,
  });
  cleanups.push(() => mud.stop());
  blackhole = await startBlackhole();
  // Nothing listens here: connecting is refused.
  const refusedPort = await freePort();
  ports = { ...mud.ports, slow: blackhole.port, refused: refusedPort };

  const targets = (list) =>
    list.map(([n, addr, title]) =>
      `[targets.${n}]\naddress = "${addr}"\n${title ? `title = "${title}"\n` : ""}`
    ).join("\n");
  const local = (n) => `127.0.0.1:${ports[n]}`;
  const all = targets([
    ["echo", local("echo"), "Echo"],
    ["greet", local("greet")],
    ["drip", local("drip")],
    ["reset", local("reset")],
    ["blast", local("blast")],
    ["hold", local("hold")],
    ["stall", local("stall")],
    ["shut", local("shut")],
    ["refused", local("refused")],
    ["slow", local("slow")],
  ]);
  P1 = await startProxy(
    "p1",
    (port) =>
      `listen = "127.0.0.1:${port}"
allowed_origins = ["http://allowed.example"]
allow_no_origin = true
connect_timeout = 1
${all}`,
  );
  P2 = await startProxy(
    "p2",
    (port) =>
      `listen = "127.0.0.1:${port}"
max_connections = 3
max_connections_per_client = 2
trusted_proxies = ["127.0.0.1"]
${targets([["hold", local("hold")]])}`,
  );
  P3 = await startProxy(
    "p3",
    (port) =>
      `listen = "127.0.0.1:${port}"
allow_no_origin = true
ping_interval = 0.5
ping_timeout = 2
${targets([["hold", local("hold")]])}`,
  );
  P5 = await startProxy(
    "p5",
    (port) =>
      `listen = "127.0.0.1:${port}"
allow_no_origin = true
connect_timeout = ${P5_CONNECT_TIMEOUT_S}
${targets([["nohost", "no-such-host.invalid:23"]])}`,
  );
  // Single mode with two targets: only "hold" is offered.
  P6 = await startProxy(
    "p6",
    (port) =>
      `listen = "127.0.0.1:${port}"
allow_no_origin = true
web_access = ["HTTPS://Raw.GitHubUserContent.com/owner/repo/", "https://api.example.org:8443/v1/", "https://raw.githubusercontent.com/owner/repo/"]
${targets([["hold", local("hold"), "Hold MUD"], ["greet", local("greet")]])}
[client]
mode = "single"
target = "hold"
world = "worlds/Hold.mcl"
known_sites = ["Hold.Example.org", "10.9.8.7", "hold.example.org"]
skip_plugins = ["Automatic_Backup.xml"]
mask_typing_default = true
`,
  );
  // The shipped example, on a port of this run instead of its own.
  const example = readFileSync(
    path.join(import.meta.dirname, "../webmush-proxy.example.toml"),
    "utf8",
  );
  P7 = await startProxy(
    "p7",
    (port) => example.replace(/^listen = .*$/m, `listen = "127.0.0.1:${port}"`),
  );
  staticDir = path.join(TMP, "static");
  mkdirSync(path.join(staticDir, "sub"), { recursive: true });
  writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>t</title>");
  writeFileSync(path.join(staticDir, "sub", "index.html"), "<!doctype html><title>s</title>");
  writeFileSync(path.join(staticDir, "vm.wasm"), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
  writeFileSync(path.join(staticDir, "app.3f9a01c2.mjs"), "export {};\n");
  recordDir = path.join(TMP, "rec");
  P4 = await startProxy(
    "p4",
    (port) =>
      `listen = "127.0.0.1:${port}"
allow_no_origin = true
record_dir = "rec"
${targets([["greet", local("greet")], ["hold", local("hold")]])}`,
    ["--static", staticDir],
  );
  // Listening on every interface, with a configuration made the way
  // `make midgaardlocal LAN=1` makes one, from invented network addresses.
  P8 = await startProxy(
    "p8",
    (port) =>
      lanConfig(
        `listen = "127.0.0.1:${port}"\nallowed_origins = ["http://127.0.0.1:${port}"]\n` +
          targets([["hold", local("hold")]]),
        LAN_NAMES,
        "p8 base",
        "midgaardlocal",
      ),
    [],
    "0.0.0.0",
  );
  // The MUD's address is not sent.
  P9 = await startProxy(
    "p9",
    (port) =>
      `listen = "127.0.0.1:${port}"
allow_no_origin = true
send_mud_address = false
${targets([["greet", local("greet")]])}`,
  );
  // The content security policy with web access listed, and the dev-only extra.
  P10 = await startProxy(
    "p10",
    (port) =>
      `listen = "127.0.0.1:${port}"
allow_no_origin = true
web_access = ["https://example.org", "https://Api.Example.org:8443/v1/"]
dev_connect_src = ["http://127.0.0.1:8741/"]
${targets([["hold", local("hold")]])}`,
  );
  for (const p of [P1, P2, P3, P4, P5, P6, P7, P8, P9, P10]) ports[p.name] = p.port;
  console.log(
    `ports: ${Object.entries(ports).map(([n, p]) => `${n} ${p}`).join(", ")}`,
  );

  let failed = 0;
  let repeated = 0;
  for (const c of cases) {
    if (ONLY && !c.name.includes(ONLY)) continue;
    const before = pausedMs();
    let r = await runOnce(c);
    const lead = [];
    if (c.timing && pausedMs() > before) {
      // This case measures the proxy's own time, and the process was paused
      // while it ran, so the measurement means nothing. Measure again, once,
      // with the same bounds.
      repeated++;
      lead.push(
        `a pause of ${
          pauseNote(before)
        } happened during the first measurement; it was discarded and measured again (it saw: ${
          describe(r).join(" | ") || "nothing"
        })`,
      );
      const again = pausedMs();
      r = await runOnce(c);
      if (pausedMs() > again) {
        r.t.ok(
          "the repeated measurement was not interrupted",
          false,
          "no pause",
          `another pause of ${pauseNote(again)}: not measured`,
        );
      }
    }
    const ok = r.t.failed.length === 0;
    if (!ok) failed++;
    const text = [...lead.map((l) => `note: ${l}`), ...describe(r)].join("\n      ");
    console.log(`${ok ? "PASS" : "FAIL"}  ${c.name}\n      observed: ${text}`);
    results.push({ name: c.name, ok, observed: text });
  }
  if (failed && process.env.SHOW_PROXY_LOGS) {
    for (const p of [P1, P2, P3, P4, P5, P6, P7, P8, P9, P10]) {
      console.log(`---- ${p.name} log\n${p.log}`);
    }
  }
  const stops = pauses();
  if (stops.length) {
    const total = stops.reduce((n, p) => n + p.seconds, 0);
    console.log(
      `paused: ${stops.length} pause${stops.length === 1 ? "" : "s"} of ${
        stops.map((p) => `${p.seconds.toFixed(1)} s`).join(", ")
      } (${total.toFixed(1)} s in all) did not count toward any limit; ${repeated} timing case${
        repeated === 1 ? "" : "s"
      } measured again because of one`,
    );
  }
  console.log(`wire conformance: ${results.length - failed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  console.log(`FAIL  setup: ${e?.stack ?? e}`);
}
await cleanup();
stopHardStop();
process.exit(code);
