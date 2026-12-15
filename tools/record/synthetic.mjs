#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Writes a synthetic session recording: a fake MUD and a fake client whose
// answers are written out by hand from MUSHclient's telnet handling (with
// a GMCP plugin installed, as a MUD package would have). Every byte is
// invented here. It exercises negotiation at any time: options offered at
// connect and later in the middle of compressed output, terminal type over
// several rounds and restarted, window size (and a resize while a password
// is typed), echo off and on around the password, GMCP both ways, a
// subnegotiation split across chunks, compression starting mid-chunk,
// ending and starting again, options refused, and options no one knows.
//
//   node tools/record/synthetic.mjs [file]
//
// Default file: engine/net/testdata/synthetic-session.jsonl, the replay
// tests' fixture. The bytes of the compressed parts depend on the zlib that
// Node ships, so a rewrite may change them; what they decompress to does
// not change.

import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { openRecording } from "./recording.mjs";

export const SYNTHETIC_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../engine/net/testdata/synthetic-session.jsonl",
);

const IAC = 255,
  DONT = 254,
  DO = 253,
  WONT = 252,
  WILL = 251,
  SB = 250,
  GA = 249,
  SE = 240;
const NOP = 241;
const ECHO = 1,
  SGA = 3,
  TTYPE = 24,
  EOR = 25,
  NAWS = 31,
  CHARSET = 42,
  MCCP1 = 85,
  MCCP2 = 86;
const MXP = 91,
  AARD = 102,
  GMCP = 201;

const enc = new TextEncoder();
const b = (...parts) => {
  const out = [];
  for (const p of parts) {
    if (typeof p === "number") out.push(p);
    else if (typeof p === "string") out.push(...Array.from(p, (c) => c.charCodeAt(0)));
    else out.push(...p);
  }
  return Uint8Array.from(out);
};
const will = (o) => b(IAC, WILL, o);
const wont = (o) => b(IAC, WONT, o);
const doo = (o) => b(IAC, DO, o);
const dont = (o) => b(IAC, DONT, o);
const sub = (o, ...data) => b(IAC, SB, o, ...data, IAC, SE);
const gmcp = (msg) => sub(GMCP, enc.encode(msg));
const ttypeSend = sub(TTYPE, 1);
const ttypeIs = (name) => sub(TTYPE, 0, name);

