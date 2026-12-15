// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A small fake MUD for the self-running test page (ui/dev/skeleton/): one TCP
// port on 127.0.0.1 that speaks just enough telnet to offer compression
// (MCCP version 2) and sends coloured text.
//
// On each connection it:
//   1. offers compression (IAC WILL COMPRESS2) and waits up to 2 s for the
//      answer; on IAC DO COMPRESS2 it starts compressing everything after
//      IAC SB COMPRESS2 IAC SE, flushing at the end of each write;
//   2. sends a welcome line, then "The dragon breathes fire." with "dragon"
//      in bold red and "fire" in green (ANSI colour), then the prompt
//      "<skeleton> " with no line ending, and 1.5 s later the line ending.
//
// Each line it receives (telnet commands removed) is a command:
//   flood <n> [ms]   sends "flood <i> of <n>" lines, one every <ms> (default
//                    1000) milliseconds, then "flood done"
//   prompt           sends the prompt again and, 1.5 s later, its line ending
//   password         turns echo off (IAC WILL ECHO) and asks "Password: "; the
//                    next line is the password: never shown or logged, only
//                    its length is told back, after echo is turned on again
//                    (IAC WONT ECHO)
//   anything else    "You said: <text>" and the prompt
//
//   import { startSkeletonMud } from "./skeleton-mud.mjs"
//   node tools/serve/skeleton-mud.mjs <port> [seconds]   (standalone)

import net from "node:net";
import { constants, createDeflate } from "node:zlib";

const IAC = 255,
  WILL = 251,
  WONT = 252,
  DO = 253,
  DONT = 254,
  SB = 250,
  SE = 240;
const COMPRESS2 = 86;
const ECHO = 1;

export const PROMPT = "<skeleton> ";
export const DRAGON = "The \x1b[1;31mdragon\x1b[0m breathes \x1b[32mfire\x1b[0m.\r\n";

/** Splits telnet commands out of what the client sent; returns the plain bytes. */
function telnetFilter() {
  let state = "data";
  let sbOption = -1;
  return (chunk, onCommand) => {
    const out = [];
    for (const c of chunk) {
      switch (state) {
        case "data":
          if (c === IAC) state = "iac";
          else out.push(c);
          break;
        case "iac":
          if (c === IAC) {
            out.push(IAC);
            state = "data";
          } else if (c === WILL || c === WONT || c === DO || c === DONT) {
            state = c;
          } else if (c === SB) state = "sb-option";
          else state = "data";
          break;
        case "sb-option":
          sbOption = c;
          state = "sb";
          break;
        case "sb":
          if (c === IAC) state = "sb-iac";
          break;
        case "sb-iac":
          state = c === SE ? "data" : "sb";
          if (c === SE) onCommand("sb", sbOption);
          break;
        default:
          onCommand(state, c);
          state = "data";
      }
    }
    return Buffer.from(out);
  };
}

/** Handles one connection. */
function session(sock, log) {
  let deflate = null;
  let closed = false;
  const timers = new Set();
  const later = (ms, run) => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!closed) run();
    }, ms);
    timers.add(t);
  };
  const send = (text) => {
    if (closed) return;
    const bytes = Buffer.from(text, "latin1");
    if (deflate) {
      deflate.write(bytes);
      deflate.flush(constants.Z_SYNC_FLUSH);
    } else sock.write(bytes);
  };
  const prompt = () => {
    send(PROMPT);
    later(1500, () => send("\r\n"));
  };
  let greeted = false;
  const greet = (compressed) => {
    if (greeted) return;
    greeted = true;
    log(`connection: compression ${compressed ? "on" : "off"}`);
    send(`Welcome to the skeleton MUD (${compressed ? "compressed" : "not compressed"}).\r\n`);
    send(DRAGON);
    prompt();
  };
  const filter = telnetFilter();
  let pending = "";
  sock.on("data", (chunk) => {
    const plain = filter(chunk, (kind, option) => {
      if (option !== COMPRESS2 || greeted) return;
      if (kind === DO) {
        sock.write(Buffer.from([IAC, SB, COMPRESS2, IAC, SE]));
        deflate = createDeflate();
        deflate.on("data", (d) => {
          if (!closed) sock.write(d);
        });
        greet(true);
      } else if (kind === DONT) greet(false);
    });
    pending += plain.toString("latin1");
    for (let i = pending.indexOf("\n"); i >= 0; i = pending.indexOf("\n")) {
      const line = pending.slice(0, i).replace(/\r$/, "");
      pending = pending.slice(i + 1);
      command(line);
    }
  });
  let askingPassword = false;
  const command = (line) => {
    if (askingPassword) {
      askingPassword = false;
      const length = Buffer.byteLength(line, "latin1");
      send(String.fromCharCode(IAC, WONT, ECHO) + "\r\n");
      send(`Password received (${length} characters).\r\n`);
      prompt();
      return;
    }
    const [word, a, b] = line.trim().split(/\s+/);
    if (word === "password") {
      askingPassword = true;
      send(String.fromCharCode(IAC, WILL, ECHO) + "Password: ");
    } else if (word === "flood") {
      const n = Math.max(1, Math.min(10000, Number(a) || 10));
      const ms = Math.max(0, Number(b) || 1000);
      for (let i = 1; i <= n; i++) later(i * ms, () => send(`flood ${i} of ${n}\r\n`));
      later((n + 1) * ms, () => send("flood done\r\n"));
    } else if (word === "prompt") {
      prompt();
    } else {
      send(`You said: ${line}\r\n`);
      prompt();
    }
  };
  const end = () => {
    closed = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    deflate?.destroy();
  };
  sock.on("close", end);
  sock.on("error", end);
  sock.write(Buffer.from([IAC, WILL, COMPRESS2]));
  later(2000, () => greet(false));
}

/**
 * Starts the MUD on `port` (127.0.0.1). Resolves to `{ port, close() }`.
 * @param {number} port
 * @param {(text: string) => void} [log]
 */
export function startSkeletonMud(port, log = () => {}) {
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    session(sock, log);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        port,
        close: () =>
          /** @type {Promise<void>} */ (
            new Promise((done) => {
              for (const s of sockets) s.destroy();
              server.close(() => done());
            })
          ),
      });
    });
  });
}

if (import.meta.main) {
  const port = Number(process.argv[2]);
  const seconds = Number(process.argv[3] ?? 600);
  const mud = await startSkeletonMud(port, (t) => console.log(t));
  console.log(`skeleton MUD on 127.0.0.1:${mud.port} for ${seconds} s`);
  setTimeout(() => void mud.close().then(() => process.exit(0)), seconds * 1000).unref();
  setTimeout(() => process.exit(0), seconds * 1000 + 1000);
}
