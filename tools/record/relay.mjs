#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The recording relay. A MUD client connects to it; it connects to the MUD;
// it passes every byte both ways unchanged and writes a session recording
// (recording.mjs) to session-recordings/ at the repository root. Text the
// player types is masked before it is written; the MUD's output is written
// exactly, compressed bytes as they arrive.
//
//   make record MUD=host:port [LAN=1] [PORT=n]
//   node tools/record/relay.mjs --mud host:port [--lan] [--port n]
//
// It listens on 127.0.0.1 (with --lan, on every address, for a client on
// another machine of the network), on the first free port from 4040 to 4059
// unless --port names one. It records one session and ends when the client
// or the MUD closes the connection, or on Ctrl-C, then prints where the file
// is and a summary.

import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRecording } from "../../engine/net/session-recording.ts";
import { openRecording } from "./recording.mjs";
import { analyse, formatSummary, RECORDINGS_DIR } from "./report.mjs";
import { readFileSync } from "node:fs";

const FIRST_PORT = 4040;
const LAST_PORT = 4059;

/**
 * "host:port" to its parts; throws a message for the user if it is not one.
 *
 * @param {string | undefined} s
 * @returns {{ host: string, port: number }}
 */
export function parseMud(s) {
  const m = /^(.+):(\d{1,5})$/.exec(s ?? "");
  const port = m ? Number(m[2]) : 0;
  if (!m || port < 1 || port > 65535) {
    throw new Error(`the MUD must be given as host:port (got ${JSON.stringify(s ?? "")})`);
  }
  return { host: m[1].replace(/^\[(.*)\]$/, "$1"), port };
}

/**
 * Starts `server` listening; settles once it listens or fails to.
 *
 * @param {net.Server} server
 * @param {string} host
 * @param {number} port
 * @returns {Promise<void>}
 */
function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    /** @param {Error} e */
    const onError = (e) => {
      server.off("listening", onListening);
      reject(e);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

/**
 * Starts a relay for one session.
 *
 * @param {{ mud: { host: string, port: number }, mudLabel?: string, listenHost?: string,
 *   port?: number, ports?: [number, number], dir?: string, log?: (s: string) => void }} o
 * @returns {Promise<{ host: string, port: number,
 *   done: Promise<{ file: string | null, why: string }>, stop: (why?: string) => void }>}
 *   `done` settles when the session is over and the file is closed, with the file (null if no
 *   client connected) and why the session ended.
 */
export async function startRelay(o) {
  const log = o.log ?? (() => {});
  const listenHost = o.listenHost ?? "127.0.0.1";
  const server = net.createServer();
  let port = o.port;
  if (port === undefined) {
    const [first, last] = o.ports ?? [FIRST_PORT, LAST_PORT];
    for (let p = first; p <= last; p++) {
      try {
        await listen(server, listenHost, p);
        port = p;
        break;
      } catch (e) {
        if (e.code !== "EADDRINUSE") throw e;
      }
    }
    if (port === undefined) throw new Error(`no free port from ${first} to ${last}`);
  } else {
    await listen(server, listenHost, port);
    port = /** @type {net.AddressInfo} */ (server.address()).port;
  }

  /**
   * @type {{ client: net.Socket, mud: net.Socket | null,
   *   rec: ReturnType<typeof openRecording> } | null}
   */
  let session = null;
  let finished = false;
  let resolveDone;
  /** @type {Promise<{ file: string | null, why: string }>} */
  const done = new Promise((r) => (resolveDone = r));

  /** @param {string} why */
  const finish = (why) => {
    if (finished) return;
    finished = true;
    server.close();
    if (session) {
      session.rec.event(why);
      session.rec.close();
      session.client.destroy();
      session.mud?.destroy();
    }
    resolveDone({ file: session ? session.rec.file : null, why });
  };

  server.on("connection", (client) => {
    if (session || finished) {
      // One session per recording.
      client.destroy();
      return;
    }
    client.setNoDelay(true);
    const rec = openRecording({
      dir: o.dir ?? RECORDINGS_DIR,
      mud: o.mudLabel ?? `${o.mud.host}:${o.mud.port}`,
    });
    session = { client, mud: null, rec };
    rec.event("client connected");
    log(
      `Client connected from ${client.remoteAddress}. Connecting to ${o.mud.host}:${o.mud.port} ...`,
    );
    const pending = [];
    let mudOpen = false;
    let clientEnded = false;
    let mudEnded = false;

    const mud = net.connect({ host: o.mud.host, port: o.mud.port });
    session.mud = mud;
    mud.setNoDelay(true);
    mud.on("connect", () => {
      mudOpen = true;
      rec.event("mud connected");
      log("Connected to the MUD. Recording.");
      for (const c of pending) mud.write(c);
      pending.length = 0;
      if (clientEnded) mud.end();
    });

    client.on("data", (chunk) => {
      rec.client(chunk); // masked inside, before it is written
      if (mudOpen) {
        if (!mud.write(chunk)) client.pause();
      } else pending.push(chunk);
    });
    mud.on("drain", () => client.resume());
    mud.on("data", (chunk) => {
      rec.mud(chunk);
      if (!client.write(chunk)) mud.pause();
    });
    client.on("drain", () => mud.resume());

    client.on("end", () => {
      clientEnded = true;
      if (mudOpen) mud.end();
    });
    mud.on("end", () => {
      mudEnded = true;
      client.end();
    });
    client.on("close", () => {
      finish(mudEnded ? "mud closed the connection" : "client closed the connection");
    });
    mud.on("close", () => {
      if (!mudOpen) {
        finish("could not connect to the MUD");
        return;
      }
      // Let the client read what is left, then finish when it closes.
      client.end();
      if (!clientEnded) setTimeout(() => finish("mud closed the connection"), 2000).unref();
    });
    client.on("error", (e) => log(`Client connection: ${e.message}`));
    mud.on("error", (e) => {
      rec.event(
        `mud connection error: ${/** @type {NodeJS.ErrnoException} */ (e).code ?? e.message}`,
      );
      log(`MUD connection: ${e.message}`);
    });
  });

  return { host: listenHost, port, done, stop: (why = "stopped") => finish(why) };
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (!a.internal && a.family === "IPv4") out.push(a.address);
    }
  }
  return out;
}

