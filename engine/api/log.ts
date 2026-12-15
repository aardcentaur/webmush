// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The log file, between the core and whatever writes files. Types only.
//
// The core decides everything about a log that MUSHclient's document
// decides: which lines are logged (MUD output, typed commands, notes), each
// line's preamble and postamble with their time substitutions, plain text,
// HTML or HTML in colour, raw bytes, the file's own preamble and postamble,
// the automatic log file's name and when it opens and closes, and the flush
// every two minutes. It hands the writer finished text and nothing else.
//
// The writer is MUSHclient's C library calls on one file: `fopen` in text
// mode ("a+" or "w"), `fwrite`, `fflush`, `fclose`, by Windows path. It may
// fail at any of them; the core copes as MUSHclient does (an open that fails
// is `eCouldNotOpenFile`; a write that fails closes the log and tells the
// player; a failed flush or close is ignored).

import type { ByteString } from "./model.ts";

/** An open log file, as the writer numbers it. */
export type LogFileHandle = number;

/** Writes the log file the core asks for. Every call is synchronous. */
export interface LogWriter {
  /**
   * `fopen(path, append ? "a+" : "w")`: opens the file at the Windows path
   * `path` (relative paths start where the store's relative paths start),
   * creating it if absent, emptied unless `append`. Text mode: each LF the
   * core writes is stored as CR LF, as Windows' C library stores it. Returns
   * null when the file cannot be opened.
   */
  open(path: ByteString, append: boolean): LogFileHandle | null;
  /**
   * `fwrite`: appends `text` (bytes, one per character) at the end of the
   * file. Returns false unless every byte was written.
   */
  write(file: LogFileHandle, text: ByteString): boolean;
  /** `fflush`: what was written reaches the store. */
  flush(file: LogFileHandle): void;
  /** `fclose`. The handle is not used again. */
  close(file: LogFileHandle): void;
  /**
   * Optional: `fgetpos`, the file's position as Windows' C library gives it
   * for text written in text mode (each LF counted as CR LF).
   */
  position?(file: LogFileHandle): number | null;
}
