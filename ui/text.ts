// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Bytes and characters, and colours.
//
// The world's text crosses as bytes. The page turns them into characters only
// to show them, with the encoding the world names (UTF-8 or Windows-1252), and
// turns what the player types back into bytes with the same encoding, so the
// engine sees what MUSHclient would have sent.

import type { Bytes, Encoding, Rgb } from "../protocol/envelope.ts";

const decoders = new Map<Encoding, TextDecoder>();

/** A shared decoder for one encoding (not for streaming). */
function decoderFor(encoding: Encoding): TextDecoder {
  let d = decoders.get(encoding);
  if (d === undefined) {
    d = new TextDecoder(encoding);
    decoders.set(encoding, d);
  }
  return d;
}

/** The characters of some bytes, for display. Bad UTF-8 becomes U+FFFD. */
export function decodeBytes(bytes: Bytes, encoding: Encoding): string {
  return decoderFor(encoding).decode(bytes);
}

/**
 * A decoder that carries an unfinished character from one call to the next,
 * for style runs that split a UTF-8 character between them.
 */
export function streamingDecoder(encoding: Encoding): TextDecoder {
  return new TextDecoder(encoding);
}

const utf8Encoder = new TextEncoder();
let cp1252: Map<number, number> | null = null;

/** Windows-1252's byte for each character, built from the decoder so the two agree. */
function cp1252Table(): Map<number, number> {
  if (cp1252 === null) {
    cp1252 = new Map();
    const d = new TextDecoder("windows-1252");
    for (let b = 0; b < 256; b++) {
      const ch = d.decode(new Uint8Array([b]));
      cp1252.set(ch.codePointAt(0) ?? 0, b);
    }
  }
  return cp1252;
}

/** The byte written for a character Windows-1252 cannot hold: `?`, as Windows writes it. */
export const UNMAPPABLE = 0x3f;

/** The bytes of typed text in the world's encoding. */
export function encodeText(text: string, encoding: Encoding): Uint8Array {
  if (encoding === "utf-8") return utf8Encoder.encode(text);
  const table = cp1252Table();
  const out: number[] = [];
  for (const ch of text) out.push(table.get(ch.codePointAt(0) ?? 0) ?? UNMAPPABLE);
  return Uint8Array.from(out);
}

/** Bytes as a JavaScript string with one character per byte (for names that are only compared). */
export function byteString(bytes: Bytes): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

/** The bytes of plain ASCII text (protocol words, never world text). */
export function asciiBytes(text: string): Uint8Array {
  return Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
}

const hex2 = (n: number): string => n.toString(16).padStart(2, "0");

/** A MUSHclient colour (`0x00BBGGRR`) as a CSS colour `#rrggbb`. */
export function rgbToCss(rgb: Rgb): string {
  const r = rgb & 0xff;
  const g = (rgb >>> 8) & 0xff;
  const b = (rgb >>> 16) & 0xff;
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
}

/** A CSS colour `#rrggbb` (as a colour input gives it) as a MUSHclient colour. */
export function cssToRgb(css: string): Rgb {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(css.trim());
  if (m === null) return 0;
  const [r, g, b] = [m[1], m[2], m[3]].map((h) => parseInt(h ?? "0", 16)) as [
    number,
    number,
    number,
  ];
  return r | (g << 8) | (b << 16);
}