function usage() {
  return "usage: node tools/record/relay.mjs --mud host:port [--lan] [--port n]";
}

/** @param {string[]} argv */
async function main(argv) {
  let mudArg;
  let lan = false;
  let port;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mud") mudArg = argv[++i];
    else if (a === "--lan") lan = true;
    else if (a === "--port") port = Number(argv[++i]);
    else {
      console.error(usage());
      process.exit(2);
    }
  }
  let mud;
  try {
    mud = parseMud(mudArg);
  } catch (e) {
    console.error(`${e.message}\n${usage()}\nFrom make: make record MUD=host:port`);
    process.exit(2);
  }
  if (port !== undefined && !(port >= 1 && port <= 65535)) {
    console.error(`--port must be a number from 1 to 65535`);
    process.exit(2);
  }
  const relay = await startRelay({
    mud,
    mudLabel: mudArg,
    listenHost: lan ? "0.0.0.0" : "127.0.0.1",
    ...(port !== undefined ? { port } : {}),
    log: (s) => console.log(s),
  });
  const addresses = lan ? lanAddresses() : ["127.0.0.1"];
  console.log(`Recording relay for ${mudArg}.`);
  if (lan) {
    console.log("Listening on every network address of this machine. In the MUD client on the");
    console.log("other machine, set the world's address and port to one of these:");
    for (const a of addresses) console.log(`    address ${a}    port ${relay.port}`);
    if (addresses.length === 0) console.log("    (this machine has no network address)");
    console.log("Anyone on the network can connect to this port while the relay runs.");
  } else {
    console.log("In the MUD client on this machine, set the world's address and port to:");
    console.log(`    address 127.0.0.1    port ${relay.port}`);
  }
  console.log("Then connect, log in and play. Everything you type is masked in the recording.");
  console.log("The relay records one session; it ends when you disconnect, or on Ctrl-C.");

  process.on("SIGINT", () => relay.stop("stopped by Ctrl-C"));
  const { file } = await relay.done;
  console.log("");
  if (!file) {
    console.log("No client connected; nothing was recorded.");
    return;
  }
  const rel = path.relative(process.cwd(), file) || file;
  console.log(`Recording: ${rel}`);
  console.log("This file is private: it holds the MUD's output, including your character's");
  console.log("name. It stays on this machine and is never committed (session-recordings/ is");
  console.log("ignored by git). To share what happened, send the report (command below).");
  console.log("");
  try {
    console.log(formatSummary(analyse(parseRecording(readFileSync(file, "utf8")))));
  } catch (e) {
    console.log(`(The summary could not be made: ${e.message})`);
  }
  console.log("");
  console.log(`Full report (safe to send): node tools/record/report.mjs ${rel}`);
  console.log("Replay through WebMUSH's decoder: make replay");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`relay: ${e.message}`);
    process.exit(1);
  });
}
