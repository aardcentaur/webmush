// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The fake MUD for the wire conformance suite: one TCP port per behaviour on
// 127.0.0.1 (segments written as separate TCP writes with gaps, a reader that
// waits for N bytes). It has no telnet or MCCP behaviours, because the proxy
// relays bytes and understands none of them.
//
// Used two ways:
//   import { startFakeMud } from "./fakemud.mjs"   (the suite, in-process,
//       so it can read what each connection received)
//   node fakemud.mjs --ports echo=8390,greet=8391 [--seconds 60]
//       (standalone, for the engine's real-wire test; prints READY and the
//       port map as JSON, and ends itself after --seconds)
//
// A port of 0 lets the system choose a free one; the ports actually bound
// are returned (`ports`) and printed, so that two runs at once never share
// one.
//
// Behaviours (each port's name is also the proxy target name the suite uses):
//   echo     sends back every byte it receives; records them
//   greet    on accept writes PAYLOAD_GREET in uneven segments, then closes
//   shut     closes the connection at once, having sent nothing
//   drip     writes DRIP_BYTES one byte per TCP write, 2 ms apart, then waits
//   reset    writes "bye", then resets the connection (TCP RST)
//   blast    writes BLAST_BYTES as fast as the socket accepts, counting what
//            the kernel took, then closes
//   hold     sends nothing; records what it receives and whether it saw FIN
//   stall    does not read at all until told to resume; then records

import net from "node:net";
import { pathToFileURL } from "node:url";

/** Deterministic bytes: the same seed and length give the same buffer. */
export function pattern(length, seed = 1) {
  const out = Buffer.allocUnsafe(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

export const PAYLOAD_GREET = pattern(300_000, 7);
export const DRIP_BYTES = pattern(200, 11);
export const BLAST_BYTES = 32 * 1024 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Starts every behaviour on its own port.
 * @param {Record<string, number>} ports name -> port (0: any free port)
 */
export async function startFakeMud(ports) {
  const conns = []; // every connection, newest last: { name, received: Buffer[], fin, sock }
  const blast = { accepted: 0, done: false };
  const servers = [];
  const bound = {}; // name -> the port actually listened on

  const behaviours = {
    echo(sock, rec) {
      sock.on("data", (d) => {
        rec.received.push(d);
        sock.write(d);
      });
    },
    async greet(sock) {
      // Uneven segments, so a reader cannot rely on message boundaries.
      let p = 0;
      for (let k = 1; p < PAYLOAD_GREET.length; k = ((k * 7 + 3) % 23) + 1) {
        const n = Math.min(k * 997, PAYLOAD_GREET.length - p);
        sock.write(PAYLOAD_GREET.subarray(p, p + n));
        p += n;
        if (k % 5 === 0) await sleep(1);
      }
      sock.end();
    },
    shut(sock) {
      sock.end();
    },
    async drip(sock) {
      for (let i = 0; i < DRIP_BYTES.length && !sock.destroyed; i++) {
        sock.write(DRIP_BYTES.subarray(i, i + 1));
        await sleep(2);
      }
    },
    async reset(sock) {
      sock.write("bye");
      await sleep(200);
      sock.resetAndDestroy();
    },
    async blast(sock) {
      const chunk = pattern(64 * 1024, 3);
      let sent = 0;
      while (sent < BLAST_BYTES && !sock.destroyed) {
        const ok = sock.write(chunk, (err) => {
          if (!err) blast.accepted += chunk.length;
        });
        sent += chunk.length;
        if (!ok) {
          await new Promise((r) => {
            const done = () => {
              sock.off("drain", done);
              sock.off("close", done);
              r();
            };
            sock.on("drain", done);
            sock.on("close", done);
          });
        }
      }
      sock.end(() => {
        blast.done = true;
      });
    },
    hold(sock, rec) {
      sock.on("data", (d) => rec.received.push(d));
    },
    stall(sock, rec) {
      sock.pause();
      rec.resume = () => {
        sock.on("data", (d) => rec.received.push(d));
        sock.resume();
      };
    },
  };

  for (const [name, port] of Object.entries(ports)) {
    const fn = behaviours[name];
    if (!fn) throw new Error(`fake MUD: no behaviour ${name}`);
    const srv = net.createServer((sock) => {
      sock.setNoDelay(true);
      const rec = { name, received: [], fin: false, closed: false, sock };
      conns.push(rec);
      sock.on("end", () => {
        rec.fin = true;
        // Answer FIN with FIN, as a MUD does when the player disconnects.
        if (name !== "stall") sock.end();
      });
      sock.on("close", () => (rec.closed = true));
      sock.on("error", () => {});
      Promise.resolve(fn(sock, rec)).catch(() => sock.destroy());
    });
    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(port, "127.0.0.1", resolve);
    });
    servers.push(srv);
    bound[name] = srv.address().port;
  }

  return {
    ports: bound,
    conns,
    blast,
    /** The newest connection to a behaviour. */
    last(name) {
      return conns.filter((c) => c.name === name).at(-1);
    },
    stop() {
      for (const c of conns) c.sock.destroy();
      return Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    },
  };
}

// ---- standalone ----
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opt = (n, d) => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : d;
  };
  const seconds = Number(opt("--seconds", "60"));
  const ports = Object.fromEntries(
    String(opt("--ports", "")).split(",").filter(Boolean).map((kv) => {
      const [name, port] = kv.split("=");
      return [name, Number(port)];
    }),
  );
  const mud = await startFakeMud(ports);
  console.log("READY " + JSON.stringify(mud.ports));
  const end = async () => {
    await mud.stop();
    process.exit(0);
  };
  setTimeout(end, seconds * 1000).unref();
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, end);
}
