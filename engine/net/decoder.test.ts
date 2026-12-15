// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The decoder's telnet answers and line assembly, checked against what
// MUSHclient's source does (telnet_phases.cpp: Phase_WILL, Phase_WONT,
// Phase_DO, Phase_DONT, Phase_SUBNEGOTIATION_IAC, Handle_TELOPT_TERMINAL_TYPE,
// Handle_TELOPT_CHARSET; doc.cpp: DisplayMsg, SendWindowSizes). Every input
// is also fed one byte at a time, and split in two at every position, and
// must give the same events.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecoderSettings, TelnetRequest } from "../api/net.ts";
import { hex, recordDecoder, show } from "./decoder-recorder.ts";

const IAC = 255,
  DONT = 254,
  DO = 253,
  WONT = 252,
  WILL = 251,
  SB = 250,
  GA = 249,
  SE = 240;
const EOR = 239;

/** Bytes from strings (one byte per character) and numbers. */
function b(...parts: (string | number | number[] | Uint8Array)[]): Uint8Array {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === "number") out.push(p);
    else if (typeof p === "string") {
      for (const ch of p) out.push(ch.charCodeAt(0));
    } else out.push(...p);
  }
  return Uint8Array.from(out);
}

type Agree = (option: number, request: TelnetRequest) => boolean;

/**
 * Decodes `input` whole, one byte at a time, and split in two at every
 * position; checks that all give the same log, and returns it.
 */
function decode(
  input: Uint8Array,
  settings: Partial<DecoderSettings> = {},
  agree?: Agree,
): string[] {
  const whole = recordDecoder(settings, agree);
  whole.decoder.feed(input);
  const bytewise = recordDecoder(settings, agree);
  for (let i = 0; i < input.length; i++) bytewise.decoder.feed(input.subarray(i, i + 1));
  assert.deepEqual(bytewise.log, whole.log, "one byte at a time");
  for (let cut = 1; cut < input.length; cut++) {
    const r = recordDecoder(settings, agree);
    r.decoder.feed(input.subarray(0, cut));
    r.decoder.feed(input.subarray(cut));
    assert.deepEqual(r.log, whole.log, `split at ${cut}`);
  }
  return whole.log;
}

const send = (...bytes: number[]) => `send ${hex(Uint8Array.from(bytes))}`;

test("IAC WILL: the options MUSHclient agrees to, refuses, or asks its plugins about", () => {
  const log = decode(
    b(
      [IAC, WILL, 86],
      [IAC, WILL, 85], // version 1 after version 2 agreed: refused
      [IAC, WILL, 3],
      [IAC, WILL, 102],
      [IAC, WILL, 1],
      [IAC, WILL, 91],
      [IAC, WILL, 25],
      [IAC, WILL, 42],
      [IAC, WILL, 201],
      [IAC, WILL, 200],
    ),
    {},
    (option) => option === 201,
  );
  assert.deepEqual(log, [
    "recv WILL 86",
    send(IAC, DO, 86),
    "recv WILL 85",
    send(IAC, DONT, 85),
    "recv WILL 3",
    send(IAC, DO, 3),
    "recv WILL 102",
    send(IAC, DO, 102),
    "recv WILL 1",
    "echo off",
    send(IAC, DO, 1),
    "recv WILL 91",
    send(IAC, DONT, 91), // MXP refused
    "recv WILL 25",
    send(IAC, DONT, 25), // end-of-record refused unless go-ahead converts to a new line
    "recv WILL 42",
    send(IAC, DO, 42),
    "recv WILL 201",
    "request 201 WILL yes",
    send(IAC, DO, 201),
    "request 201 SENT_DO",
    "recv WILL 200",
    "request 200 WILL",
    send(IAC, DONT, 200),
  ]);
});

test("MCCP version 1 is agreed when offered first; compression refused when disabled", () => {
  assert.deepEqual(decode(b([IAC, WILL, 85], [IAC, WILL, 86])), [
    "recv WILL 85",
    send(IAC, DO, 85),
    "recv WILL 86",
    send(IAC, DO, 86),
  ]);
  assert.deepEqual(
    decode(b([IAC, WILL, 86], [IAC, WILL, 25]), {
      disableCompression: true,
      convertGaToNewline: true,
    }),
    ["recv WILL 86", send(IAC, DONT, 86), "recv WILL 25", send(IAC, DO, 25)],
  );
});

