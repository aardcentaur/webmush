// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The decoder: bytes from the wire in, lines and telnet events out, as
// MUSHclient's byte loop does it (its `DisplayMsg` and the telnet phases,
// ANSI interpretation and MCCP handling it calls). The interface and the
// rules it keeps are described in engine/api/net.ts.
//
// One byte at a time, with a "phase" saying how far through an escape
// sequence or telnet command the stream is, so that anything may be split
// anywhere between chunks, including across the start and end of compressed
// data. Where MUSHclient's behaviour depends on how the bytes happened to be
// split into packets, the decoder behaves as if everything had arrived in one
// packet, so that chunk boundaries never change the result.

import type { Bytes } from "../../protocol/envelope.ts";
import type { Run } from "../../protocol/lines.ts";
import type {
  CreateDecoder,
  DecodedLine,
  Decoder,
  DecoderEvents,
  DecoderSettings,
  DecoderStats,
  LineEnd,
  StreamError,
  TelnetVerb,
} from "../api/net.ts";
import {
  ACTIONTYPE,
  BLACK,
  BLINK,
  COLOUR_CUSTOM,
  COLOUR_RGB,
  COLOURTYPE,
  HILITE,
  INVERSE,
  STRIKEOUT,
  STYLE_BITS,
  styleColours,
  UNDERLINE,
  WHITE,
} from "./colours.ts";
import { Inflater } from "./inflate.ts";
import { wireTerminalType } from "./terminal-type.ts";

// Telnet commands (RFC 854, RFC 885).
const IAC = 255;
const DONT = 254;
const DO = 253;
const WONT = 252;
const WILL = 251;
const SB = 250;
const GA = 249;
const SE = 240;
const EOR = 239;

// Telnet options MUSHclient handles itself.
const OPT_ECHO = 1;
const OPT_SGA = 3;
const OPT_TTYPE = 24;
const OPT_EOR = 25;
const OPT_NAWS = 31;
const OPT_CHARSET = 42;
const OPT_COMPRESS = 85;
const OPT_COMPRESS2 = 86;
const OPT_MXP = 91;
const OPT_MUD_SPECIFIC = 102;

const ESC = 0x1b;
const LF = 10;
const CR = 13;
const TAB = 9;
const BEL = 7;

// Phases: where the byte stream is inside a sequence.
const NONE = 0;
const HAVE_ESC = 1;
const DOING_CODE = 2;
const HAVE_IAC = 3;
const HAVE_WILL = 4;
const HAVE_WONT = 5;
const HAVE_DO = 6;
const HAVE_DONT = 7;
const HAVE_SB = 8;
const HAVE_SUBNEGOTIATION = 9;
const HAVE_SUBNEGOTIATION_IAC = 10;
const HAVE_COMPRESS = 11;
const HAVE_COMPRESS_WILL = 12;
const HAVE_UTF8 = 13;
// The ANSI phases, all handled by `#phaseAnsi`.
const FG256_START = 14; // ESC[38;
const FG256_FINISH = 15; // ESC[38;5;
const BG256_START = 16; // ESC[48;
const BG256_FINISH = 17; // ESC[48;5;
const FG24B = 18; // ESC[38;2;
const FG24BR = 19; // ESC[38;2;r;
const FG24BG = 20; // ESC[38;2;r;g;
const FG24BB = 21; // ESC[38;2;r;g;b
const BG24B = 22; // ESC[48;2;
const BG24BR = 23;
const BG24BG = 24;
const BG24BB = 25;

/** Windows-1252 bytes 0x80 to 0x9F as Unicode; every other byte is its own code point. */
const CP1252 = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152,
  0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122,
  0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
const UTF8_NAME = ascii("UTF-8");
const ASCII_NAME = ascii("US-ASCII");
const ANSI_NAME = ascii("ANSI");

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Is a sequence of UTF-8 bytes (lead plus the continuation bytes its lead promised) valid, as PCRE checks it? */
function validUtf8(seq: readonly number[]): boolean {
  const lead = seq[0]!;
  const second = seq[1]!;
  if (seq.length === 2) return lead >= 0xc2; // 0xC0 and 0xC1 can only be overlong
  if (seq.length === 3) {
    if (lead === 0xe0 && second < 0xa0) return false; // overlong
    if (lead === 0xed && second >= 0xa0) return false; // surrogate
    return true;
  }
  if (lead === 0xf0 && second < 0x90) return false; // overlong
  if (lead === 0xf4 && second > 0x8f) return false; // above U+10FFFF
  return lead <= 0xf4;
}

/** One of MUSHclient's style items: colour numbers as stored (by colour type), and its length in bytes. */
interface Style {
  flags: number;
  fore: number;
  back: number;
  len: number;
}

