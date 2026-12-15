// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A streaming decompressor for the zlib format (RFC 1950) carrying DEFLATE
// data (RFC 1951), written from those two specifications. MCCP sends one
// such stream in the middle of a telnet connection, so the decompressor
// takes its input in pieces of any size, keeps every partial state between
// pieces (down to a half-read Huffman code), and says exactly which input
// byte follows the stream's last byte, the end of its Adler-32 check value,
// so that plain telnet can resume there.
//
// It lives in plain TypeScript, not in the WebAssembly module, because the
// connection must survive that module being discarded and rebuilt.
//
// Errors are results, never exceptions: a corrupt stream (including a wrong
// check value) ends with status "error" and a message. The error rules are
// those of the specifications, plus the checks the reference implementation
// makes and that a correct stream always passes: an incomplete Huffman code
// is refused (except a single code of one bit, which RFC 1951 allows for
// distances), as is a literal/length table without an end-of-block code.

/** How a call to `push` ended. */
export interface InflateResult {
  /**
   * "more": all input was used and the stream has not ended;
   * "end": the stream ended and its check value was right;
   * "error": the stream is corrupt (see `message`).
   */
  readonly status: "more" | "end" | "error";
  /**
   * For "end": the index of the first input byte after the stream (it may
   * equal `end`). For "more": `end`. For "error": where decoding stopped.
   */
  readonly next: number;
  readonly message?: string;
}

const WSIZE = 32768; // the largest distance DEFLATE can refer back
const CAP = WSIZE + 65536; // history plus room for new output between deliveries
const MAXMATCH = 258;

// Code length code order, length and distance bases and extra bits: RFC 1951 section 3.2.
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LBASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
]);
const LEXT = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DBASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DEXT = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

/**
 * A Huffman decoding table: indexed by the next `bits` input bits (first
 * bit lowest), each entry is `symbol << 4 | code length`, or 0 where no code
 * starts with those bits.
 */
interface Table {
  readonly codes: Uint16Array;
  readonly bits: number;
}

type TableKind = "code lengths" | "literal/length" | "distance";

/** Builds a canonical Huffman table (RFC 1951 section 3.2.2), or returns why the lengths are invalid. */
function buildTable(lengths: Uint8Array, count: number, kind: TableKind): Table | string {
  const blCount = new Uint16Array(16);
  let max = 0;
  for (let i = 0; i < count; i++) {
    const l = lengths[i]!;
    blCount[l]!++;
    if (l > max) max = l;
  }
  if (max === 0) return { codes: new Uint16Array(2), bits: 1 }; // no codes: any use is an error
  blCount[0] = 0;
  let left = 1;
  for (let len = 1; len <= 15; len++) {
    left = (left << 1) - blCount[len]!;
    if (left < 0) return `invalid ${kind} code: over-subscribed`;
  }
  if (left > 0 && (kind === "code lengths" || max !== 1)) {
    return `invalid ${kind} code: incomplete`;
  }
  const next = new Uint16Array(16);
  let code = 0;
  for (let len = 1; len <= 15; len++) {
    code = (code + blCount[len - 1]!) << 1;
    next[len] = code;
  }
  const size = 1 << max;
  const codes = new Uint16Array(size);
  for (let sym = 0; sym < count; sym++) {
    const len = lengths[sym]!;
    if (len === 0) continue;
    let c = next[len]!++;
    let rev = 0;
    for (let k = 0; k < len; k++) {
      rev = (rev << 1) | (c & 1);
      c >>>= 1;
    }
    const entry = (sym << 4) | len;
    for (let j = rev; j < size; j += 1 << len) codes[j] = entry;
  }
  return { codes, bits: max };
}

// The fixed codes of RFC 1951 section 3.2.6.
const FIXED_LIT = ((): Table => {
  const l = new Uint8Array(288);
  l.fill(8, 0, 144);
  l.fill(9, 144, 256);
  l.fill(7, 256, 280);
  l.fill(8, 280, 288);
  return buildTable(l, 288, "literal/length") as Table;
})();
const FIXED_DIST = ((): Table => {
  // 32 codes of 5 bits; 30 and 31 exist in the code but are refused when met.
  const l = new Uint8Array(32).fill(5);
  return buildTable(l, 32, "distance") as Table;
})();

