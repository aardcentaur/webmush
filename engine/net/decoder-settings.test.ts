// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Tab bytes passed through or expanded, and settings changed while connected:
// every setting can change through `configure` in the middle of an open line
// and in the middle of compressed data without losing either, takes effect
// from the next byte, and a changed wrap column or height sends the window
// size again when the MUD asked for it.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecoderSettings } from "../api/net.ts";
import { defaultColourTables, defaultDecoderSettings } from "./colours.ts";
import { hex, recordDecoder, show } from "./decoder-recorder.ts";
import { concat, Deflater, latin1, zlib } from "./support.test.ts";

const IAC = 255,
  DO = 253,
  WILL = 251,
  SB = 250,
  SE = 240,
  GA = 249;
const NAWS = 31,
  MCCP2 = 86;

const lineTexts = (r: ReturnType<typeof recordDecoder>): string[] =>
  r.lines.map(({ line }) => show(line.text));

// ------------------------------------------------------------------ tabs

test("tabs: passed through as byte 9 for the core to expand", () => {
  const r = recordDecoder({ tabs: "pass" });
  r.decoder.feed(latin1("\tx\x1b[31m\tab\tc\n"));
  assert.deepEqual(lineTexts(r), [show(latin1("\tx\tab\tc"))]);
  const runs = r.lines[0]!.line.runs;
  assert.deepEqual(
    runs.map((x) => x.length),
    [2, 5],
    "a tab is one byte of its run",
  );
});

test("tabs: expanded from the start of the whole line when asked, and when not said", () => {
  const want = [show(latin1("        x       ab      c"))];
  for (const settings of [{ tabs: "expand" as const }, {}]) {
    const r = recordDecoder(settings);
    r.decoder.feed(latin1("\tx\tab\tc\n"));
    assert.deepEqual(lineTexts(r), want);
  }
  const d = defaultDecoderSettings();
  assert.equal(d.tabs, "expand", "a new world's default is unchanged");
});

test("tabs: passed through in UTF-8 mode, and a tab ends a broken UTF-8 sequence", () => {
  const r = recordDecoder({ tabs: "pass", utf8: true });
  r.decoder.feed(Uint8Array.from([0xc3, 0xa9, 9, 0x61, 0xc3, 9, 0x62, 10]));
  // The lone C3 is taken as Windows-1252 "Ã" and written as its UTF-8.
  assert.deepEqual([...r.lines[0]!.line.text], [0xc3, 0xa9, 9, 0x61, 0xc3, 0x83, 9, 0x62]);
});

// ------------------------------------------------------------------ configure

/** A changed value for each setting (every key of the settings must be here). */
const CHANGED: Required<DecoderSettings> = {
  convertGaToNewline: true,
  carriageReturnClearsLine: true,
  utf8: true,
  naws: true,
  noEchoOff: true,
  disableCompression: true,
  terminalIdentification: latin1("other"),
  wrapColumn: 120,
  windowRows: 60,
  tls: true,
  alternativeInverse: true,
  custom16IsDefaultColour: true,
  colours: { ...defaultColourTables(), normal: Array(8).fill(0x123456) },
  tabs: "pass",
};

test("the list of settings checked below names every setting", () => {
  const keys = Object.keys(defaultDecoderSettings()).sort();
  assert.deepEqual(Object.keys(CHANGED).sort(), keys);
});

test("each setting changes in the middle of an open line without losing it", () => {
  for (const key of Object.keys(CHANGED) as (keyof DecoderSettings)[]) {
    const r = recordDecoder({ naws: true });
    r.decoder.feed(latin1("\x1b[32mabc"));
    assert.equal(show(r.opens.at(-1)!.text), show(latin1("abc")), key);
    r.decoder.configure({ [key]: CHANGED[key] });
    assert.deepEqual(r.decoder.settings[key], CHANGED[key], key);
    r.decoder.feed(latin1("def\n"));
    assert.deepEqual(lineTexts(r), [show(latin1("abcdef"))], key);
    assert.equal(r.decoder.failed, false, key);
  }
});

test("a change takes effect from the next byte", () => {
  const r = recordDecoder();
  r.decoder.feed(latin1("a\tb"));
  r.decoder.configure({ tabs: "pass" });
  r.decoder.feed(latin1("\tc"));
  r.decoder.feed(Uint8Array.from([IAC, GA]));
  r.decoder.configure({ convertGaToNewline: true });
  r.decoder.feed(Uint8Array.from([IAC, GA]));
  assert.deepEqual(lineTexts(r), [show(latin1("a       b\tc"))]);
  assert.equal(r.lines[0]!.end, "go-ahead");
});

test("every setting changes in the middle of compressed data; decompression carries on", async () => {
  const z = zlib;
  const def = new Deflater(z);
  const first = await def.write(latin1("one\r\ntw"), z.constants.Z_SYNC_FLUSH);
  const second = await def.write(latin1("o\r\nthree\r\n"), z.constants.Z_SYNC_FLUSH);
  const r = recordDecoder();
  r.decoder.feed(concat([Uint8Array.from([IAC, WILL, MCCP2, IAC, SB, MCCP2, IAC, SE]), first]));
  assert.equal(r.decoder.compressing, true);
  // Every setting at once, compression refused from now on among them.
  r.decoder.configure(CHANGED);
  r.decoder.feed(second);
  assert.equal(r.decoder.compressing, true, "still decompressing");
  assert.equal(r.decoder.failed, false);
  assert.deepEqual(
    lineTexts(r),
    ["one", "two", "three"].map((t) => show(latin1(t))),
  );
  assert.ok(r.log.includes("compress start 2"));
});

test("window size: sent again when the wrap column or height changes, once asked", () => {
  const r = recordDecoder({ naws: true, wrapColumn: 80, windowRows: 24 });
  r.decoder.configure({ wrapColumn: 100 }); // not asked yet: nothing
  r.decoder.feed(Uint8Array.from([IAC, DO, NAWS]));
  r.decoder.configure({ wrapColumn: 120 });
  r.decoder.configure({ windowRows: 50 });
  r.decoder.configure({ wrapColumn: 120, windowRows: 50, utf8: true }); // unchanged: nothing
  const sent = r.sent.map(hex);
  const naws = (cols: number, rows: number) =>
    hex(Uint8Array.from([IAC, SB, NAWS, 0, cols, 0, rows, IAC, SE]));
  assert.deepEqual(sent, [
    hex(Uint8Array.from([IAC, WILL, NAWS])),
    naws(100, 24),
    naws(120, 24),
    naws(120, 50),
  ]);
});

test("window size: nothing is sent on a change when the MUD never asked, or naws refused", () => {
  const off = recordDecoder({ naws: false });
  off.decoder.feed(Uint8Array.from([IAC, DO, NAWS]));
  off.decoder.configure({ wrapColumn: 90, windowRows: 30 });
  assert.deepEqual(off.sent.length, 1, "only the refusal");
  const never = recordDecoder({ naws: true });
  never.decoder.configure({ wrapColumn: 90 });
  assert.deepEqual(never.sent, []);
});