test("an answer is never repeated; WONT and DONT are answered DONT and WONT", () => {
  assert.deepEqual(
    decode(
      b(
        [IAC, WILL, 3],
        [IAC, WILL, 3],
        [IAC, WONT, 3],
        [IAC, WONT, 3],
        [IAC, WILL, 3],
        [IAC, WONT, 1],
        [IAC, DONT, 1],
        [IAC, DONT, 1],
      ),
    ),
    [
      "recv WILL 3",
      send(IAC, DO, 3),
      "recv WILL 3",
      "recv WONT 3",
      send(IAC, DONT, 3),
      "recv WONT 3",
      "recv WILL 3",
      send(IAC, DO, 3),
      "recv WONT 1",
      "echo on",
      send(IAC, DONT, 1),
      "recv DONT 1",
      send(IAC, WONT, 1),
      "recv DONT 1",
    ],
  );
});

test("no_echo_off refuses to turn echo off", () => {
  assert.deepEqual(decode(b([IAC, WILL, 1], [IAC, WONT, 1]), { noEchoOff: true }), [
    "recv WILL 1",
    send(IAC, DONT, 1),
    "recv WONT 1",
  ]);
});

test("IAC DO: the options MUSHclient will do", () => {
  const log = decode(
    b(
      [IAC, DO, 3],
      [IAC, DO, 102],
      [IAC, DO, 1],
      [IAC, DO, 42],
      [IAC, DO, 24],
      [IAC, DO, 31],
      [IAC, DO, 91],
      [IAC, DO, 201],
      [IAC, DO, 202],
    ),
    {},
    (option) => option === 202,
  );
  assert.deepEqual(log, [
    "recv DO 3",
    send(IAC, WILL, 3),
    "recv DO 102",
    send(IAC, WILL, 102),
    "recv DO 1",
    send(IAC, WILL, 1),
    "recv DO 42",
    send(IAC, WILL, 42),
    "recv DO 24",
    send(IAC, WILL, 24),
    "recv DO 31",
    send(IAC, WONT, 31), // window size off by default
    "recv DO 91",
    send(IAC, WONT, 91),
    "recv DO 201",
    "request 201 DO",
    send(IAC, WONT, 201),
    "recv DO 202",
    "request 202 DO yes",
    send(IAC, WILL, 202),
    "request 202 SENT_WILL",
  ]);
});

test("window size: sent on IAC DO NAWS when the option is on, then on request", () => {
  const r = recordDecoder({ naws: true, wrapColumn: 300, windowRows: 50 });
  r.decoder.windowSize(100, 40); // not asked yet: nothing
  r.decoder.feed(b([IAC, DO, 31]));
  r.decoder.windowSize(255, 40);
  assert.deepEqual(r.log, [
    "recv DO 31",
    send(IAC, WILL, 31),
    send(IAC, SB, 31, 1, 44, 0, 50, IAC, SE), // the wrap column is the width
    send(IAC, SB, 31, 0, 255, 0, 40, IAC, SE), // 255 not doubled, as MUSHclient sends it
  ]);
});

test("terminal type: name, ANSI, then MTTS for ever; IAC DO and IAC DONT start again", () => {
  const ask = b([IAC, SB, 24, 1, IAC, SE]);
  const name = (s: string) => send(IAC, SB, 24, 0, ...b(s), IAC, SE);
  assert.deepEqual(decode(b(ask, ask, ask, ask, [IAC, DO, 24], ask, [IAC, DONT, 24], ask)), [
    name("WebMUSH"),
    name("ANSI"),
    name("MTTS 265"),
    name("MTTS 265"),
    "recv DO 24",
    send(IAC, WILL, 24),
    name("WebMUSH"),
    "recv DONT 24",
    send(IAC, WONT, 24),
    name("WebMUSH"),
  ]);
  // The default setting, "mushclient", is sent as this client's name; a setting
  // that begins with it keeps the rest; the cut at 20 bytes is of what is sent.
  assert.deepEqual(decode(ask, { terminalIdentification: b("MUSHclient-Acme") }), [
    name("WebMUSH-Acme"),
  ]);
  assert.deepEqual(decode(ask, { terminalIdentification: b("mushclient-0123456789abcdef") }), [
    name("WebMUSH-0123456789ab"),
  ]);
  const long = b("an-identification-longer-than-twenty");
  assert.deepEqual(
    decode(b(ask, ask, ask, [IAC, SB, 24, 0, IAC, SE]), {
      terminalIdentification: long,
      utf8: true,
      tls: true,
    }),
    [name("an-identification-lo"), name("ANSI"), name("MTTS 2317")],
  );
});

