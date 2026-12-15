// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Writes a session recording, one JSON line per chunk or event, as the
// session runs (the format is described in engine/net/session-recording.ts). The only way
// to record a client chunk is `client(bytes)`, which masks the bytes first
// (mask.mjs): there is no way to write typed text to the file.

import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import { createClientMasker, MASK } from "./mask.mjs";

export const FORMAT = "webmush-session-recording";
export const VERSION = 1;

/** A file name for a session: start time (UTC) and the MUD's address, made safe. */
export function recordingName(started, mud) {
  const stamp = started
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
  const where = mud.replace(/[^A-Za-z0-9.-]+/g, "-").slice(0, 80);
  return `${stamp}-${where}.jsonl`;
}

/**
 * Opens a new recording in `dir` (created if missing; the file is readable
 * by its owner only).
 *
 * @param {{ dir: string, mud: string, started?: Date, now?: () => number, name?: string }} o
 *   `now` gives milliseconds on any clock; times are written relative to
 *   its value when the recording opens.
 */
export function openRecording(o) {
  const started = o.started ?? new Date();
  const now = o.now ?? (() => performance.now());
  const t0 = now();
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  const file = path.join(o.dir, o.name ?? recordingName(started, o.mud));
  const fd = openSync(file, "wx", 0o600);
  const masker = createClientMasker();
  let closed = false;
  const stats = { mudBytes: 0, clientBytes: 0, mudChunks: 0, clientChunks: 0 };

  const line = (obj) => {
    if (closed) return;
    writeSync(fd, JSON.stringify(obj) + "\n");
  };
  const ms = (t) => Math.round((t ?? now()) - t0);

  line({
    format: FORMAT,
    version: VERSION,
    started: started.toISOString(),
    mud: o.mud,
    clientText: "masked",
    mask: MASK,
  });

  return {
    file,
    stats,
    /** Bytes the MUD sent, recorded exactly. `t` (optional) is a time on the `now` clock. */
    mud(bytes, t) {
      stats.mudBytes += bytes.length;
      stats.mudChunks++;
      line({ t: ms(t), from: "mud", b64: Buffer.from(bytes).toString("base64") });
    },
    /** Bytes the client sent: masked here, before anything is written. */
    client(bytes, t) {
      stats.clientBytes += bytes.length;
      stats.clientChunks++;
      const masked = masker.mask(bytes);
      if (masked.length > 0) {
        line({ t: ms(t), from: "client", b64: Buffer.from(masked).toString("base64") });
      }
    },
    event(what, t) {
      line({ t: ms(t), event: what });
    },
    close(t) {
      if (closed) return;
      const rest = masker.flush();
      if (rest.length > 0) {
        line({ t: ms(t), from: "client", b64: Buffer.from(rest).toString("base64") });
      }
      closed = true;
      closeSync(fd);
    },
  };
}
