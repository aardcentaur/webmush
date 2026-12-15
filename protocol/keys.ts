// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The names MUSHclient gives keys in `Accelerator`, `AcceleratorTo` and
// `AcceleratorList` (its `VirtualKeys` table, accelerators.cpp), with the
// Windows virtual-key code of each, in the table's order. Both sides use it:
// the engine to read and write key strings as MUSHclient does, the page to
// know which names a keyboard in a browser can produce.
//
// Several names share a code (`Hangeul`, `Hangul` and `Kana`; `Hanja` and
// `Kanji`): any of them is accepted, and the key is written back with the
// first in the table, as MUSHclient writes it.

/** One key: MUSHclient's name for it and its Windows virtual-key code. */
export interface KeyName {
  readonly name: string;
  readonly code: number;
}

const letters = (from: string, to: string): KeyName[] => {
  const out: KeyName[] = [];
  for (let c = from.charCodeAt(0); c <= to.charCodeAt(0); c++) {
    out.push({ name: String.fromCharCode(c), code: c });
  }
  return out;
};
const k = (name: string, code: number): KeyName => ({ name, code });
const fs = (...n: number[]): KeyName[] => n.map((i) => k(`F${i}`, 0x6f + i));

/** MUSHclient's table, in its order. */
export const KEY_NAMES: readonly KeyName[] = [
  ...letters("0", "9"),
  k("A", 0x41),
  k("Accept", 0x1e),
  k("Add", 0x6b),
  k("Apps", 0x5d),
  k("Attn", 0xf6),
  k("B", 0x42),
  k("Backspace", 0x08),
  k("C", 0x43),
  k("Cancel", 0x03),
  k("Capital", 0x14),
  k("Clear", 0x0c),
  k("Control", 0x11),
  k("Convert", 0x1c),
  k("Crsel", 0xf7),
  k("D", 0x44),
  k("Decimal", 0x6e),
  k("Delete", 0x2e),
  k("Divide", 0x6f),
  k("Down", 0x28),
  k("E", 0x45),
  k("End", 0x23),
  k("Ereof", 0xf9),
  k("Esc", 0x1b),
  k("Execute", 0x2b),
  k("Exsel", 0xf8),
  k("F", 0x46),
  ...fs(1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 2, 20, 21, 22, 23, 24, 3, 4, 5, 6, 7, 8, 9),
  k("Final", 0x18),
  k("G", 0x47),
  k("H", 0x48),
  k("Hangeul", 0x15),
  k("Hangul", 0x15),
  k("Hanja", 0x19),
  k("Help", 0x2f),
  k("Home", 0x24),
  k("I", 0x49),
  k("Insert", 0x2d),
  k("J", 0x4a),
  k("Junja", 0x17),
  k("K", 0x4b),
  k("Kana", 0x15),
  k("Kanji", 0x19),
  k("L", 0x4c),
  k("LButton", 0x01),
  k("LControl", 0xa2),
  k("Left", 0x25),
  k("LMenu", 0xa4),
  k("LShift", 0xa0),
  k("LWin", 0x5b),
  k("M", 0x4d),
  k("MButton", 0x04),
  k("Menu", 0x12),
  k("ModeChange", 0x1f),
  k("Multiply", 0x6a),
  k("N", 0x4e),
  k("PageDown", 0x22),
  k("Noname", 0xfc),
  k("NonConvert", 0x1d),
  k("Numlock", 0x90),
  ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => k(`Numpad${i}`, 0x60 + i)),
  k("O", 0x4f),
  k("Oem_clear", 0xfe),
  k("P", 0x50),
  k("Pa1", 0xfd),
  k("Pause", 0x13),
  k("Play", 0xfa),
  k("Print", 0x2a),
  k("PageUp", 0x21),
  k("ProcessKey", 0xe5),
  k("Q", 0x51),
  k("R", 0x52),
  k("RButton", 0x02),
  k("RControl", 0xa3),
  k("Enter", 0x0d),
  k("Right", 0x27),
  k("RMenu", 0xa5),
  k("RShift", 0xa1),
  k("RWin", 0x5c),
  k("S", 0x53),
  k("Scroll", 0x91),
  k("Select", 0x29),
  k("Separator", 0x6c),
  k("Shift", 0x10),
  k("Snapshot", 0x2c),
  k("Space", 0x20),
  k("Subtract", 0x6d),
  k("T", 0x54),
  k("Tab", 0x09),
  k("U", 0x55),
  k("Up", 0x26),
  ...letters("V", "Z"),
  k("Zoom", 0xfb),
  k(";", 0xba),
  k("Plus", 0xbb),
  k(",", 0xbc),
  k("-", 0xbd),
  k(".", 0xbe),
  k("/", 0xbf),
  k("`", 0xc0),
  k("[", 0xdb),
  k("\\", 0xdc),
  k("]", 0xdd),
  k("'", 0xde),
];

/** The name a key is written with (the first in the table with its code), by code. */
export function keyNameOf(code: number): string | undefined {
  return KEY_NAMES.find((n) => n.code === code)?.name;
}

/** The names keys are written with: one per code. */
export const CANONICAL_KEY_NAMES: readonly string[] = [
  ...new Set(KEY_NAMES.map((n) => keyNameOf(n.code) as string)),
];
