// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file block: shared memory in which the engine's worker asks the file
// worker for one file action at a time, and sleeps until it is answered.
//
// The engine writes a request (an action, up to four numbers, and text or
// bytes in the data area), sets the state to REQUEST and wakes the file
// worker. The file worker does the action, writes the answer in the same
// places, sets the state to REPLY and wakes the engine, which sets it back to
// IDLE. A failure is answered with RESULT 1 and the browser's error, its name
// and its message, as text. CLOSED ends the block for good: the page stores
// it when the file worker fails, and the engine when it stops waiting.

export const FILE_BLOCK = {
  HEADER_BYTES: 64,
  DATA_BYTES: 4 * 1024 * 1024,
  BYTES: 64 + 4 * 1024 * 1024,
  STATE: 0,
  OP: 1,
  /** 0 for an answer, 1 for a failure (the data area holds the error). */
  RESULT: 2,
  /** Bytes of the data area in use, in a request and in an answer. */
  LEN: 3,
  CELLS: 8,
  NUMBERS_AT: 32,
  NUMBERS: 4,
} as const;

export const FILE_BLOCK_STATE = {
  IDLE: 0,
  REQUEST: 1,
  REPLY: 2,
  /** Nobody answers any more. */
  CLOSED: 3,
} as const;

/**
 * The actions. A file is named once, by `find` or `findMany`, and known by
 * the number they give from then on. Numbers go in `f64`; `text` is the data
 * area read as text.
 *
 *   nop       nothing
 *   folder    text: the folder's path; f64[0]: 1 to make it when missing
 *   list      text: the folder's path; f64[0]: names to skip
 *             answer: text: names (a JSON array), as many as fit;
 *             f64[0]: how many names the folder has
 *   find      text: {path, create}; f64[0]: bytes of the file's start wanted
 *             answer: f64[0]: the file's number; f64[1]: its size, or -1
 *             when it is not known; data: the file's start
 *   findMany  text: {folder, names}; f64[0]: bytes of each file's start wanted
 *             answer: data: one record a name (see `FOUND`)
 *   read      f64[0]: file; f64[1]: offset; f64[2]: bytes wanted
 *             answer: data: the bytes read
 *   write     f64[0]: file; f64[1]: offset; data: the bytes
 *             answer: f64[0]: bytes written
 *   truncate  f64[0]: file; f64[1]: the new size
 *   size      f64[0]: file; answer: f64[0]: its size
 *   flush     f64[0]: file
 *   ready     f64[0]: file; the browser has it open when this answers
 *   close     f64[0]: file; its number means nothing afterwards
 *   remove    text: the path of a file or an empty folder
 *   inspect   answer: f64[0]: files open in the browser now; f64[1]: the most
 *             open at once so far; f64[2]: files that have a number
 *   stop      closes every file; the file worker stops answering
 */
export const FILE_BLOCK_OP = {
  nop: 0,
  folder: 1,
  list: 2,
  find: 3,
  findMany: 4,
  read: 5,
  write: 6,
  truncate: 7,
  size: 8,
  flush: 9,
  ready: 10,
  close: 11,
  remove: 12,
  inspect: 13,
  stop: 14,
} as const;

/**
 * One record of `findMany`'s answer, at a multiple of `HEAD_AT + start`
 * bytes, where `start` is the count the request asked for: the file's number
 * (or -1 when the name is not a file), its size (or -1 when not known), how
 * many bytes of its start follow, then those bytes.
 */
export const FOUND = {
  FILE: 0,
  SIZE: 8,
  HEAD_BYTES: 16,
  HEAD_AT: 24,
} as const;

export interface FileBlock {
  readonly i32: Int32Array;
  readonly f64: Float64Array;
  readonly data: Uint8Array;
}

export function fileBlock(buffer: SharedArrayBuffer): FileBlock {
  return {
    i32: new Int32Array(buffer, 0, FILE_BLOCK.CELLS),
    f64: new Float64Array(buffer, FILE_BLOCK.NUMBERS_AT, FILE_BLOCK.NUMBERS),
    data: new Uint8Array(buffer, FILE_BLOCK.HEADER_BYTES, FILE_BLOCK.DATA_BYTES),
  };
}

/**
 * `Atomics.wait`: sleeps while `i32[index]` still holds `value`, for at most
 * `timeoutMs` when given. Injected so that tests can play the other end from
 * inside it.
 */
export type FileWait = (i32: Int32Array, index: number, value: number, timeoutMs?: number) => void;

/** Text into the data area, two bytes a character; the bytes used, or -1 when it does not fit. */
export function putText(data: Uint8Array, text: string): number {
  const bytes = text.length * 2;
  if (bytes > data.length) return -1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    data[2 * i] = c & 0xff;
    data[2 * i + 1] = c >> 8;
  }
  return bytes;
}

/** The text `putText` wrote in the first `bytes` bytes of the data area. */
export function getText(data: Uint8Array, bytes: number): string {
  let out = "";
  const codes: number[] = [];
  for (let i = 0; i + 1 < bytes; i += 2) {
    codes.push(data[i]! | (data[i + 1]! << 8));
    if (codes.length === 4096) {
      out += String.fromCharCode(...codes);
      codes.length = 0;
    }
  }
  return out + String.fromCharCode(...codes);
}

/** An error's name and message as the block carries them. */
export function errorText(err: unknown): string {
  const e = err as { name?: unknown; message?: unknown } | null | undefined;
  const name = typeof e?.name === "string" && e.name !== "" ? e.name : "Error";
  const message = typeof e?.message === "string" ? e.message : String(err);
  return JSON.stringify({ name, message });
}

/** The error `errorText` described, with its name and message as they were. */
export function errorFrom(text: string): Error {
  let name = "Error";
  let message = text;
  try {
    const parsed = JSON.parse(text) as { name?: unknown; message?: unknown };
    if (typeof parsed.name === "string") name = parsed.name;
    if (typeof parsed.message === "string") message = parsed.message;
  } catch {
    // not ours: the text is the message
  }
  const err = new Error(message);
  err.name = name;
  return err;
}

/** Marks the block closed and wakes whoever sleeps on it. */
export function closeFileBlock(buffer: SharedArrayBuffer): void {
  const { i32 } = fileBlock(buffer);
  Atomics.store(i32, FILE_BLOCK.STATE, FILE_BLOCK_STATE.CLOSED);
  Atomics.notify(i32, FILE_BLOCK.STATE);
}