class TelnetDecoder implements Decoder {
  #s: DecoderSettings;
  readonly #ev: DecoderEvents;
  #plain = new Uint8Array(256); // bytes that, in phase NONE, are just added to the line

  // Byte-loop state.
  #phase = NONE;
  #code = 0;
  #sbType = 0;
  #sb = new Uint8Array(64);
  #sbLen = 0;
  #utf8Seq: number[] = [];
  #utf8Left = 0;
  #pendingCR = false;

  // Telnet state: what this side has sent, so it never repeats itself.
  readonly #sentDo = new Uint8Array(256);
  readonly #sentDont = new Uint8Array(256);
  readonly #sentWill = new Uint8Array(256);
  readonly #sentWont = new Uint8Array(256);
  #ttype = 0;
  #mccp2Agreed = false;
  #compressReady = false; // a WILL COMPRESS or COMPRESS2 arrived with compression allowed
  #compressing = false;
  #compressStarted = false; // set by the byte loop; the packet loop hands the rest to the inflater
  #inflater: Inflater | null = null;
  #nawsWanted = false;
  #failed = false;
  #stats = { mccpVersion: 0 as 0 | 1 | 2, compressedBytes: 0, inflatedBytes: 0, inflateMs: 0 };
  /** Time spent handling inflated bytes during the inflater's present call, which is not its own. */
  #handlingMs = 0;

  // The open line.
  #text = new Uint8Array(256);
  #len = 0;
  #styles: Style[];
  #dirty = false;
  #reportedNonEmpty = false;
  // The style the next MUD line starts with: the last one an ANSI code set.
  #remFlags: number;
  #remFore: number;
  #remBack: number;

  constructor(settings: DecoderSettings, events: DecoderEvents) {
    this.#s = { ...settings };
    this.#ev = events;
    this.#setPlain();
    if (settings.custom16IsDefaultColour) {
      this.#remFlags = COLOUR_CUSTOM;
      this.#remFore = 15;
      this.#remBack = 15;
    } else {
      this.#remFlags = 0;
      this.#remFore = WHITE;
      this.#remBack = BLACK;
    }
    this.#styles = [{ flags: this.#remFlags, fore: this.#remFore, back: this.#remBack, len: 0 }];
  }

