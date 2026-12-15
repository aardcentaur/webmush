// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Byte strings: a JavaScript string holding one byte per character
// (U+0000..U+00FF), as the world model keeps text, and the `Uint8Array` Lua
// strings cross as. Nothing here decodes text.

/** The bytes of a byte string (each character's low byte). */
export function bytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/** A byte string of `b`. */
export function text(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 8192) {
    s += String.fromCharCode(...b.subarray(i, i + 8192));
  }
  return s;
}

/** A byte string of a world-function argument: a name arrives as a string already. */
export function argText(v: unknown): string {
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array) return text(v);
  if (typeof v === "number") return luaNumberText(v);
  return "";
}

/** A number as Lua 5.1's `tostring` writes it (`%.14g`). */
export function luaNumberText(n: number): string {
  if (Number.isNaN(n)) return Object.is(n, NaN) ? "nan" : "-nan";
  if (n === Infinity) return "inf";
  if (n === -Infinity) return "-inf";
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return Object.is(n, -0) ? "-0" : String(n);
  return formatG(n, 14);
}

/** C's `%.<precision>g`. */
export function formatG(n: number, precision: number): string {
  if (n === 0) return Object.is(n, -0) ? "-0" : "0";
  const exp = Math.floor(Math.log10(Math.abs(n)));
  let s: string;
  let e = exp;
  // the exponent after rounding to `precision` significant digits
  const rounded = Number(n.toPrecision(precision));
  if (rounded !== 0) e = Math.floor(Math.log10(Math.abs(rounded)));
  if (e < -4 || e >= precision) {
    s = n.toExponential(precision - 1);
    let [mant, ex] = s.split("e") as [string, string];
    if (mant.includes(".")) mant = mant.replace(/0+$/, "").replace(/\.$/, "");
    const sign = ex.startsWith("-") ? "-" : "+";
    const digits = ex.replace(/^[+-]/, "").padStart(2, "0");
    return `${mant}e${sign}${digits}`;
  }
  s = n.toFixed(Math.max(0, precision - 1 - e));
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s;
}
