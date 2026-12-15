// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Shared by this folder's tests (it holds no tests itself): Node's zlib as
// an independent compressor and oracle, and a builder for scripted MUD
// output that writes the telnet bytes and the decoder's expected results
// side by side.

import * as zlib from "node:zlib";

/** Node's zlib. */
export { zlib };

/** Node's zlib module, as the helpers below take it. */
export type Zlib = typeof zlib;

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let p = 0;
  for (const x of parts) {
    out.set(x, p);
    p += x.length;
  }
  return out;
}

/** Bytes from a string of one byte per character. */
export const latin1 = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A zlib stream written piece by piece, each piece ended with a sync flush, as MCCP servers send it. */
export class Deflater {
  readonly #d: zlib.Deflate;
  #chunks: Uint8Array[] = [];
  constructor(z: Zlib) {
    this.#d = z.createDeflate({ level: 6 });
    this.#d.on("data", (c) => this.#chunks.push(new Uint8Array(c)));
  }
  #take(): Uint8Array {
    const out = concat(this.#chunks);
    this.#chunks = [];
    return out;
  }
  async write(bytes: Uint8Array, flush: number): Promise<Uint8Array> {
    this.#d.write(bytes);
    await new Promise<void>((r) => this.#d.flush(flush, r));
    let out = this.#take();
    // A sync or full flush ends with an empty stored block: 00 00 ff ff.
    for (let tries = 0; !endsWithMarker(out); tries++) {
      if (tries > 10000) throw new Error("deflate: no flush marker");
      await new Promise((r) => setTimeout(r, 0));
      out = concat([out, this.#take()]);
    }
    return out;
  }
  async end(): Promise<Uint8Array> {
    const done = new Promise<void>((r) => this.#d.on("end", r));
    this.#d.end();
    await done;
    return this.#take();
  }
}

function endsWithMarker(b: Uint8Array): boolean {
  const n = b.length;
  return n >= 4 && b[n - 4] === 0 && b[n - 3] === 0 && b[n - 2] === 0xff && b[n - 1] === 0xff;
}

const IAC = 255,
  DONT = 254,
  DO = 253,
  WONT = 252,
  WILL = 251,
  SB = 250,
  SE = 240;

/** IAC doubled. */
export function escapeIac(b: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (const c of b) {
    out.push(c);
    if (c === IAC) out.push(IAC);
  }
  return Uint8Array.from(out);
}

/**
 * Scripted MUD output. Each `write` is one piece of the wire (compressed
 * while compression is on); the helpers return telnet bytes and record what
 * the decoder must make of them: the visible text (lines joined with line
 * feeds, escape sequences and carriage returns removed), the subnegotiations,
 * and the bytes the decoder must send back. The decoder's core is assumed to
 * agree to GMCP (201) and nothing else it is asked about.
 */
export class Script {
  readonly pieces: Uint8Array[] = [];
  readonly visible: number[] = [];
  readonly subnegotiations: string[] = [];
  readonly replies: number[] = [];
  readonly #z: Zlib;
  #def: Deflater | null = null;
  #flush: number;
  readonly #sent = new Map<string, boolean>();
  #mccp2 = false;
  #ttype = 0;

  constructor(z: Zlib, flush = z.constants.Z_SYNC_FLUSH) {
    this.#z = z;
    this.#flush = flush;
  }

  async write(...parts: Uint8Array[]): Promise<void> {
    const bytes = concat(parts);
    this.pieces.push(this.#def ? await this.#def.write(bytes, this.#flush) : bytes);
  }
  /** Writes raw wire bytes even while compressing (for tests that cut a stream by hand). */
  raw(bytes: Uint8Array): void {
    this.pieces.push(bytes);
  }
  startMccp(): Promise<void> {
    if (this.#def) throw new Error("already compressing");
    this.pieces.push(Uint8Array.from([IAC, SB, 86, IAC, SE]));
    this.#def = new Deflater(this.#z);
    return Promise.resolve();
  }
  async endMccp(): Promise<void> {
    this.pieces.push(await this.#def!.end());
    this.#def = null;
  }
  bytes(): Uint8Array {
    return concat(this.pieces);
  }

  /** Text from a string of bytes: IAC doubled on the wire; colour codes, CR and NUL invisible. */
  text(s: string): Uint8Array {
    const seen = s.replace(new RegExp("\x1b\\[[0-9;:]*m", "g"), "").replace(/[\r\0]/g, "");
    for (const ch of seen) this.visible.push(ch.charCodeAt(0));
    return escapeIac(latin1(s));
  }
  /** Text whose characters are encoded as UTF-8 bytes. */
  textUtf8(s: string): Uint8Array {
    const b = utf8(s);
    for (const c of b) if (c !== 13) this.visible.push(c);
    return escapeIac(b);
  }
  gmcp(message: string | Uint8Array): Uint8Array {
    const data = typeof message === "string" ? utf8(message) : message;
    this.subnegotiations.push(`201 ${String.fromCharCode(...data)}`);
    return concat([Uint8Array.from([IAC, SB, 201]), escapeIac(data), Uint8Array.from([IAC, SE])]);
  }
  subneg(option: number, data: number[], terminator = SE): Uint8Array {
    const d = Uint8Array.from(data);
    if (option === 24) {
      if (d[0] === 1) {
        // The default setting, "mushclient", goes out as this client's name.
        const names = ["WebMUSH", "ANSI", "MTTS 265"];
        const name = names[this.#ttype]!;
        if (this.#ttype < 2) this.#ttype++;
        this.replies.push(IAC, SB, 24, 0, ...latin1(name), IAC, SE);
      }
    } else {
      this.subnegotiations.push(`${option} ${String.fromCharCode(...d)}`);
    }
    return concat([
      Uint8Array.from([IAC, SB, option]),
      escapeIac(d),
      Uint8Array.from([IAC, terminator]),
    ]);
  }
  #reply(verb: number, option: number): void {
    const key = `${verb} ${option}`;
    const opposite = `${
      verb === DO ? DONT : verb === DONT ? DO : verb === WILL ? WONT : WILL
    } ${option}`;
    if (this.#sent.get(key)) return;
    this.#sent.set(key, true);
    this.#sent.set(opposite, false);
    this.replies.push(IAC, verb, option);
  }
  will(option: number): Uint8Array {
    if (option === 86) {
      this.#reply(DO, option);
      this.#mccp2 = true;
    } else if (option === 85) {
      this.#reply(this.#mccp2 ? DONT : DO, option);
    } else if ([1, 3, 42, 102, 201].includes(option)) {
      this.#reply(DO, option);
    } else {
      this.#reply(DONT, option);
    }
    return Uint8Array.from([IAC, WILL, option]);
  }
  wont(option: number): Uint8Array {
    this.#reply(DONT, option);
    return Uint8Array.from([IAC, WONT, option]);
  }
  do(option: number): Uint8Array {
    if (option === 24) this.#ttype = 0;
    this.#reply([1, 3, 24, 42, 102].includes(option) ? WILL : WONT, option);
    return Uint8Array.from([IAC, DO, option]);
  }
  dont(option: number): Uint8Array {
    if (option === 24) this.#ttype = 0;
    this.#reply(WONT, option);
    return Uint8Array.from([IAC, DONT, option]);
  }
  command(c: number): Uint8Array {
    return Uint8Array.from([IAC, c]);
  }
}