/** Adler-32 (RFC 1950 section 8.2) continued over `buf[s..e)`. */
function adler32(adler: number, buf: Uint8Array, s: number, e: number): number {
  let a = adler & 0xffff;
  let b = adler >>> 16;
  while (s < e) {
    const stop = Math.min(e, s + 5552);
    for (; s < stop; s++) {
      a += buf[s]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Where the decoder is in the stream.
const HEAD = 0;
const BLOCK = 1;
const STORED_LEN = 2;
const STORED_NLEN = 3;
const STORED_COPY = 4;
const TABLE = 5;
const LENLENS = 6;
const CODELENS = 7;
const REPEAT = 8;
const LEN = 9;
const LENEXT = 10;
const DIST = 11;
const DISTEXT = 12;
const ALIGN = 13;
const CHECK = 14;
const DONE = 15;
const BAD = 16;

// Results of the inner steps.
const GO = 0;
const MORE = 1;
const FAIL = 2;

/**
 * One zlib stream. Feed it with `push`; decompressed bytes go to `sink` in
 * order, in pieces (each a fresh array the sink may keep), always before
 * `push` returns. Make a new one (or `reset`) for the next stream.
 */
export class Inflater {
  readonly #sink: (bytes: Uint8Array) => void;
  readonly #buf = new Uint8Array(CAP); // output history (last 32 KiB) and new output
  #wpos = 0; // next write position in #buf
  #fstart = 0; // first byte of #buf not yet delivered
  #mode = HEAD;
  #message = "";
  #bitbuf = 0;
  #bitcnt = 0;
  #inp: Uint8Array = new Uint8Array(0);
  #pos = 0;
  #end = 0;
  #last = false;
  #lt: Table = FIXED_LIT;
  #dt: Table = FIXED_DIST;
  #slen = 0;
  #nlen = 0;
  #ndist = 0;
  #ncode = 0;
  #have = 0;
  #lens = new Uint8Array(320);
  #ctab: Table = FIXED_LIT;
  #rsym = 0;
  #len = 0;
  #extra = 0;
  #dist = 0;
  #check = 0;
  #adler = 1;
  #padding = -1;
  #totalIn = 0;
  #totalOut = 0;

  constructor(sink: (bytes: Uint8Array) => void) {
    this.#sink = sink;
  }

  /** Back to the start of a new stream. */
  reset(): void {
    this.#wpos = 0;
    this.#fstart = 0;
    this.#mode = HEAD;
    this.#message = "";
    this.#bitbuf = 0;
    this.#bitcnt = 0;
    this.#last = false;
    this.#adler = 1;
    this.#padding = -1;
    this.#totalIn = 0;
    this.#totalOut = 0;
  }

  /** Compressed bytes this stream has consumed. */
  get totalIn(): number {
    return this.#totalIn;
  }
  /** Bytes it has delivered. */
  get totalOut(): number {
    return this.#totalOut;
  }
  /** Whether the stream has ended (cleanly or with an error). */
  get finished(): boolean {
    return this.#mode === DONE || this.#mode === BAD;
  }
  /** How many bits of padding followed the last block (0 to 7); -1 until known. For tests. */
  get paddingBits(): number {
    return this.#padding;
  }

  /** Decompresses `input[start..end)`. */
  push(input: Uint8Array, start = 0, end = input.length): InflateResult {
    if (this.#mode === DONE) return { status: "end", next: start };
    if (this.#mode === BAD) return { status: "error", next: start, message: this.#message };
    this.#inp = input;
    this.#pos = start;
    this.#end = end;
    const r = this.#run();
    this.#flush();
    this.#totalIn += this.#pos - start;
    this.#inp = new Uint8Array(0);
    if (r === FAIL) return { status: "error", next: this.#pos, message: this.#message };
    if (this.#mode === DONE) return { status: "end", next: this.#pos };
    return { status: "more", next: this.#pos };
  }

  #fail(message: string): number {
    this.#mode = BAD;
    this.#message = message;
    return FAIL;
  }

  /** Delivers output not yet delivered. */
  #flush(): void {
    if (this.#wpos > this.#fstart) {
      const out = this.#buf.slice(this.#fstart, this.#wpos);
      this.#adler = adler32(this.#adler, this.#buf, this.#fstart, this.#wpos);
      this.#totalOut += out.length;
      this.#fstart = this.#wpos;
      this.#sink(out);
    }
  }

  /** Delivers output and keeps only the last 32 KiB, so a whole match fits again. */
  #makeRoom(): void {
    this.#flush();
    const keep = Math.min(this.#wpos, WSIZE);
    this.#buf.copyWithin(0, this.#wpos - keep, this.#wpos);
    this.#wpos = keep;
    this.#fstart = keep;
  }

  /** Makes at least `n` bits available; false (keeping what it read) if the input ran out. */
  #need(n: number): boolean {
    while (this.#bitcnt < n) {
      if (this.#pos >= this.#end) return false;
      this.#bitbuf |= this.#inp[this.#pos++]! << this.#bitcnt;
      this.#bitcnt += 8;
    }
    return true;
  }

  #bits(n: number): number {
    const v = this.#bitbuf & ((1 << n) - 1);
    this.#bitbuf >>>= n;
    this.#bitcnt -= n;
    return v;
  }

  /** The next symbol of `t`: -1 if more input is needed, -2 for a code that does not exist. */
  #decode(t: Table): number {
    const full = this.#need(t.bits);
    const e = t.codes[this.#bitbuf & ((1 << t.bits) - 1)]!;
    const l = e & 15;
    if (l === 0) return full ? -2 : -1;
    if (l > this.#bitcnt) return -1;
    this.#bitbuf >>>= l;
    this.#bitcnt -= l;
    return e >>> 4;
  }

  #run(): number {
    for (;;) {
      switch (this.#mode) {
        case HEAD: {
          if (!this.#need(16)) return MORE;
          const cmf = this.#bits(8);
          const flg = this.#bits(8);
          if (((cmf << 8) | flg) % 31 !== 0) return this.#fail("incorrect header check");
          if ((cmf & 15) !== 8) return this.#fail("unknown compression method");
          if (cmf >>> 4 > 7) return this.#fail("invalid window size");
          if (flg & 0x20) return this.#fail("a preset dictionary is required");
          this.#mode = BLOCK;
          break;
        }
        case BLOCK: {
          if (!this.#need(3)) return MORE;
          this.#last = this.#bits(1) === 1;
          const type = this.#bits(2);
          if (type === 0) {
            this.#bits(this.#bitcnt & 7);
            this.#mode = STORED_LEN;
          } else if (type === 1) {
            this.#lt = FIXED_LIT;
            this.#dt = FIXED_DIST;
            this.#mode = LEN;
          } else if (type === 2) {
            this.#mode = TABLE;
          } else {
            return this.#fail("invalid block type");
          }
          break;
        }
        case STORED_LEN:
          if (!this.#need(16)) return MORE;
          this.#slen = this.#bits(16);
          this.#mode = STORED_NLEN;
          break;
        case STORED_NLEN: {
          if (!this.#need(16)) return MORE;
          const nlen = this.#bits(16);
          if (this.#slen !== (~nlen & 0xffff)) return this.#fail("invalid stored block lengths");
          this.#mode = STORED_COPY;
          break;
        }
        case STORED_COPY: {
          while (this.#slen > 0) {
            if (this.#wpos >= CAP) this.#makeRoom();
            if (this.#bitcnt >= 8) {
              this.#buf[this.#wpos++] = this.#bits(8);
              this.#slen--;
              continue;
            }
            if (this.#pos >= this.#end) return MORE;
            const n = Math.min(this.#slen, this.#end - this.#pos, CAP - this.#wpos);
            this.#buf.set(this.#inp.subarray(this.#pos, this.#pos + n), this.#wpos);
            this.#wpos += n;
            this.#pos += n;
            this.#slen -= n;
          }
          this.#mode = this.#last ? ALIGN : BLOCK;
          break;
        }
        case TABLE:
          if (!this.#need(14)) return MORE;
          this.#nlen = this.#bits(5) + 257;
          this.#ndist = this.#bits(5) + 1;
          this.#ncode = this.#bits(4) + 4;
          if (this.#nlen > 286 || this.#ndist > 30) {
            return this.#fail("too many length or distance symbols");
          }
          this.#have = 0;
          this.#lens.fill(0, 0, 19);
          this.#mode = LENLENS;
          break;
        case LENLENS: {
          while (this.#have < this.#ncode) {
            if (!this.#need(3)) return MORE;
            this.#lens[ORDER[this.#have++]!] = this.#bits(3);
          }
          const t = buildTable(this.#lens, 19, "code lengths");
          if (typeof t === "string") return this.#fail(t);
          this.#ctab = t;
          this.#have = 0;
          this.#mode = CODELENS;
          break;
        }
        case CODELENS: {
          const total = this.#nlen + this.#ndist;
          if (this.#have >= total) {
            const lens = this.#lens;
            if (lens[256] === 0) return this.#fail("invalid code: missing end-of-block");
            const lt = buildTable(lens, this.#nlen, "literal/length");
            if (typeof lt === "string") return this.#fail(lt);
            const dt = buildTable(lens.subarray(this.#nlen), this.#ndist, "distance");
            if (typeof dt === "string") return this.#fail(dt);
            this.#lt = lt;
            this.#dt = dt;
            this.#mode = LEN;
            break;
          }
          const sym = this.#decode(this.#ctab);
          if (sym === -1) return MORE;
          if (sym === -2) return this.#fail("invalid code lengths code");
          if (sym < 16) {
            this.#lens[this.#have++] = sym;
          } else {
            this.#rsym = sym;
            this.#mode = REPEAT;
          }
          break;
        }
        case REPEAT: {
          const sym = this.#rsym;
          if (!this.#need(sym === 16 ? 2 : sym === 17 ? 3 : 7)) return MORE;
          let value = 0;
          let count: number;
          if (sym === 16) {
            if (this.#have === 0) return this.#fail("invalid bit length repeat");
            value = this.#lens[this.#have - 1]!;
            count = 3 + this.#bits(2);
          } else if (sym === 17) {
            count = 3 + this.#bits(3);
          } else {
            count = 11 + this.#bits(7);
          }
          if (this.#have + count > this.#nlen + this.#ndist) {
            return this.#fail("invalid bit length repeat");
          }
          this.#lens.fill(value, this.#have, this.#have + count);
          this.#have += count;
          this.#mode = CODELENS;
          break;
        }
        case LEN: {
          if (this.#end - this.#pos >= 8) {
            const r = this.#fast();
            if (r === FAIL) return FAIL;
            break; // block ended, or fewer than 8 bytes left
          }
          if (this.#wpos > CAP - MAXMATCH) this.#makeRoom();
          const sym = this.#decode(this.#lt);
          if (sym === -1) return MORE;
          if (sym === -2) return this.#fail("invalid literal/length code");
          if (sym < 256) {
            this.#buf[this.#wpos++] = sym;
          } else if (sym === 256) {
            this.#mode = this.#last ? ALIGN : BLOCK;
          } else if (sym > 285) {
            return this.#fail("invalid literal/length code");
          } else {
            this.#len = LBASE[sym - 257]!;
            this.#extra = LEXT[sym - 257]!;
            this.#mode = LENEXT;
          }
          break;
        }
        case LENEXT:
          if (!this.#need(this.#extra)) return MORE;
          this.#len += this.#bits(this.#extra);
          this.#mode = DIST;
          break;
        case DIST: {
          const sym = this.#decode(this.#dt);
          if (sym === -1) return MORE;
          if (sym === -2 || sym >= 30) return this.#fail("invalid distance code");
          this.#dist = DBASE[sym]!;
          this.#extra = DEXT[sym]!;
          this.#mode = DISTEXT;
          break;
        }
        case DISTEXT: {
          if (!this.#need(this.#extra)) return MORE;
          const dist = this.#dist + this.#bits(this.#extra);
          if (dist > this.#wpos) return this.#fail("invalid distance too far back");
          const buf = this.#buf;
          let w = this.#wpos;
          let from = w - dist;
          for (let k = this.#len; k > 0; k--) buf[w++] = buf[from++]!;
          this.#wpos = w;
          this.#mode = LEN;
          break;
        }
        case ALIGN:
          this.#padding = this.#bitcnt & 7;
          this.#bits(this.#padding);
          this.#have = 0;
          this.#check = 0;
          this.#mode = CHECK;
          break;
        case CHECK: {
          while (this.#have < 4) {
            if (!this.#need(8)) return MORE;
            this.#check = this.#check * 256 + this.#bits(8);
            this.#have++;
          }
          this.#flush();
          if (this.#check !== this.#adler) return this.#fail("incorrect data check");
          this.#mode = DONE;
          return GO;
        }
        default:
          return GO;
      }
    }
  }

  /**
   * Literals and matches while at least 8 input bytes remain (enough for
   * the longest literal/length code, its extra bits, the longest distance
   * code and its extra bits), so no step has to wait for input. Returns GO
   * when the block ended or input ran short, FAIL on a bad code.
   */
  #fast(): number {
    const inp = this.#inp;
    const end = this.#end - 8;
    const buf = this.#buf;
    const lcodes = this.#lt.codes;
    const lmask = (1 << this.#lt.bits) - 1;
    const dcodes = this.#dt.codes;
    const dmask = (1 << this.#dt.bits) - 1;
    let bitbuf = this.#bitbuf;
    let bitcnt = this.#bitcnt;
    let pos = this.#pos;
    let w = this.#wpos;
    let result = GO;
    while (pos <= end) {
      if (w > CAP - MAXMATCH) {
        this.#wpos = w;
        this.#makeRoom();
        w = this.#wpos;
      }
      if (bitcnt < 15) {
        bitbuf |= inp[pos++]! << bitcnt;
        bitcnt += 8;
        if (bitcnt < 15) {
          bitbuf |= inp[pos++]! << bitcnt;
          bitcnt += 8;
        }
      }
      let e = lcodes[bitbuf & lmask]!;
      let l = e & 15;
      if (l === 0) {
        result = this.#fail("invalid literal/length code");
        break;
      }
      bitbuf >>>= l;
      bitcnt -= l;
      let sym = e >>> 4;
      if (sym < 256) {
        buf[w++] = sym;
        continue;
      }
      if (sym === 256) {
        this.#mode = this.#last ? ALIGN : BLOCK;
        break;
      }
      sym -= 257;
      if (sym >= 29) {
        result = this.#fail("invalid literal/length code");
        break;
      }
      let len = LBASE[sym]!;
      let x = LEXT[sym]!;
      if (x) {
        if (bitcnt < x) {
          bitbuf |= inp[pos++]! << bitcnt;
          bitcnt += 8;
        }
        len += bitbuf & ((1 << x) - 1);
        bitbuf >>>= x;
        bitcnt -= x;
      }
      if (bitcnt < 15) {
        bitbuf |= inp[pos++]! << bitcnt;
        bitcnt += 8;
        if (bitcnt < 15) {
          bitbuf |= inp[pos++]! << bitcnt;
          bitcnt += 8;
        }
      }
      e = dcodes[bitbuf & dmask]!;
      l = e & 15;
      sym = e >>> 4;
      if (l === 0 || sym >= 30) {
        result = this.#fail("invalid distance code");
        break;
      }
      bitbuf >>>= l;
      bitcnt -= l;
      let dist = DBASE[sym]!;
      x = DEXT[sym]!;
      if (x) {
        if (bitcnt < x) {
          bitbuf |= inp[pos++]! << bitcnt;
          bitcnt += 8;
          if (bitcnt < x) {
            bitbuf |= inp[pos++]! << bitcnt;
            bitcnt += 8;
          }
        }
        dist += bitbuf & ((1 << x) - 1);
        bitbuf >>>= x;
        bitcnt -= x;
      }
      if (dist > w) {
        result = this.#fail("invalid distance too far back");
        break;
      }
      let from = w - dist;
      if (dist >= len) {
        buf.copyWithin(w, from, from + len);
        w += len;
      } else {
        for (; len > 0; len--) buf[w++] = buf[from++]!;
      }
    }
    this.#bitbuf = bitbuf;
    this.#bitcnt = bitcnt;
    this.#pos = pos;
    this.#wpos = w;
    return result;
  }
}
