// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What MUSHclient answers to every telnet option it handles itself, and to
// the ones it leaves to its plugins, as its telnet phase handlers do it
// (Phase_WILL, Phase_WONT, Phase_DO, Phase_DONT and the subnegotiation
// handlers), with each world setting that changes the answer. One row per
// case: the MUD's bytes, the settings, what the plugins say, and the bytes
// MUSHclient sends back. The decoder must send exactly those bytes.
//
// MUSHclient's own answers that the decoder gives differently on purpose
// are rows too, marked `differs`, with the reason: MXP, which WebMUSH does
// not support, is answered as with the world's "use MXP" set to "never"; and
// the first terminal-type answer names this client where the world's setting
// begins with "mushclient" (terminal-type.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecoderSettings } from "../api/net.ts";
import { hex, recordDecoder } from "./decoder-recorder.ts";
import { latin1 } from "./support.test.ts";

const IAC = 255,
  DONT = 254,
  DO = 253,
  WONT = 252,
  WILL = 251,
  SB = 250,
  SE = 240;

interface Row {
  readonly what: string;
  readonly mud: number[];
  readonly settings?: Partial<DecoderSettings>;
  /** Options the plugins agree to. */
  readonly agree?: number[];
  /** MUSHclient's answer. */
  readonly mushclient: number[];
  /** Where the decoder answers otherwise on purpose: its answer and why. */
  readonly differs?: { readonly ours: number[]; readonly why: string };
}

const sb = (opt: number, ...data: number[]) => [IAC, SB, opt, ...data, IAC, SE];
const ascii = (s: string) => Array.from(latin1(s));

