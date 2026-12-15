// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Masks what the player typed in the client-to-MUD direction, before it is
// recorded. Telnet commands, negotiations and subnegotiations are kept;
// every other byte becomes MASK, except carriage return and line feed, so
// that lengths, line endings and timing survive and the text does not.
//
// The masker reads the client's bytes as a stream: a telnet sequence may be
// split across chunks anywhere. An IAC at the end of a chunk is held back
// until the next byte says whether it starts a command or is the first half
// of a doubled 255 (a typed byte), so a chunk ending in IAC is recorded one
// byte shorter and the next one byte longer. Nothing else moves.
//
// Subnegotiation payloads from the client are kept whole only for options
// whose payload MUSHclient itself builds from settings and numbers:
//
//   24 terminal type   IS and the terminal name from the world's settings
//   31 window size     four bytes of width and height
//   42 CHARSET         ACCEPTED with a character-set name, or REJECTED
//   102 Aardwolf       the first two bytes (option number and on/off)
//
// Every other option's payload could carry what the player typed, because
// plugins and aliases can send anything through it, so it is masked:
//
//   201 GMCP           the message name is kept (letters, digits, `.`, `-`,
//                      `_`, up to 64 bytes); everything after it is masked,
//                      since a message such as Char.Login carries a password
//   anything else      (MSDP 69, NEW-ENVIRON 39 with the user's name, ATCP
//                      200, options no one has named) wholly masked
//
// A doubled IAC inside a masked payload becomes two mask bytes.

/** The byte that replaces each typed byte: `*`. */
export const MASK = 0x2a;

const IAC = 255,
  SB = 250,
  SE = 240,
  WILL = 251,
  DONT = 254;
const CR = 13,
  LF = 10;
const GMCP = 201;
const KEEP = new Set([24, 31, 42]);
const AARDWOLF = 102;
const NAME_MAX = 64;

const TEXT = 0,
  IAC_HELD = 1,
  VERB = 2,
  SB_OPTION = 3,
  SB_DATA = 4,
  SB_IAC_HELD = 5;

function isNameByte(c) {
  return (
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    c === 0x2e ||
    c === 0x2d ||
    c === 0x5f
  );
}

/**
 * Makes a masker for one connection's client-to-MUD bytes. `mask(chunk)`
 * returns the bytes to record for it; `flush()` returns a held-back IAC at
 * the end of the session, if any.
 */
export function createClientMasker() {
  let state = TEXT;
  let option = 0;
  let index = 0; // payload bytes seen so far in this subnegotiation
  let inName = false;

  /** Whether payload byte number `index` of `option` is recorded as it is. */
  function keepPayloadByte(c) {
    if (KEEP.has(option)) return true;
    if (option === AARDWOLF) return index < 2;
    if (option === GMCP) {
      if (inName && index < NAME_MAX && isNameByte(c)) return true;
      inName = false;
      return false;
    }
    return false;
  }

  function mask(chunk) {
    const out = [];
    for (const c of chunk) {
      switch (state) {
        case TEXT:
          if (c === IAC) state = IAC_HELD;
          else out.push(c === CR || c === LF ? c : MASK);
          break;
        case IAC_HELD:
          if (c === IAC) {
            out.push(MASK, MASK); // a typed 255
            state = TEXT;
          } else if (c === SB) {
            out.push(IAC, SB);
            state = SB_OPTION;
          } else if (c >= WILL && c <= DONT) {
            out.push(IAC, c);
            state = VERB;
          } else if (c >= SE) {
            out.push(IAC, c); // GA, NOP and the other commands
            state = TEXT;
          } else {
            // Not a telnet command: two bytes of text.
            out.push(MASK, c === CR || c === LF ? c : MASK);
            state = TEXT;
          }
          break;
        case VERB:
          out.push(c);
          state = TEXT;
          break;
        case SB_OPTION:
          out.push(c);
          option = c;
          index = 0;
          inName = true;
          state = SB_DATA;
          break;
        case SB_DATA:
          if (c === IAC) state = SB_IAC_HELD;
          else {
            out.push(keepPayloadByte(c) ? c : MASK);
            index++;
          }
          break;
        case SB_IAC_HELD:
          if (c === IAC) {
            // A doubled 255 inside the payload.
            if (keepPayloadByte(IAC)) out.push(IAC, IAC);
            else out.push(MASK, MASK);
            index++;
            state = SB_DATA;
          } else {
            // Any byte after IAC ends the subnegotiation (normally SE).
            out.push(IAC, c);
            state = TEXT;
          }
          break;
      }
    }
    return Uint8Array.from(out);
  }

  function flush() {
    if (state === IAC_HELD || state === SB_IAC_HELD) {
      state = TEXT;
      return Uint8Array.of(IAC);
    }
    return new Uint8Array(0);
  }

  return { mask, flush };
}
