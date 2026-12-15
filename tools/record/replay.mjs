#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Replays real session recordings through WebMUSH's decoder (`make replay`).
// For each recording in session-recordings/ (or each file named):
//
//   1. the MUD's bytes decode to the same output in the recorded chunks and
//      cut into chunks of every size from 1 to 64 bytes and every power of
//      two up to 64 KiB, and nothing throws;
//   2. every byte is accounted for: an independent reading of the stream
//      agrees with the decoder's text, events and compression counts;
//   3. the answers: what the decoder would send back for the recorded
//      bytes, against the telnet the recorded client sent, option by option.
//
// It prints counts and telnet only, never text from the session. Exit
// status 1 if check 1 or 2 fails; differences in the answers are reported,
// not failures.
//
//   node tools/record/replay.mjs [options] [recording.jsonl ...]
//     --naws           the world agrees to send its window size (MUSHclient's "naws")
//     --cols n         the wrap column sent as the width (default 80)
//     --rows n         the height sent (default 24)
//     --utf8           the world is UTF-8
//     --ttype name     the terminal identification (default mushclient)
//     --agree list     options the plugins agree to, separated by commas or spaces;
//                      may be given more than once, each adding to the list
//                      (default 201 when not given; "--agree none" for none)
//     --quick          chunk sizes 1 to 8 and powers of two only

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chunksFrom, parseRecording } from "../../engine/net/session-recording.ts";
import {
  accountForBytes,
  checkChunkings,
  chunkSizes,
  compareAnswers,
  formatAnswers,
} from "../../engine/net/replay.ts";
import { RECORDINGS_DIR } from "./report.mjs";

/** The telnet option numbers of one `--agree` value: "201", "201,102", "201 102" or "none". */
export function agreeList(value) {
  if (value === undefined) throw new Error("--agree needs a list of telnet option numbers");
  if (value.trim() === "none") return [];
  const parts = value.split(/[,\s]+/).filter(Boolean);
  if (parts.length === 0) throw new Error("--agree needs a list of telnet option numbers");
  return parts.map((p) => {
    const n = Number(p);
    if (!/^\d+$/.test(p) || n > 255) {
      throw new Error(`--agree: ${p} is not a telnet option (0 to 255)`);
    }
    return n;
  });
}

export function parseArgs(argv) {
  const settings = {};
  let agree = null;
  let quick = false;
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--naws") settings.naws = true;
    else if (a === "--utf8") settings.utf8 = true;
    else if (a === "--cols") settings.wrapColumn = Number(argv[++i]);
    else if (a === "--rows") settings.windowRows = Number(argv[++i]);
    else if (a === "--ttype") {
      settings.terminalIdentification = Uint8Array.from(argv[++i] ?? "", (c) => c.charCodeAt(0));
    } else if (a === "--agree") agree = [...(agree ?? []), ...agreeList(argv[++i])];
    else if (a === "--quick") quick = true;
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else files.push(a);
  }
  return { setup: { settings, agree: [...new Set(agree ?? [201])] }, quick, files };
}

/** Replays one recording; returns the text to print and whether checks 1 and 2 passed. */
export function replayRecording(rec, setup, quick = false) {
  const out = [];
  const mud = chunksFrom(rec, "mud").map((c) => c.bytes);
  const sizes = quick ? chunkSizes(8, 65536) : chunkSizes(64, 65536);
  const started = performance.now();
  const chunking = checkChunkings(mud, sizes, setup);
  const ms = performance.now() - started;
  let ok = true;
  out.push(
    `Chunking: the recorded ${mud.length} chunks, then chunks of ${sizes[0]} to ${
      sizes[sizes.length - 1]
    } bytes (${sizes.length} sizes), ${(ms / 1000).toFixed(1)} s`,
  );
  if (chunking.differences.length === 0) {
    out.push(`  same output every time (${chunking.reference.log.length} events)`);
  } else {
    ok = false;
    for (const d of chunking.differences.slice(0, 20)) out.push(`  DIFFERENT: ${d}`);
    if (chunking.differences.length > 20) {
      out.push(`  ... ${chunking.differences.length - 20} more`);
    }
  }
  if (chunking.reference.failed) {
    const err = chunking.reference.log.find((l) => l.startsWith("error "));
    out.push(`  the decoder stopped: ${err ?? "stream error"}`);
  }
  const acc = accountForBytes(mud, setup.agree);
  out.push("Bytes accounted for:");
  for (const [k, v] of Object.entries(acc.counts)) out.push(`  ${k.padEnd(18)} ${v}`);
  if (acc.openSequence) out.push(`  the stream ended inside: ${acc.openSequence}`);
  if (acc.problems.length === 0) out.push("  the decoder agrees with the independent reading");
  else {
    ok = false;
    for (const p of acc.problems) out.push(`  DISAGREES: ${p}`);
  }
  out.push("");
  out.push(formatAnswers(compareAnswers(rec, setup)));
  return { text: out.join("\n"), ok };
}

function main(argv) {
  const { setup, quick, files } = parseArgs(argv);
  let list = files;
  if (list.length === 0) {
    try {
      list = readdirSync(RECORDINGS_DIR)
        .filter((n) => n.endsWith(".jsonl"))
        .sort()
        .map((n) => path.join(RECORDINGS_DIR, n));
    } catch {
      list = [];
    }
  }
  if (list.length === 0) {
    console.log("No recordings in session-recordings/. Make one with: make record MUD=host:port");
    return 0;
  }
  let failed = 0;
  for (const file of list) {
    const rec = parseRecording(readFileSync(file, "utf8"));
    console.log(`== ${path.basename(file)} (${rec.header.mud}, ${rec.header.started})`);
    const r = replayRecording(rec, setup, quick);
    console.log(r.text);
    console.log(r.ok ? "REPLAY PASS" : "REPLAY FAIL");
    console.log("");
    if (!r.ok) failed++;
  }
  return failed > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`replay: ${e.message}`);
    process.exitCode = 2;
  }
}