/** A zlib stream written piece by piece, each piece sync-flushed as MCCP servers send it. */
class Deflater {
  #d = zlib.createDeflate({ level: 6 });
  #out = [];
  constructor() {
    this.#d.on("data", (c) => this.#out.push(new Uint8Array(c)));
  }
  #take() {
    const all = b(...this.#out);
    this.#out = [];
    return all;
  }
  async write(bytes) {
    this.#d.write(bytes);
    await /** @type {Promise<void>} */ (
      new Promise((r) => this.#d.flush(zlib.constants.Z_SYNC_FLUSH, r))
    );
    let out = this.#take();
    // A sync flush ends with an empty stored block, 00 00 ff ff.
    for (let tries = 0; !endsWithFlush(out); tries++) {
      if (tries > 1000) throw new Error("deflate: no flush marker");
      await new Promise((r) => setImmediate(r));
      out = b(out, this.#take());
    }
    return out;
  }
  async end(bytes) {
    const ended = new Promise((r) => this.#d.on("end", r));
    this.#d.end(bytes);
    await ended;
    return this.#take();
  }
}

function endsWithFlush(x) {
  const n = x.length;
  return n >= 4 && x[n - 4] === 0 && x[n - 3] === 0 && x[n - 2] === 0xff && x[n - 1] === 0xff;
}

/** Cuts `bytes` at the given fractions of its length. */
function cut(bytes, fractions) {
  const out = [];
  let from = 0;
  for (const f of fractions) {
    const at = Math.max(from + 1, Math.floor(bytes.length * f));
    if (at >= bytes.length) break;
    out.push(bytes.subarray(from, at));
    from = at;
  }
  out.push(bytes.subarray(from));
  return out;
}

/**
 * The session as a list of steps: [time in ms, "mud" | "client" | "event", bytes or text].
 * Each "mud" step is one chunk as the wire delivered it.
 */
export async function syntheticSteps() {
  const steps = [];
  const mud = (t, bytes) => steps.push([t, "mud", bytes]);
  const client = (t, bytes) => steps.push([t, "client", bytes]);
  const event = (t, what) => steps.push([t, "event", what]);
  let z = null;

  event(0, "client connected");
  event(12, "mud connected");

  // At connect: compression, GMCP, terminal type, window size; MCCP 1 after 2.
  mud(
    20,
    b(
      "FakeMUD synthetic session\r\n",
      will(MCCP2),
      will(GMCP),
      doo(TTYPE),
      doo(NAWS),
      will(MCCP1),
      "\r\n",
    ),
  );
  client(
    45,
    b(doo(MCCP2), doo(GMCP), will(TTYPE), will(NAWS), sub(NAWS, 0, 80, 0, 24), dont(MCCP1)),
  );
  // A GMCP plugin, told DO GMCP was sent, introduces the client.
  client(
    46,
    b(
      gmcp('Core.Hello {"client":"MUSHclient","version":"5.07"}'),
      gmcp('Core.Supports.Set ["Char 1","Room 1","Comm 1"]'),
    ),
  );

  // Terminal type, round 1, its subnegotiation split across two chunks.
  mud(60, b(IAC, SB, TTYPE));
  mud(61, b(1, IAC, SE));
  client(70, ttypeIs("mushclient"));

  // Round 2, then compression starts in the middle of the same chunk.
  z = new Deflater();
  mud(80, b(ttypeSend, sub(MCCP2), await z.write(b("What be thy name, adventurer? ", IAC, GA))));
  client(90, ttypeIs("ANSI"));

  // The name, typed in two pieces.
  client(2000, b("Synth"));
  client(2100, b("name\r\n"));

  // Round 3 and echo off for the password, in compressed output cut in two.
  for (const [i, piece] of cut(
    await z.write(b(ttypeSend, will(ECHO), "Password: ")),
    [0.4],
  ).entries()) {
    mud(2150 + i, piece);
  }
  client(2160, b(ttypeIs("MTTS 265"), doo(ECHO)));

  // The password, typed in pieces, with a window resize and a NOP in between.
  client(4000, b("hun"));
  client(4050, sub(NAWS, 0, 100, 0, 30));
  client(4100, b("ter"));
  client(4150, b(IAC, NOP, "2\r\n"));

  // Logged in: echo back on, round 4, GMCP, Aardwolf's option offered late.
  mud(
    4200,
    await z.write(
      b(
        wont(ECHO),
        "\r\nWelcome back, Synthname.\r\n",
        ttypeSend,
        gmcp('Char.Vitals {"hp":100,"mana":50}'),
        gmcp('Room.Info {"num":1,"name":"A test room"}'),
        will(AARD),
        "\x1b[1;32mA test room\x1b[0m\r\n",
        sub(AARD, 101, 1),
        "> ",
        IAC,
        GA,
      ),
    ),
  );
  client(4210, b(dont(ECHO), ttypeIs("MTTS 265"), doo(AARD)));
  // Plugins: an Aardwolf option toggle, and a login message whose payload
  // must never be recorded.
  client(4211, b(sub(AARD, 10, 1), gmcp('Char.Login {"name":"Synthname","password":"hunter2"}')));

  // Long after login, in compressed output cut in three: CHARSET, MXP
  // refused, options no one knows, EOR refused, SGA, colour, a doubled IAC,
  // and terminal type restarted.
  const later = await z.write(
    b(
      "You are hungry.\r\n",
      doo(CHARSET),
      sub(CHARSET, 1, ";UTF-8;US-ASCII"),
      will(MXP),
      will(150),
      sub(150, "x"),
      doo(77),
      will(EOR),
      will(SGA),
      "\x1b[38;5;196mred\x1b[0m and a 255 byte: ",
      IAC,
      IAC,
      "\r\n",
      dont(TTYPE),
      doo(TTYPE),
      ttypeSend,
    ),
  );
  for (const [i, piece] of cut(later, [0.3, 0.7]).entries()) mud(6000 + i, piece);
  client(
    6010,
    b(
      will(CHARSET),
      sub(CHARSET, 2, "US-ASCII"),
      dont(MXP),
      dont(150),
      wont(77),
      dont(EOR),
      doo(SGA),
      wont(TTYPE),
      will(TTYPE),
      ttypeIs("mushclient"),
    ),
  );

  // The compressed stream ends mid-chunk; plain data follows, compression is
  // offered again (already agreed: no answer) and starts again in the same chunk.
  const ending = await z.end(gmcp('Comm.Channel {"chan":"gossip","msg":"hello"}'));
  z = new Deflater();
  const restarted = await z.write(
    b("Compression resumed.\r\n", gmcp('Char.Vitals {"hp":99,"mana":50}'), "> ", IAC, GA),
  );
  mud(7000, b(ending, "Compression paused.\r\n", will(MCCP2), sub(MCCP2), restarted));

  mud(8000, await z.write(b("Bye.\r\n")));
  event(8001, "mud closed the connection");
  return steps;
}

/** Writes the synthetic recording to `file`, replacing it. */
export async function writeSynthetic(file = SYNTHETIC_FILE) {
  const steps = await syntheticSteps();
  rmSync(file, { force: true });
  let now = 0;
  const rec = openRecording({
    dir: path.dirname(file),
    name: path.basename(file),
    mud: "fakemud.invalid:4000",
    started: new Date("2026-01-01T00:00:00.000Z"),
    now: () => now,
  });
  for (const [t, kind, what] of steps) {
    now = t;
    if (kind === "mud") rec.mud(what);
    else if (kind === "client") rec.client(what);
    else rec.event(what);
  }
  rec.close();
  return file;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeSynthetic(process.argv[2]).then((f) => console.log(`wrote ${f}`));
}