  get settings(): DecoderSettings {
    return this.#s;
  }
  get compressing(): boolean {
    return this.#compressing;
  }
  get failed(): boolean {
    return this.#failed;
  }
  get stats(): DecoderStats {
    return { ...this.#stats };
  }

  configure(changes: Partial<DecoderSettings>): void {
    const before = this.#s;
    this.#s = { ...before, ...changes };
    this.#setPlain();
    // MUSHclient sends the window size again whenever the wrap column or the
    // output window's height changes while the MUD wants it.
    if (this.#s.wrapColumn !== before.wrapColumn || this.#s.windowRows !== before.windowRows) {
      this.windowSize(this.#s.wrapColumn, this.#s.windowRows);
    }
  }

  resetStyle(): void {
    this.#interpretAnsi(0);
  }

  #setPlain(): void {
    const p = this.#plain;
    p.fill(1);
    for (const c of [0, BEL, TAB, LF, CR, ESC, IAC]) p[c] = 0;
    if (this.#s.utf8) p.fill(0, 0x80, 0x100);
  }

  // ---- input ----

  feed(bytes: Bytes): void {
    let data: Uint8Array | null = bytes;
    while (data !== null && data.length > 0 && !this.#failed) {
      if (this.#compressing) {
        const inf = this.#inflater!;
        this.#handlingMs = 0;
        const began = performance.now();
        const r = inf.push(data);
        this.#stats.inflateMs += Math.max(0, performance.now() - began - this.#handlingMs);
        this.#stats.compressedBytes += r.next;
        if (r.status === "error") {
          this.#fail({ kind: "compressed-data", message: r.message ?? "corrupt compressed data" });
          break;
        }
        if (r.status === "end") {
          this.#compressing = false;
          this.#ev.compressionEnded();
          data = data.subarray(r.next);
          continue;
        }
        data = null;
      } else {
        data = this.#packet(data);
      }
    }
    if (!this.#failed) this.#reportOpen();
  }

  /** Decompressed output, piece by piece. */
  #inflated = (bytes: Uint8Array): void => {
    this.#stats.inflatedBytes += bytes.length;
    const began = performance.now();
    if (!this.#failed) this.#packet(bytes);
    this.#handlingMs += performance.now() - began;
  };

  /**
   * One piece of plain data through the byte loop. Returns the rest of the
   * piece when compression starts inside it, otherwise null.
   */
  #packet(bytes: Uint8Array): Uint8Array | null {
    let p = bytes;
    if (this.#ev.packet) {
      const r = this.#ev.packet(p);
      if (r !== undefined) p = r;
    }
    const n = p.length;
    const plain = this.#plain;
    let i = 0;
    while (i < n) {
      if (this.#failed) return null;
      const c = p[i]!;
      if (this.#phase === NONE && plain[c] && !this.#pendingCR) {
        let j = i + 1;
        while (j < n && plain[p[j]!]) j++;
        this.#append(p, i, j);
        i = j;
        continue;
      }
      this.#step(c);
      i++;
      if (this.#compressStarted) {
        this.#compressStarted = false;
        return p.subarray(i);
      }
    }
    return null;
  }

  /** One byte that is not plain text in phase NONE: MUSHclient's `DisplayMsg` loop body. */
  #step(byte: number): void {
    let c = byte;
    if (this.#pendingCR) {
      // MUSHclient looks at the byte after a carriage return to decide
      // whether it clears the line; that byte is this one.
      this.#pendingCR = false;
      if (c !== LF) this.#clearLine();
    }
    // A byte without the high bit ends a UTF-8 sequence early.
    if (this.#phase === HAVE_UTF8 && (c & 0x80) === 0) this.#badUtf8();

    // Line feed, carriage return, escape, IAC (and a zero byte, which C's
    // `strchr` also finds) end any escape sequence or telnet command except
    // inside a subnegotiation, and except the second IAC of `IAC IAC`.
    const ph = this.#phase;
    if (
      ph !== HAVE_SB &&
      ph !== HAVE_SUBNEGOTIATION &&
      ph !== HAVE_SUBNEGOTIATION_IAC &&
      !(ph === HAVE_IAC && c === IAC) &&
      (c === LF || c === CR || c === ESC || c === IAC || c === 0)
    ) {
      this.#phase = NONE;
    }

    switch (this.#phase) {
      case NONE:
        break;
      case HAVE_ESC:
        // ESC [ starts a code; any other byte after ESC is dropped.
        if (c === 0x5b) {
          this.#phase = DOING_CODE;
          this.#code = 0;
        } else {
          this.#phase = NONE;
        }
        return;
      case HAVE_UTF8:
        this.#phaseUtf8(c);
        return;
      case HAVE_IAC:
        if (c !== IAC) {
          c = this.#phaseIac(c);
          if (c === 0) return;
        }
        break;
      case HAVE_WILL:
        this.#phaseWill(c);
        return;
      case HAVE_WONT:
        this.#phaseWont(c);
        return;
      case HAVE_DO:
        this.#phaseDo(c);
        return;
      case HAVE_DONT:
        this.#phaseDont(c);
        return;
      case HAVE_SB:
        // IAC SB COMPRESS is MCCP version 1, whose start sequence has no IAC before its SE.
        if (c === OPT_COMPRESS) {
          this.#phase = HAVE_COMPRESS;
        } else {
          this.#sbType = c;
          this.#sbLen = 0;
          this.#phase = HAVE_SUBNEGOTIATION;
        }
        return;
      case HAVE_SUBNEGOTIATION:
        if (c === IAC) this.#phase = HAVE_SUBNEGOTIATION_IAC;
        else this.#sbPush(c);
        return;
      case HAVE_SUBNEGOTIATION_IAC:
        this.#phaseSubnegotiationIac(c);
        return;
      case HAVE_COMPRESS:
        this.#phase = c === WILL ? HAVE_COMPRESS_WILL : NONE;
        return;
      case HAVE_COMPRESS_WILL:
        if (c === SE) {
          // MUSHclient leaves the phase as it is when version 1 starts, so
          // the first decompressed byte is swallowed by this phase unless it
          // is one of the bytes that end every sequence.
          this.#startCompression(1);
        } else {
          this.#phase = NONE;
        }
        return;
      default:
        this.#phaseAnsi(c);
        return;
    }

    // Phase NONE, the second IAC of IAC IAC, or a go-ahead turned into a line feed.
    if (this.#s.utf8 && (c & 0x80) !== 0 && (c !== IAC || this.#phase === HAVE_IAC)) {
      // Hold back a UTF-8 character until it has arrived completely.
      this.#utf8Seq = [c];
      this.#phase = HAVE_UTF8;
      if ((c & 0xe0) === 0xc0) this.#utf8Left = 1;
      else if ((c & 0xf0) === 0xe0) this.#utf8Left = 2;
      else if ((c & 0xf8) === 0xf0) this.#utf8Left = 3;
      else this.#badUtf8();
      return;
    }

    switch (c) {
      case LF:
        this.#finish(byte === LF ? "newline" : "go-ahead");
        return;
      case CR:
        if (this.#s.carriageReturnClearsLine) this.#pendingCR = true;
        return;
      case BEL:
        this.#ev.bell();
        return;
      case TAB: {
        // Passed through for the core, which expands it from the start of the
        // wrapped screen line as MUSHclient does; or expanded here to the next
        // multiple of 8, counted from the start of the whole line.
        if (this.#s.tabs === "pass") {
          this.#add(TAB);
          return;
        }
        const spaces = ((this.#len + 8) & ~7) - this.#len;
        for (let k = 0; k < spaces; k++) this.#add(0x20);
        return;
      }
      case ESC:
        this.#phase = HAVE_ESC;
        return;
      case IAC:
        if (this.#phase === HAVE_IAC) {
          this.#add(IAC);
          this.#phase = NONE;
        } else {
          this.#phase = HAVE_IAC;
        }
        return;
      case 0:
        return; // MUSHclient adds bytes as C strings: a zero byte adds nothing
      default:
        this.#add(c);
    }
  }

  // ---- telnet ----

  /** IAC x, x not IAC. Returns a byte to process as text (a line feed for a converted go-ahead) or 0. */
  #phaseIac(c: number): number {
    let out = 0;
    this.#phase = NONE;
    switch (c) {
      case EOR:
      case GA:
        if (this.#s.convertGaToNewline) out = LF;
        this.#ev.goAhead(c === GA ? "GA" : "EOR");
        break;
      case SB:
        this.#phase = HAVE_SB;
        break;
      case WILL:
        this.#phase = HAVE_WILL;
        break;
      case WONT:
        this.#phase = HAVE_WONT;
        break;
      case DO:
        this.#phase = HAVE_DO;
        break;
      case DONT:
        this.#phase = HAVE_DONT;
        break;
      default:
        break; // SE, NOP, DM, BRK, IP, AO, AYT, EC, EL and unknown commands: ignored
    }
    return out;
  }

  #sendBytes(bytes: number[] | Uint8Array): void {
    this.#ev.send(Uint8Array.from(bytes));
  }

  // MUSHclient's Send_IAC_DO and its siblings: never send the same answer twice in a row.
  #sendDo(c: number): void {
    if (this.#sentDo[c]) return;
    this.#sendBytes([IAC, DO, c]);
    this.#sentDo[c] = 1;
    this.#sentDont[c] = 0;
  }
  #sendDont(c: number): void {
    if (this.#sentDont[c]) return;
    this.#sendBytes([IAC, DONT, c]);
    this.#sentDont[c] = 1;
    this.#sentDo[c] = 0;
  }
  #sendWill(c: number): void {
    if (this.#sentWill[c]) return;
    this.#sendBytes([IAC, WILL, c]);
    this.#sentWill[c] = 1;
    this.#sentWont[c] = 0;
  }
  #sendWont(c: number): void {
    if (this.#sentWont[c]) return;
    this.#sendBytes([IAC, WONT, c]);
    this.#sentWont[c] = 1;
    this.#sentWill[c] = 0;
  }

  #received(verb: TelnetVerb, c: number): void {
    this.#phase = NONE;
    this.#ev.negotiation(verb, c);
  }

  /** IAC WILL x: MUSHclient's `Phase_WILL`. */
  #phaseWill(c: number): void {
    this.#received("WILL", c);
    switch (c) {
      case OPT_COMPRESS2:
      case OPT_COMPRESS:
        if (this.#s.disableCompression) {
          this.#sendDont(c);
        } else {
          this.#compressReady = true;
          // Agree to version 1 only if version 2 has not been agreed.
          if (c === OPT_COMPRESS && this.#mccp2Agreed) {
            this.#sendDont(c);
          } else {
            this.#sendDo(c);
            if (c === OPT_COMPRESS2) this.#mccp2Agreed = true;
          }
        }
        break;
      case OPT_SGA:
      case OPT_MUD_SPECIFIC:
      case OPT_CHARSET:
        this.#sendDo(c);
        break;
      case OPT_ECHO:
        if (this.#s.noEchoOff) {
          this.#sendDont(c);
        } else {
          this.#ev.echo(false);
          this.#sendDo(c);
        }
        break;
      case OPT_MXP:
        this.#sendDont(c); // MXP is not supported: answered as with "use MXP: never"
        break;
      case OPT_EOR:
        if (this.#s.convertGaToNewline) this.#sendDo(c);
        else this.#sendDont(c);
        break;
      default:
        if (this.#ev.telnetRequest(c, "WILL")) {
          this.#sendDo(c);
          this.#ev.telnetRequest(c, "SENT_DO");
        } else {
          this.#sendDont(c);
        }
    }
  }

  /** IAC WONT x: MUSHclient's `Phase_WONT`. */
  #phaseWont(c: number): void {
    this.#received("WONT", c);
    if (c === OPT_ECHO && !this.#s.noEchoOff) this.#ev.echo(true);
    this.#sendDont(c);
  }

  /** IAC DO x: MUSHclient's `Phase_DO`. */
  #phaseDo(c: number): void {
    this.#received("DO", c);
    switch (c) {
      case OPT_SGA:
      case OPT_MUD_SPECIFIC:
      case OPT_ECHO:
      case OPT_CHARSET:
        this.#sendWill(c);
        break;
      case OPT_TTYPE:
        this.#ttype = 0; // terminal-type answers start again from the first
        this.#sendWill(c);
        break;
      case OPT_NAWS:
        if (this.#s.naws) {
          this.#sendWill(c);
          this.#nawsWanted = true;
          this.windowSize(this.#s.wrapColumn, this.#s.windowRows);
        } else {
          this.#sendWont(c);
        }
        break;
      case OPT_MXP:
        this.#sendWont(c);
        break;
      default:
        if (this.#ev.telnetRequest(c, "DO")) {
          this.#sendWill(c);
          this.#ev.telnetRequest(c, "SENT_WILL");
        } else {
          this.#sendWont(c);
        }
    }
  }

  /** IAC DONT x: MUSHclient's `Phase_DONT`. */
  #phaseDont(c: number): void {
    this.#received("DONT", c);
    this.#sendWont(c);
    if (c === OPT_TTYPE) this.#ttype = 0;
  }

  #sbPush(c: number): void {
    if (this.#sbLen === this.#sb.length) {
      const bigger = new Uint8Array(this.#sb.length * 2);
      bigger.set(this.#sb);
      this.#sb = bigger;
    }
    this.#sb[this.#sbLen++] = c;
  }

  /** IAC SB x data IAC c: `IAC IAC` is one 255; anything else ends it (MUSHclient's `Phase_SUBNEGOTIATION_IAC`). */
  #phaseSubnegotiationIac(c: number): void {
    if (c === IAC) {
      this.#sbPush(IAC);
      this.#phase = HAVE_SUBNEGOTIATION;
      return;
    }
    this.#phase = NONE;
    const data = this.#sb.slice(0, this.#sbLen);
    this.#ev.subnegotiationData?.(this.#sbType, data);
    switch (this.#sbType) {
      case OPT_COMPRESS2:
        this.#startCompression(2);
        break;
      case OPT_MXP:
        break; // MXP is not supported
      case OPT_TTYPE:
        this.#terminalType(data);
        break;
      case OPT_CHARSET:
        this.#charset(data);
        break;
      default:
        this.#ev.subnegotiation(this.#sbType, data);
    }
  }

  /**
   * IAC SB TTYPE SEND IAC SE: MUSHclient's `Handle_TELOPT_TERMINAL_TYPE`, MTTS's three answers. The
   * first names this client where the world's setting names MUSHclient (`wireTerminalType`).
   */
  #terminalType(data: Uint8Array): void {
    if (data[0] !== 1) return; // not SEND
    let name: Uint8Array;
    if (this.#ttype === 0) {
      name = wireTerminalType(this.#s.terminalIdentification).subarray(0, 20);
      this.#ttype++;
    } else if (this.#ttype === 1) {
      name = ANSI_NAME;
      this.#ttype++;
    } else {
      // ANSI 1, 256 colours 8, true colour 256; UTF-8 4; TLS 2048.
      const mtts = 265 | (this.#s.utf8 ? 4 : 0) | (this.#s.tls ? 2048 : 0);
      name = ascii(`MTTS ${mtts}`);
    }
    this.#sendBytes([IAC, SB, OPT_TTYPE, 0, ...name, IAC, SE]);
  }

  /** IAC SB CHARSET REQUEST delim names IAC SE (RFC 2066): MUSHclient's `Handle_TELOPT_CHARSET`. */
  #charset(data: Uint8Array): void {
    if (data.length < 3 || data[0] !== 1) return;
    const delim = data[1]!;
    const want = this.#s.utf8 ? UTF8_NAME : ASCII_NAME;
    let found = false;
    let start = 2;
    for (let i = 2; i <= data.length; i++) {
      if (i < data.length && data[i] !== delim) continue;
      if (sameBytes(data.subarray(start, i), want)) {
        found = true;
        this.#sendBytes([IAC, SB, OPT_CHARSET, 2, ...want, IAC, SE]); // ACCEPTED
      }
      start = i + 1;
    }
    if (!found) this.#sendBytes([IAC, SB, OPT_CHARSET, 3, IAC, SE]); // REJECTED
  }

  windowSize(columns: number, rows: number): void {
    if (!this.#nawsWanted || this.#failed) return;
    // RFC 1073; MUSHclient sends the four size bytes without doubling an IAC among them.
    this.#sendBytes([
      IAC,
      SB,
      OPT_NAWS,
      (columns >>> 8) & 0xff,
      columns & 0xff,
      (rows >>> 8) & 0xff,
      rows & 0xff,
      IAC,
      SE,
    ]);
  }

  #startCompression(version: 1 | 2): void {
    this.#stats.mccpVersion = version;
    if (!this.#compressReady) {
      this.#fail({
        kind: "compression-unavailable",
        message: "Cannot process compressed output. World closed.",
      });
      return;
    }
    // Already decompressing: a start marker inside compressed data. No real
    // server sends one; it is ignored.
    if (this.#compressing) return;
    if (this.#inflater) this.#inflater.reset();
    else this.#inflater = new Inflater(this.#inflated);
    this.#compressing = true;
    this.#compressStarted = true;
    this.#ev.compressionStarted(version);
  }

  #fail(error: StreamError): void {
    this.#failed = true;
    this.#compressing = false;
    this.#ev.streamError(error);
  }

