// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Packet debugging (doc.cpp `Debug_Packets`): while it is on, every piece of
// data from the MUD (after decompression, before any plugin sees it) and
// every packet sent is written out as a heading and then sixteen bytes a
// line, printable characters on the left and hexadecimal on the right. Each
// piece of the dump goes to the first plugin with `OnPluginPacketDebug`, or
// else is appended to the notepad window titled "Packet debug - <world name>".

import type { ByteString } from "../api/model.ts";

/** MUSHclient's line ending in notepad text. */
const ENDLINE = "\r\n";

/** Bytes shown on one line of the dump (`MAX_DEBUG_CHARS`). */
const PER_LINE = 16;

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** `COleDateTime::Format ("%A, %B %d, %Y, %#I:%M:%S %p")` in English, local time. */
function packetTime(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  const h = d.getHours() % 12 === 0 ? 12 : d.getHours() % 12;
  return (
    `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${two(d.getDate())}, ${d.getFullYear()}, ` +
    `${h}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getHours() < 12 ? "AM" : "PM"}`
  );
}

/**
 * The pieces `Debug_Packets` hands out one at a time, in order: the heading
 * (`caption` is "Incoming" or "Sent ", as MUSHclient spells them; `number`
 * the packet's count) and one line per sixteen bytes.
 */
export function packetDump(
  caption: string,
  data: ByteString,
  number: number,
  now: number,
): ByteString[] {
  const out = [
    `${ENDLINE}${caption} packet: ${number} (${data.length} bytes) at ${packetTime(now)}` +
      `${ENDLINE}${ENDLINE}`,
  ];
  for (let at = 0; at < data.length; at += PER_LINE) {
    let ascii = "";
    let hex = "";
    for (const ch of data.slice(at, at + PER_LINE)) {
      const c = ch.charCodeAt(0) & 0xff;
      // `isprint` in the C locale: space to tilde.
      ascii += c >= 0x20 && c <= 0x7e ? ch : ".";
      hex += " " + c.toString(16).padStart(2, "0");
    }
    out.push(`${ascii.padEnd(PER_LINE)}  ${hex}${ENDLINE}`);
  }
  return out;
}

/**
 * The only piece shown for a packet that carried a secret line (typed while
 * the MUD had echo off): its heading, without its bytes or even their count,
 * which would give away the password's length.
 */
export function secretPacketHeading(caption: string, number: number, now: number): ByteString {
  return (
    `${ENDLINE}${caption} packet: ${number} (not shown: echo was off) at ${packetTime(now)}` +
    `${ENDLINE}${ENDLINE}`
  );
}

/** The notepad window the dump goes to when no plugin takes it. */
export function packetDebugTitle(worldName: ByteString): ByteString {
  return `Packet debug - ${worldName}`;
}