test("CHARSET: accepts the world's own character set if offered, otherwise rejects", () => {
  const req = (list: string) => b([IAC, SB, 42, 1], list, [IAC, SE]);
  assert.deepEqual(decode(req(";UTF-8;US-ASCII")), [
    send(IAC, SB, 42, 2, ...b("US-ASCII"), IAC, SE),
  ]);
  assert.deepEqual(decode(req(" UTF-8 US-ASCII"), { utf8: true }), [
    send(IAC, SB, 42, 2, ...b("UTF-8"), IAC, SE),
  ]);
  assert.deepEqual(decode(req(",utf-8,ISO-8859-1")), [send(IAC, SB, 42, 3, IAC, SE)]);
  assert.deepEqual(decode(b([IAC, SB, 42, 1, 44, IAC, SE], [IAC, SB, 42, 2, 44, 65, IAC, SE])), []);
});

test("subnegotiations: delivered whole, IAC IAC undone, any byte after IAC ends them", () => {
  const log = decode(
    b(
      [IAC, SB, 201],
      'Char.Vitals {"hp":1}',
      [IAC, SE],
      [IAC, SB, 102, 1, IAC, IAC, 0, 2, IAC, SE],
      [IAC, SB, 200, 10, 13, 27, IAC, 65], // line feed, CR and ESC are data; IAC 'A' ends it
      "after",
      [IAC, SB, 91, 1, 2, IAC, SE], // MXP: ignored
      // IAC right after SB is the option number (255), so the SE after it is data.
      [IAC, SB, IAC, SE, IAC, SE],
    ),
  );
  assert.deepEqual(log, [
    `sb 201 ${hex(b('Char.Vitals {"hp":1}'))}`,
    "sb 102 01 ff 00 02",
    "sb 200 0a 0d 1b",
    "sb 255 f0",
  ]);
});

test("go-ahead and end-of-record: an event; a line ending only when converted", () => {
  assert.deepEqual(decode(b("prompt> ", [IAC, GA], "more", [IAC, EOR], "\n")), [
    "goahead GA",
    "goahead EOR",
    `line newline "prompt> more" [12:c0c0c0/000000/000]`,
  ]);
  assert.deepEqual(
    decode(b("prompt> ", [IAC, GA], "more", [IAC, EOR]), { convertGaToNewline: true }),
    [
      "goahead GA",
      `line go-ahead "prompt> " [8:c0c0c0/000000/000]`,
      "goahead EOR",
      `line go-ahead "more" [4:c0c0c0/000000/000]`,
    ],
  );
});

test("other telnet commands are ignored; IAC IAC is a 255 byte", () => {
  assert.deepEqual(
    decode(b("a", [IAC, 241], "b", [IAC, SE], "c", [IAC, 200], "d", [IAC, IAC], "e\n")),
    [`line newline "abcd\xffe" [6:c0c0c0/000000/000]`],
  );
});

test("line endings: LF ends a line, CR is ignored, zero bytes vanish, BEL rings, tabs expand", () => {
  assert.deepEqual(decode(b("one\r\ntwo\nthr\0ee\r\r\nb\x07ell\n\tx\tab\tc\n\x08\x7f\n")), [
    `line newline "one" [3:c0c0c0/000000/000]`,
    `line newline "two" [3:c0c0c0/000000/000]`,
    `line newline "three" [5:c0c0c0/000000/000]`,
    "bell",
    `line newline "bell" [4:c0c0c0/000000/000]`,
    `line newline "        x       ab      c" [25:c0c0c0/000000/000]`,
    `line newline "\\b\x7f" [2:c0c0c0/000000/000]`,
  ]);
});

test("carriage_return_clears_line: a CR not followed by LF empties the line", () => {
  const set = { carriageReturnClearsLine: true };
  assert.deepEqual(decode(b("\x1b[31mloading 10%\rloading 20%\r\n"), set), [
    // The cleared line restarts white on black, as MUSHclient does.
    `line newline "loading 20%" [11:c0c0c0/000000/000]`,
  ]);
  assert.deepEqual(decode(b("abc\r\rd\n"), set), [`line newline "d" [1:c0c0c0/000000/000]`]);
});

test("escape sequences other than SGR are dropped as MUSHclient drops them", () => {
  // ESC x drops x; ESC [ ... ends at the first byte that is not a digit, ; : or m (that byte is dropped too).
  assert.deepEqual(decode(b("a\x1b(Bb\x1b[2Jc\x1b[?25hd\x1b[1zz\x1b[3\ne\n")), [
    `line newline "aBbc25hdz" [9:c0c0c0/000000/000]`,
    `line newline "e" [1:c0c0c0/000000/000]`,
  ]);
});

test("a telnet command interrupts an escape sequence; a line feed interrupts a telnet command", () => {
  assert.deepEqual(decode(b("a\x1b[3", [IAC, GA], "1mb", [IAC], "\nc", [IAC, WILL], "\n")), [
    "goahead GA",
    `line newline "a1mb" [4:c0c0c0/000000/000]`,
    `line newline "c" [1:c0c0c0/000000/000]`,
  ]);
});