  // ---- UTF-8 ----

  /** A continuation byte of a UTF-8 character: MUSHclient's `Phase_UTF8`. */
  #phaseUtf8(c: number): void {
    this.#utf8Seq.push(c);
    if ((c & 0xc0) !== 0x80) {
      this.#badUtf8();
      return;
    }
    if (--this.#utf8Left > 0) return;
    if (!validUtf8(this.#utf8Seq)) {
      this.#badUtf8();
      return;
    }
    for (const b of this.#utf8Seq) this.#add(b);
    this.#utf8Seq = [];
    this.#phase = NONE;
  }

  /**
   * Bytes that are not valid UTF-8 are taken as Windows-1252 and added as
   * the UTF-8 for that character (MUSHclient's `OutputBadUTF8characters`,
   * which uses the Windows code page).
   */
  #badUtf8(): void {
    for (const b of this.#utf8Seq) {
      const u = b >= 0x80 && b < 0xa0 ? CP1252[b - 0x80]! : b;
      if (u < 0x80) {
        if (u !== 0) this.#add(u);
      } else if (u < 0x800) {
        this.#add(0xc0 | (u >> 6));
        this.#add(0x80 | (u & 0x3f));
      } else {
        this.#add(0xe0 | (u >> 12));
        this.#add(0x80 | ((u >> 6) & 0x3f));
        this.#add(0x80 | (u & 0x3f));
      }
    }
    this.#utf8Seq = [];
    this.#phase = NONE;
  }

  // ---- ANSI ----

  /** Inside ESC [ ...: MUSHclient's `Phase_ANSI`. */
  #phaseAnsi(c: number): void {
    if (c >= 0x30 && c <= 0x39) {
      this.#code = (this.#code * 10 + (c - 0x30)) | 0;
    } else if (c === 0x6d) {
      // m
      this.#interpretCode();
      this.#phase = NONE;
    } else if (c === 0x3b || c === 0x3a) {
      // ; or :
      this.#interpretCode();
      this.#code = 0;
    } else {
      // Anything else ends the sequence and is dropped. This includes `z`,
      // MXP's line-mode code, which does nothing since MXP is not supported.
      this.#phase = NONE;
    }
  }