const ROWS: Row[] = [
  // ---- IAC WILL
  { what: "WILL MCCP2: DO", mud: [IAC, WILL, 86], mushclient: [IAC, DO, 86] },
  { what: "WILL MCCP1: DO", mud: [IAC, WILL, 85], mushclient: [IAC, DO, 85] },
  {
    what: "WILL MCCP1 after MCCP2 agreed: DONT",
    mud: [IAC, WILL, 86, IAC, WILL, 85],
    mushclient: [IAC, DO, 86, IAC, DONT, 85],
  },
  {
    what: "WILL MCCP2 after MCCP1 agreed: DO as well",
    mud: [IAC, WILL, 85, IAC, WILL, 86],
    mushclient: [IAC, DO, 85, IAC, DO, 86],
  },
  {
    what: "WILL MCCP1 and 2 with disable_compression: DONT",
    mud: [IAC, WILL, 86, IAC, WILL, 85],
    settings: { disableCompression: true },
    mushclient: [IAC, DONT, 86, IAC, DONT, 85],
  },
  { what: "WILL SGA: DO", mud: [IAC, WILL, 3], mushclient: [IAC, DO, 3] },
  { what: "WILL 102 (Aardwolf): DO", mud: [IAC, WILL, 102], mushclient: [IAC, DO, 102] },
  { what: "WILL ECHO: DO (echo off)", mud: [IAC, WILL, 1], mushclient: [IAC, DO, 1] },
  {
    what: "WILL ECHO with no_echo_off: DONT",
    mud: [IAC, WILL, 1],
    settings: { noEchoOff: true },
    mushclient: [IAC, DONT, 1],
  },
  {
    what: "WILL MXP: DO unless use_mxp is never",
    mud: [IAC, WILL, 91],
    mushclient: [IAC, DO, 91],
    differs: { ours: [IAC, DONT, 91], why: "MXP is not supported: answered as use_mxp never" },
  },
  {
    what: "WILL EOR: DONT unless convert_ga_to_newline",
    mud: [IAC, WILL, 25],
    mushclient: [IAC, DONT, 25],
  },
  {
    what: "WILL EOR with convert_ga_to_newline: DO",
    mud: [IAC, WILL, 25],
    settings: { convertGaToNewline: true },
    mushclient: [IAC, DO, 25],
  },
  { what: "WILL CHARSET: DO", mud: [IAC, WILL, 42], mushclient: [IAC, DO, 42] },
  {
    what: "WILL GMCP, a plugin agrees: DO",
    mud: [IAC, WILL, 201],
    agree: [201],
    mushclient: [IAC, DO, 201],
  },
  {
    what: "WILL GMCP, no plugin agrees: DONT",
    mud: [IAC, WILL, 201],
    mushclient: [IAC, DONT, 201],
  },
  {
    what: "WILL TTYPE (not a client option): plugins, DONT",
    mud: [IAC, WILL, 24],
    mushclient: [IAC, DONT, 24],
  },
  { what: "WILL unknown 150: DONT", mud: [IAC, WILL, 150], mushclient: [IAC, DONT, 150] },

  // ---- IAC WONT
  { what: "WONT anything: DONT", mud: [IAC, WONT, 150], mushclient: [IAC, DONT, 150] },
  { what: "WONT ECHO: DONT (echo on)", mud: [IAC, WONT, 1], mushclient: [IAC, DONT, 1] },
  {
    what: "WILL then WONT MCCP2: DO, DONT",
    mud: [IAC, WILL, 86, IAC, WONT, 86],
    mushclient: [IAC, DO, 86, IAC, DONT, 86],
  },

  // ---- IAC DO
  { what: "DO SGA: WILL", mud: [IAC, DO, 3], mushclient: [IAC, WILL, 3] },
  { what: "DO 102: WILL", mud: [IAC, DO, 102], mushclient: [IAC, WILL, 102] },
  { what: "DO ECHO: WILL", mud: [IAC, DO, 1], mushclient: [IAC, WILL, 1] },
  { what: "DO CHARSET: WILL", mud: [IAC, DO, 42], mushclient: [IAC, WILL, 42] },
  { what: "DO TTYPE: WILL", mud: [IAC, DO, 24], mushclient: [IAC, WILL, 24] },
  { what: "DO NAWS, naws off: WONT", mud: [IAC, DO, 31], mushclient: [IAC, WONT, 31] },
  {
    what: "DO NAWS, naws on: WILL and the size (wrap column, rows)",
    mud: [IAC, DO, 31],
    settings: { naws: true, wrapColumn: 300, windowRows: 50 },
    mushclient: [IAC, WILL, 31, ...sb(31, 1, 44, 0, 50)],
  },
  {
    what: "DO NAWS twice: the size again, WILL once",
    mud: [IAC, DO, 31, IAC, DO, 31],
    settings: { naws: true },
    mushclient: [IAC, WILL, 31, ...sb(31, 0, 80, 0, 24), ...sb(31, 0, 80, 0, 24)],
  },
  {
    what: "DO MXP: WILL unless use_mxp is never",
    mud: [IAC, DO, 91],
    mushclient: [IAC, WILL, 91],
    differs: { ours: [IAC, WONT, 91], why: "MXP is not supported: answered as use_mxp never" },
  },
  {
    what: "DO GMCP, a plugin agrees: WILL",
    mud: [IAC, DO, 201],
    agree: [201],
    mushclient: [IAC, WILL, 201],
  },
  {
    what: "DO EOR (not a client option): plugins, WONT",
    mud: [IAC, DO, 25],
    mushclient: [IAC, WONT, 25],
  },
  { what: "DO MCCP2 (not a client option): WONT", mud: [IAC, DO, 86], mushclient: [IAC, WONT, 86] },
  { what: "DO unknown 77: WONT", mud: [IAC, DO, 77], mushclient: [IAC, WONT, 77] },

  // ---- IAC DONT
  { what: "DONT anything: WONT", mud: [IAC, DONT, 77], mushclient: [IAC, WONT, 77] },
  {
    what: "DO, DONT, DO TTYPE: WILL, WONT, WILL",
    mud: [IAC, DO, 24, IAC, DONT, 24, IAC, DO, 24],
    mushclient: [IAC, WILL, 24, IAC, WONT, 24, IAC, WILL, 24],
  },

  // ---- never the same answer twice in a row
  {
    what: "WILL SGA three times: one DO",
    mud: [IAC, WILL, 3, IAC, WILL, 3, IAC, WILL, 3],
    mushclient: [IAC, DO, 3],
  },
  {
    what: "DONT twice: one WONT",
    mud: [IAC, DONT, 5, IAC, DONT, 5],
    mushclient: [IAC, WONT, 5],
  },

  // ---- subnegotiations
  {
    what: "TTYPE SEND four times: name, ANSI, MTTS, MTTS",
    mud: [IAC, DO, 24, ...sb(24, 1), ...sb(24, 1), ...sb(24, 1), ...sb(24, 1)],
    mushclient: [
      IAC,
      WILL,
      24,
      ...sb(24, 0, ...ascii("mushclient")),
      ...sb(24, 0, ...ascii("ANSI")),
      ...sb(24, 0, ...ascii("MTTS 265")),
      ...sb(24, 0, ...ascii("MTTS 265")),
    ],
    differs: {
      ours: [
        IAC,
        WILL,
        24,
        ...sb(24, 0, ...ascii("WebMUSH")),
        ...sb(24, 0, ...ascii("ANSI")),
        ...sb(24, 0, ...ascii("MTTS 265")),
        ...sb(24, 0, ...ascii("MTTS 265")),
      ],
      why: "the first terminal-type answer names this client where the setting names MUSHclient",
    },
  },
  {
    what: "TTYPE SEND: the name cut at 20 bytes; MTTS with UTF-8 and TLS",
    mud: [...sb(24, 1), ...sb(24, 1), ...sb(24, 1)],
    settings: {
      terminalIdentification: latin1("ABCDEFGHIJKLMNOPQRSTUVWXYZ"),
      utf8: true,
      tls: true,
    },
    mushclient: [
      ...sb(24, 0, ...ascii("ABCDEFGHIJKLMNOPQRST")),
      ...sb(24, 0, ...ascii("ANSI")),
      ...sb(24, 0, ...ascii("MTTS 2317")),
    ],
  },
  {
    what: "TTYPE SEND, DONT TTYPE, SEND: the name again",
    mud: [...sb(24, 1), ...sb(24, 1), IAC, DONT, 24, ...sb(24, 1)],
    mushclient: [
      ...sb(24, 0, ...ascii("mushclient")),
      ...sb(24, 0, ...ascii("ANSI")),
      IAC,
      WONT,
      24,
      ...sb(24, 0, ...ascii("mushclient")),
    ],
    differs: {
      ours: [
        ...sb(24, 0, ...ascii("WebMUSH")),
        ...sb(24, 0, ...ascii("ANSI")),
        IAC,
        WONT,
        24,
        ...sb(24, 0, ...ascii("WebMUSH")),
      ],
      why: "the first terminal-type answer names this client where the setting names MUSHclient",
    },
  },
  { what: "TTYPE IS from the MUD: ignored", mud: sb(24, 0, 65), mushclient: [] },
  {
    what: "CHARSET REQUEST listing US-ASCII: ACCEPTED US-ASCII",
    mud: sb(42, 1, 59, ...ascii("UTF-8;US-ASCII")),
    mushclient: sb(42, 2, ...ascii("US-ASCII")),
  },
  {
    what: "CHARSET REQUEST, UTF-8 world: ACCEPTED UTF-8",
    mud: sb(42, 1, 32, ...ascii("UTF-8 ISO-8859-1")),
    settings: { utf8: true },
    mushclient: sb(42, 2, ...ascii("UTF-8")),
  },
  {
    what: "CHARSET REQUEST without the world's set: REJECTED",
    mud: sb(42, 1, 59, ...ascii("UTF-8")),
    mushclient: sb(42, 3),
  },
  {
    what: "CHARSET too short or not a REQUEST: ignored",
    mud: [...sb(42, 1, 59), ...sb(42, 2, 59, 65)],
    mushclient: [],
  },
  {
    what: "GMCP, 102, MSDP, unknown: no answer",
    mud: [...sb(201, 65), ...sb(102, 1, 2), ...sb(69, 1), ...sb(150)],
    mushclient: [],
  },
  { what: "MXP subnegotiation: no answer", mud: sb(91), mushclient: [] },
];