test("the open line is reported at the end of each chunk while it changes", () => {
  const r = recordDecoder();
  r.decoder.feed(b("Name: "));
  r.decoder.feed(b("\x1b[31m"));
  r.decoder.feed(b("Bo"));
  r.decoder.feed(b("b\nHP> "));
  assert.deepEqual(
    r.opens.map((l) => show(l.text)),
    [`"Name: "`, `"Name: Bo"`, `"HP> "`],
  );
  assert.deepEqual(r.log, [`line newline "Name: Bob" [6:c0c0c0/000000/000 3:000080/000000/000]`]);
});

test("endLine finishes a non-empty open line; the next text starts a new line", () => {
  const r = recordDecoder();
  r.decoder.feed(b("\x1b[32mprompt> "));
  r.decoder.endLine();
  r.decoder.endLine(); // empty: nothing
  r.decoder.feed(b("next\n"));
  assert.deepEqual(r.log, [
    `line interrupted "prompt> " [8:008000/000000/000]`,
    `line newline "next" [4:008000/000000/000]`,
  ]);
  // Called from inside an event.
  const s = recordDecoder({}, () => false, {
    goAhead() {
      s.decoder.endLine();
    },
  });
  s.decoder.feed(b("hp> ", [IAC, GA], "x\n"));
  assert.deepEqual(s.log, [
    `line interrupted "hp> " [4:c0c0c0/000000/000]`,
    `line newline "x" [1:c0c0c0/000000/000]`,
  ]);
});

test("a cleared open line is reported empty", () => {
  const r = recordDecoder({ carriageReturnClearsLine: true });
  r.decoder.feed(b("50%"));
  r.decoder.feed(b("\rx"));
  r.decoder.feed(b("\r"));
  r.decoder.endLine();
  assert.deepEqual(
    r.opens.map((l) => show(l.text)),
    [`"50%"`, `"x"`, `""`],
  );
  assert.deepEqual(r.log, []);
});

test("the packet hook sees each piece before telnet and may replace it", () => {
  const seen: string[] = [];
  const r = recordDecoder({}, () => false, {
    packet(bytes) {
      seen.push(show(bytes));
      return bytes[0] === 0x78 ? b("replaced\n") : undefined;
    },
  });
  r.decoder.feed(b("x\n"));
  r.decoder.feed(b("kept\n"));
  r.decoder.feed(b("abc"));
  r.decoder.feed(b("abc"));
  assert.deepEqual(seen, [`"x\\n"`, `"kept\\n"`, `"abc"`, `"abc"`]);
  assert.deepEqual(r.log, [
    `line newline "replaced" [8:c0c0c0/000000/000]`,
    `line newline "kept" [4:c0c0c0/000000/000]`,
  ]);
  const empty = recordDecoder({}, () => false, { packet: () => new Uint8Array(0) });
  empty.decoder.feed(b("gone\n"));
  assert.deepEqual(empty.log, []);
});

test("UTF-8 worlds: whole characters pass; bytes that are not UTF-8 become Windows-1252 characters", () => {
  const set = { utf8: true };
  const line = (s: string) => `line newline ${show(b(s))} [${b(s).length}:c0c0c0/000000/000]`;
  assert.deepEqual(decode(b("caf\xc3\xa9 \xe2\x98\x83 \xf0\x9f\x98\x80\n"), set), [
    line("caf\xc3\xa9 \xe2\x98\x83 \xf0\x9f\x98\x80"),
  ]);
  // é alone (Windows-1252) becomes its UTF-8; an overlong C0 80 is two Windows-1252 characters;
  // a sequence cut short by ASCII; a surrogate; IAC IAC.
  assert.deepEqual(decode(b("\xe9|\xc0\x80|\xe2\x82x|\xed\xa0\x80|", [IAC, IAC], "\n"), set), [
    line(
      "\xc3\xa9|\xc3\x80\xe2\x82\xac|\xc3\xa2\xe2\x80\x9ax|\xc3\xad\xc2\xa0\xe2\x82\xac|\xc3\xbf",
    ),
  ]);
  // Without the option the bytes are untouched.
  assert.deepEqual(decode(b("\xe9\xc0\x80\n")), [line("\xe9\xc0\x80")]);
});

test("compression that was never agreed stops the decoder", () => {
  const r = recordDecoder();
  r.decoder.feed(b("a\n", [IAC, SB, 86, IAC, SE], "garbage\n"));
  r.decoder.feed(b("more\n"));
  assert.equal(r.decoder.failed, true);
  assert.deepEqual(r.log, [
    `line newline "a" [1:c0c0c0/000000/000]`,
    "error compression-unavailable Cannot process compressed output. World closed.",
  ]);
});
