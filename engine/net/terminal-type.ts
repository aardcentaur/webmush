// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The terminal type as it goes on the wire. A world keeps MUSHclient's
// setting unchanged (scripts read it with GetOption and may compare it), but
// a MUD is told which client it is talking to: a type that begins with
// "mushclient", in any letter case, is sent with those ten letters replaced by
// "WebMUSH" and the rest as it is, so the default goes out as "WebMUSH" and
// "MUSHclient-Acme" as "WebMUSH-Acme". Any other type goes out unchanged.

const PREFIX = "mushclient";
const NAME = new Uint8Array([87, 101, 98, 77, 85, 83, 72]); // "WebMUSH"

/** The bytes to send as the first terminal-type answer for the world's `terminal_identification`. */
export function wireTerminalType(stored: Uint8Array): Uint8Array {
  if (stored.length < PREFIX.length) return stored;
  for (let i = 0; i < PREFIX.length; i++) {
    let c = stored[i]!;
    if (c >= 65 && c <= 90) c += 32; // ASCII letters only: other bytes never match
    if (c !== PREFIX.charCodeAt(i)) return stored;
  }
  const out = new Uint8Array(NAME.length + stored.length - PREFIX.length);
  out.set(NAME, 0);
  out.set(stored.subarray(PREFIX.length), NAME.length);
  return out;
}