for (const row of ROWS) {
  test(`MUSHclient's answer: ${row.what}`, () => {
    const agree = new Set(row.agree ?? []);
    const r = recordDecoder(row.settings ?? {}, (option) => agree.has(option));
    r.decoder.feed(Uint8Array.from(row.mud));
    const expected = row.differs ? row.differs.ours : row.mushclient;
    assert.equal(hex(r.sentBytes()), hex(Uint8Array.from(expected)));
    assert.equal(r.decoder.failed, false);
  });
}

test("echo: WILL ECHO turns it off and WONT ECHO on, unless no_echo_off", () => {
  const r = recordDecoder();
  r.decoder.feed(Uint8Array.of(IAC, WILL, 1, IAC, WONT, 1));
  assert.deepEqual(
    r.log.filter((l) => l.startsWith("echo")),
    ["echo off", "echo on"],
  );
  const off = recordDecoder({ noEchoOff: true });
  off.decoder.feed(Uint8Array.of(IAC, WILL, 1, IAC, WONT, 1));
  assert.deepEqual(
    off.log.filter((l) => l.startsWith("echo")),
    [],
  );
});

test("plugins are asked, and told when the agreement was sent", () => {
  const r = recordDecoder({}, (o) => o === 201);
  r.decoder.feed(Uint8Array.of(IAC, WILL, 201, IAC, DO, 201, IAC, WILL, 150));
  assert.deepEqual(
    r.log.filter((l) => l.startsWith("request")),
    [
      "request 201 WILL yes",
      "request 201 SENT_DO",
      "request 201 DO yes",
      "request 201 SENT_WILL",
      "request 150 WILL",
    ],
  );
});