  #interpretCode(): void {
    if (this.#phase === DOING_CODE) this.#interpretAnsi(this.#code);
    else this.#interpret256(this.#code);
  }

  #tail(): Style {
    return this.#styles[this.#styles.length - 1]!;
  }

  /** One SGR number: MUSHclient's `InterpretANSIcode`. */
  #interpretAnsi(code: number): void {
    if (code === 38) {
      this.#phase = FG256_START;
      return;
    }
    if (code === 48) {
      this.#phase = BG256_START;
      return;
    }
    const s = this.#s;
    const t = s.colours;
    const old = this.#tail();
    let flags = old.flags & STYLE_BITS;
    let fore = old.fore;
    let back = old.back;
    const isFore = code >= 30 && code <= 37;
    const isBack = code >= 40 && code <= 47;

    // A custom colour becomes RGB before an ANSI colour changes part of it.
    if (
      (flags & COLOURTYPE) === COLOUR_CUSTOM &&
      (isFore || isBack || code === 39 || code === 49)
    ) {
      [fore, back] = styleColours(old.flags, old.fore, old.back, s);
      flags = (flags & ~COLOURTYPE) | COLOUR_RGB;
    }

    if ((flags & COLOURTYPE) === COLOUR_RGB) {
      // In RGB mode the colour is looked up now, not when drawn.
      if (isFore || code === 39) {
        const i = code === 39 ? WHITE : code - 30;
        if (flags & INVERSE) {
          back = s.alternativeInverse && flags & HILITE ? t.bold[i]! : t.normal[i]!;
        } else if (s.custom16IsDefaultColour && code === 39) {
          fore = t.customText[15]!;
        } else {
          fore = flags & HILITE ? t.bold[i]! : t.normal[i]!;
        }
      } else if (isBack || code === 49) {
        const i = code === 49 ? BLACK : code - 40;
        if (flags & INVERSE) {
          fore = s.alternativeInverse && flags & HILITE ? t.bold[i]! : t.normal[i]!;
        } else if (s.custom16IsDefaultColour && code === 49) {
          back = t.customBack[15]!;
        } else {
          back = t.normal[i]!;
        }
      }
    } else if (isFore) {
      fore = code - 30;
    } else if (isBack) {
      back = code - 40;
    } else if (code === 39) {
      if (s.custom16IsDefaultColour) {
        fore = 15;
        flags |= COLOUR_CUSTOM;
      } else {
        fore = WHITE;
      }
    } else if (code === 49) {
      if (s.custom16IsDefaultColour) {
        back = 15;
        flags |= COLOUR_CUSTOM;
      } else {
        back = BLACK;
      }
    }

    switch (code) {
      case 0: // reset: colours, colour type and attributes, but not a link's action type
        flags &= ~(STYLE_BITS & ~ACTIONTYPE);
        if (s.custom16IsDefaultColour) {
          fore = 15;
          back = 15;
          flags |= COLOUR_CUSTOM;
        } else {
          fore = WHITE;
          back = BLACK;
        }
        break;
      case 1:
        // In RGB mode a normal colour has to be made bold by hand (MUSHclient
        // looks through the first seven colours only).
        if (s.custom16IsDefaultColour && (flags & COLOURTYPE) === COLOUR_RGB && !(flags & HILITE)) {
          for (let i = 0; i < 7; i++) {
            if (fore === t.normal[i]) {
              fore = t.bold[i]!;
              break;
            }
          }
        }
        flags |= HILITE;
        break;
      case 3: // italic: drawn as MUSHclient's "blink" style
      case 5:
      case 6:
        flags |= BLINK;
        break;
      case 4:
        flags |= UNDERLINE;
        break;
      case 7:
        flags |= INVERSE;
        break;
      case 9:
        flags |= STRIKEOUT;
        break;
      case 22:
        if (s.custom16IsDefaultColour && (flags & COLOURTYPE) === COLOUR_RGB && flags & HILITE) {
          for (let i = 0; i < 7; i++) {
            if (fore === t.bold[i]) {
              fore = t.normal[i]!;
              break;
            }
          }
        }
        flags &= ~HILITE;
        break;
      case 23:
      case 25:
        flags &= ~BLINK;
        break;
      case 24:
        flags &= ~UNDERLINE;
        break;
      case 27:
        flags &= ~INVERSE;
        break;
      case 29:
        // MUSHclient's code here keeps only the strike-out bit (`&=` without
        // `~`), so "not crossed out" clears every other attribute and the
        // colour type instead. Kept, because scripts see the result.
        flags &= STRIKEOUT;
        break;
      default:
        break;
    }
    this.#changeStyle(old, flags, fore, back);
  }

  /** A number inside a 256-colour or 24-bit sequence: MUSHclient's `Interpret256ANSIcode`. */
  #interpret256(code: number): void {
    const ph = this.#phase;
    if (ph === FG256_START || ph === BG256_START) {
      const fg = ph === FG256_START;
      if (code === 5) {
        this.#code = 0;
        this.#phase = fg ? FG256_FINISH : BG256_FINISH;
      } else if (code === 2) {
        this.#code = 0;
        this.#phase = fg ? FG24B : BG24B;
      } else {
        this.#phase = NONE;
      }
      return;
    }
    if (code < 0 || code > 255) {
      this.#phase = DOING_CODE; // out of range: give up on this colour
      return;
    }
    const s = this.#s;
    const old = this.#tail();
    let flags = old.flags & STYLE_BITS;
    let fore = old.fore;
    let back = old.back;
    const fgMode = ph === FG24B || ph === FG24BR || ph === FG24BG || ph === FG24BB;

    if ((flags & COLOURTYPE) === COLOUR_CUSTOM) {
      [fore, back] = styleColours(old.flags, old.fore, old.back, s);
      flags = (flags & ~COLOURTYPE) | COLOUR_RGB;
    }

    // The colour a 24-bit component goes into (the other one when inverse),
    // starting from what that colour holds now, one component at a time.
    const intoBack = fgMode ? (flags & INVERSE) !== 0 : (flags & INVERSE) === 0;
    let p = intoBack ? back : fore;
    switch (ph) {
      case FG24B:
      case BG24B:
        flags = (flags & ~COLOURTYPE) | COLOUR_RGB;
        p = (p & 0xffff00) | code;
        this.#phase = ph === FG24B ? FG24BR : BG24BR;
        break;
      case FG24BR:
      case BG24BR:
        p = (p & 0xff00ff) | (code << 8);
        this.#phase = ph === FG24BR ? FG24BG : BG24BG;
        break;
      case FG24BG:
      case BG24BG:
        p = (p & 0x00ffff) | (code << 16);
        this.#phase = ph === FG24BG ? FG24BB : BG24BB;
        break;
      default:
        break;
    }
    if (intoBack) back = p;
    else fore = p;

    if (ph === FG256_FINISH || ph === BG256_FINISH) {
      // In RGB mode the 256-colour table is looked up now; in ANSI mode the index is kept.
      const value = (flags & COLOURTYPE) === COLOUR_RGB ? s.colours.xterm[code]! : code;
      if ((ph === FG256_FINISH) === ((flags & INVERSE) === 0)) fore = value;
      else back = value;
    }
    const now = this.#phase;
    if (now === FG256_FINISH || now === BG256_FINISH || now === FG24BB || now === BG24BB) {
      this.#phase = DOING_CODE;
    }
    this.#changeStyle(old, flags, fore, back);
  }

  /** Starts a new style if anything changed, and remembers it for the next line (`AddStyle`, `RememberStyle`). */
  #changeStyle(old: Style, flags: number, fore: number, back: number): void {
    if (flags === old.flags && fore === old.fore && back === old.back) return;
    if (old.len === 0) this.#styles.pop(); // a style with no text is replaced
    const f = flags & STYLE_BITS;
    this.#styles.push({ flags: f, fore, back, len: 0 });
    this.#remFlags = f;
    this.#remFore = fore;
    this.#remBack = back;
  }

  // ---- the line ----

  #grow(need: number): void {
    if (need <= this.#text.length) return;
    let size = this.#text.length * 2;
    while (size < need) size *= 2;
    const bigger = new Uint8Array(size);
    bigger.set(this.#text.subarray(0, this.#len));
    this.#text = bigger;
  }

  #add(b: number): void {
    this.#grow(this.#len + 1);
    this.#text[this.#len++] = b;
    this.#tail().len++;
    this.#dirty = true;
  }

  #append(p: Uint8Array, from: number, to: number): void {
    const n = to - from;
    this.#grow(this.#len + n);
    this.#text.set(p.subarray(from, to), this.#len);
    this.#len += n;
    this.#tail().len += n;
    this.#dirty = true;
  }

  /** A carriage return with `carriageReturnClearsLine`: the line is emptied, its style back to white on black. */
  #clearLine(): void {
    this.#styles = [{ flags: 0, fore: WHITE, back: BLACK, len: 0 }];
    this.#len = 0;
    this.#dirty = true;
  }

  #snapshot(): DecodedLine {
    const s = this.#s;
    const runs: Run[] = this.#styles.map((st) => {
      const [fore, back] = styleColours(st.flags, st.fore, st.back, s);
      return { length: st.len, fore, back, flags: st.flags, link: null };
    });
    return { text: this.#text.slice(0, this.#len), runs };
  }

  #newLine(): void {
    this.#len = 0;
    this.#styles = [{ flags: this.#remFlags, fore: this.#remFore, back: this.#remBack, len: 0 }];
    this.#dirty = false;
    this.#reportedNonEmpty = false;
  }

  #finish(end: LineEnd): void {
    const line = this.#snapshot();
    this.#newLine();
    this.#ev.lineFinished(line, end);
  }

  #reportOpen(): void {
    if (this.#dirty && (this.#len > 0 || this.#reportedNonEmpty)) {
      this.#reportedNonEmpty = this.#len > 0;
      this.#dirty = false;
      this.#ev.lineOpen(this.#snapshot());
    }
    this.#dirty = false;
  }

  endLine(): void {
    if (this.#failed) return;
    if (this.#pendingCR) {
      this.#pendingCR = false;
      this.#clearLine();
    }
    if (this.#len > 0) {
      this.#finish("interrupted");
      return;
    }
    // An empty line: nothing to finish. If the page was shown text for it
    // (since cleared), tell it the line is empty now.
    if (this.#reportedNonEmpty) {
      this.#reportedNonEmpty = false;
      this.#ev.lineOpen(this.#snapshot());
    }
    this.#newLine();
  }
}

/** Makes a decoder for one connection. */
export const createDecoder: CreateDecoder = (settings, events) =>
  new TelnetDecoder(settings, events);
