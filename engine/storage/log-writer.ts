// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The log file's writer on the store: MUSHclient's `fopen` in text mode
// ("a+" to append, "w" to start empty), `fwrite`, `fflush` and `fclose` on one
// file at a time, by Windows path. Text mode is the store's, so each LF the
// core writes is stored as CR LF, as Windows' C library stores it. Every
// failure is reported the way the core expects: an open that fails gives
// null, a write that does not write every byte gives false (a full store
// among them), and a failed flush or close is ignored.

import type { LogFileHandle, LogWriter } from "../api/log.ts";
import type { ByteString, Storage } from "../api/storage.ts";
import { isError } from "./errors.ts";

/** A byte string's bytes (one byte per character). */
function bytesOf(text: ByteString): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** The log writer on `storage`. */
export function createLogWriter(storage: Storage): LogWriter {
  return {
    open(path: ByteString, append: boolean): LogFileHandle | null {
      const file = storage.open(path, append ? "a+" : "w");
      return isError(file) ? null : file;
    },
    write(file: LogFileHandle, text: ByteString): boolean {
      if (text.length === 0) return true;
      const data = bytesOf(text);
      const written = storage.write(file, data);
      return typeof written === "number" && written === data.length;
    },
    flush(file: LogFileHandle): void {
      storage.flush(file);
    },
    close(file: LogFileHandle): void {
      storage.close(file);
    },
    position(file: LogFileHandle): number | null {
      const at = storage.tell(file);
      return typeof at === "number" ? at : null;
    },
  };
}
