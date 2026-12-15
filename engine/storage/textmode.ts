// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Text mode as the Windows C library does it, for files opened
// without "b".
//
// On write every LF becomes CR LF; a CR is written as it is. On read CR LF
// becomes LF, a CR not followed by LF stays, and Ctrl-Z (0x1A) ends the file
// (recorded: text_mode_write, text_mode_read and ctrl_z rows of
// windows-oracle/analysis/compare-files.json). Positions are always byte
// offsets in the file.

export const CR = 0x0d;
export const LF = 0x0a;
export const CTRL_Z = 0x1a;

/** Bytes as text mode writes them: LF becomes CR LF. */
export function encodeText(data: Uint8Array): Uint8Array {
  let lf = 0;
  for (let i = 0; i < data.length; i++) if (data[i] === LF) lf++;
  if (lf === 0) return data;
  const out = new Uint8Array(data.length + lf);
  let j = 0;
  for (let i = 0; i < data.length; i++) {
    const c = data[i]!;
    if (c === LF) out[j++] = CR;
    out[j++] = c;
  }
  return out;
}

export interface Decoded {
  /** Bytes placed in `into`. */
  readonly written: number;
  /** Raw bytes used. */
  readonly consumed: number;
  /** Stopped at a Ctrl-Z (left unconsumed). */
  readonly ctrlZ: boolean;
}

/**
 * Translates `raw[0..rawLen)` into `into`. `rawLen` may exceed `into.length`
 * by one byte of look-ahead, so that a CR at the end can be paired. `eof`
 * says no byte follows `raw[rawLen - 1]` in the file.
 */
export function decodeText(
  raw: Uint8Array,
  rawLen: number,
  eof: boolean,
  into: Uint8Array,
): Decoded {
  let i = 0;
  let out = 0;
  while (out < into.length && i < rawLen) {
    const c = raw[i]!;
    if (c === CTRL_Z) return { written: out, consumed: i, ctrlZ: true };
    if (c === CR) {
      if (i + 1 < rawLen) {
        if (raw[i + 1] === LF) {
          into[out++] = LF;
          i += 2;
          continue;
        }
      } else if (!eof) {
        break; // cannot tell yet whether an LF follows; the next read will
      }
    }
    into[out++] = c;
    i++;
  }
  return { written: out, consumed: i, ctrlZ: false };
}

/**
 * How many raw bytes the last `count` text-mode bytes took, counting back
 * from the end of `raw` (the raw bytes just before the position): a returned
 * LF that came from CR LF took two. Null when `raw` holds fewer than `count`.
 * Pairing CR LF backwards gives the same pairs as reading forwards, because
 * each LF pairs only with the CR just before it.
 */
export function rawLengthOfLast(raw: Uint8Array, count: number): number | null {
  let j = raw.length;
  for (let k = 0; k < count; k++) {
    if (j === 0) return null;
    j -= j >= 2 && raw[j - 1] === LF && raw[j - 2] === CR ? 2 : 1;
  }
  return raw.length - j;
}
