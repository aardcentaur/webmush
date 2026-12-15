#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Reads a session recording and prints what was negotiated: a timeline of
// every WILL, WONT, DO and DONT in both directions, the subnegotiations
// (GMCP by message name only), where compression started and stopped, GMCP
// message names with counts, and totals. It prints no text from either
// side: nothing the MUD showed (which holds the character's name), nothing
// the player typed (which the recording does not hold anyway), and no GMCP
// payload. This report is what may leave the machine; the recording may not.
//
//   node tools/record/report.mjs [recording.jsonl]
//
// Without a file it reads the newest recording in session-recordings/.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chunksFrom, parseRecording } from "../../engine/net/session-recording.ts";
import {
  COMMAND_NAMES,
  frameClient,
  frameMud,
  gmcpName,
  optionName,
} from "../../engine/net/telnet-frames.ts";
import { showPayload } from "../../engine/net/replay.ts";

export const RECORDINGS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../session-recordings",
);

const GMCP = 201;
/** Subnegotiations of one option from one side shown in the timeline before they are only counted. */
const TIMELINE_SUBNEG_LIMIT = 10;

/** The newest recording in a folder, or null. */
export function newestRecording(dir = RECORDINGS_DIR) {
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return null;
  }
  let best = null;
  let bestTime = -1;
  for (const n of names) {
    const p = path.join(dir, n);
    const t = statSync(p).mtimeMs;
    if (t > bestTime) {
      best = p;
      bestTime = t;
    }
  }
  return best;
}

/** Works out everything the report and the relay's summary print. */
export function analyse(rec) {
  const mudChunks = chunksFrom(rec, "mud");
  const clientChunks = chunksFrom(rec, "client");
  const mud = frameMud(mudChunks.map((c) => c.bytes));
  const client = frameClient(clientChunks.map((c) => c.bytes));
  const timeline = [];
  const gmcp = { mud: new Map(), client: new Map() };
  const commands = { mud: new Map(), client: new Map() };
  const subnegSeen = new Map();
  const subnegCounts = new Map();
  const compression = [];

  const subneg = (from, t, option, data) => {
    const key = `${from} ${option}`;
    subnegCounts.set(key, (subnegCounts.get(key) ?? 0) + 1);
    if (option === GMCP) {
      const name = gmcpName(data) || "(no name)";
      const m = gmcp[from];
      const e = m.get(name) ?? { count: 0, first: t };
      e.count++;
      m.set(name, e);
      return;
    }
    const seen = (subnegSeen.get(key) ?? 0) + 1;
    subnegSeen.set(key, seen);
    if (seen <= TIMELINE_SUBNEG_LIMIT) {
      timeline.push({
        t,
        from,
        what: `SB ${option} ${optionName(option)}: ${showPayload(option, data)}`,
      });
    } else if (seen === TIMELINE_SUBNEG_LIMIT + 1) {
      timeline.push({
        t,
        from,
        what: `SB ${option} ${optionName(option)}: further ones counted below`,
      });
    }
  };

  for (const f of mud.frames) {
    const t = mudChunks[f.chunk]?.t ?? 0;
    if (f.kind === "negotiation") {
      timeline.push({ t, from: "mud", what: `${f.verb} ${f.option} ${optionName(f.option)}` });
    } else if (f.kind === "subnegotiation") subneg("mud", t, f.option, f.data);
    else if (f.kind === "command") {
      commands.mud.set(f.command, (commands.mud.get(f.command) ?? 0) + 1);
    } else {
      const what =
        f.kind === "compression-start"
          ? `compression starts (MCCP version ${f.version})`
          : f.kind === "compression-end"
            ? "compressed stream ends; plain data follows"
            : f.kind === "compression-error"
              ? `compressed data corrupt: ${f.message}`
              : `a compression start marker inside compressed data (ignored by WebMUSH)`;
      compression.push({ t, what });
      timeline.push({ t, from: "mud", what });
    }
  }
  for (const f of client.frames) {
    const t = clientChunks[f.chunk]?.t ?? 0;
    if (f.kind === "negotiation") {
      timeline.push({ t, from: "client", what: `${f.verb} ${f.option} ${optionName(f.option)}` });
    } else if (f.kind === "subnegotiation") subneg("client", t, f.option, f.data);
    else commands.client.set(f.command, (commands.client.get(f.command) ?? 0) + 1);
  }
  // Stable sort by time: within one moment, the order each side sent them.
  timeline.sort((a, b) => a.t - b.t);

  const times = [...rec.chunks.map((c) => c.t), ...rec.events.map((e) => e.t)];
  return {
    header: rec.header,
    complete: rec.complete,
    events: rec.events,
    duration: times.length ? Math.max(...times) : 0,
    mudBytes: mudChunks.reduce((n, c) => n + c.bytes.length, 0),
    clientBytes: clientChunks.reduce((n, c) => n + c.bytes.length, 0),
    mudChunks: mudChunks.length,
    clientChunks: clientChunks.length,
    counts: mud.counts,
    openSequence: mud.openSequence,
    compressingAtEnd: mud.compressing,
    clientTextBytes: client.textBytes,
    timeline,
    compression,
    gmcp,
    commands,
    subnegCounts,
  };
}

const sec = (ms) => `${(ms / 1000).toFixed(3)} s`;
const pad = (s, n) => String(s).padStart(n);

function timelineLines(a, filter = () => true) {
  return a.timeline
    .filter(filter)
    .map(
      (e) =>
        `  ${pad((e.t / 1000).toFixed(3), 10)}  ${e.from === "mud" ? "MUD   " : "client"}  ${e.what}`,
    );
}

/** The short summary the relay prints when a session ends. */
export function formatSummary(a) {
  const out = [];
  out.push(`Duration: ${sec(a.duration)}`);
  out.push(
    `Bytes: ${a.mudBytes} from the MUD (${a.mudChunks} chunks), ${a.clientBytes} from the client (${a.clientChunks} chunks)`,
  );
  const starts = a.compression.filter((c) => c.what.startsWith("compression starts"));
  out.push(
    starts.length
      ? `Compression: started ${starts.length} time(s), first at ${sec(starts[0].t)}`
      : "Compression: never started",
  );
  out.push("Telnet negotiation, in order:");
  const neg = timelineLines(a, (e) => /^(WILL|WONT|DO|DONT) /.test(e.what));
  out.push(...(neg.length ? neg : ["  (none)"]));
  return out.join("\n");
}

function table(map, keyName) {
  const rows = [...map.entries()].sort((x, y) => (x[1].first ?? 0) - (y[1].first ?? 0));
  if (rows.length === 0) return ["  (none)"];
  return rows.map(
    ([k, v]) =>
      `  ${pad(v.count, 7)}  first at ${pad((v.first / 1000).toFixed(3), 10)} s  ${keyName(k)}`,
  );
}

/** The full report. */
export function formatReport(a) {
  const out = [];
  out.push("WebMUSH session report");
  out.push("=====================");
  out.push(`MUD: ${a.header.mud}`);
  out.push(`Recorded: ${a.header.started}`);
  out.push(`Recording file complete: ${a.complete ? "yes" : "no (cut short)"}`);
  out.push("");
  out.push("Totals");
  out.push(`  Duration: ${sec(a.duration)}`);
  out.push(`  From the MUD: ${a.mudBytes} bytes in ${a.mudChunks} chunks`);
  out.push(`    compressed ${a.counts.compressedBytes}, inflated to ${a.counts.inflatedBytes}`);
  out.push(
    `    after decompression: text ${a.counts.textBytes}, line feeds ${a.counts.lineFeeds}, ` +
      `CR/NUL/BEL ${a.counts.ignoredBytes}, escape sequences ${a.counts.escapeBytes}, telnet ${a.counts.telnetBytes}`,
  );
  if (a.openSequence) out.push(`    the stream ended inside: ${a.openSequence}`);
  if (a.compressingAtEnd) out.push("    compressed data was still flowing at the end");
  out.push(`  From the client: ${a.clientBytes} bytes in ${a.clientChunks} chunks`);
  out.push(`    typed bytes (recorded masked) ${a.clientTextBytes}`);
  out.push("");
  out.push("Session events");
  for (const e of a.events) out.push(`  ${pad((e.t / 1000).toFixed(3), 10)}  ${e.event}`);
  if (a.events.length === 0) out.push("  (none)");
  out.push("");
  out.push("Compression");
  for (const c of a.compression) out.push(`  ${pad((c.t / 1000).toFixed(3), 10)}  ${c.what}`);
  if (a.compression.length === 0) out.push("  never started");
  out.push("");
  out.push("Negotiation timeline (seconds from the start; GMCP is counted below, not listed)");
  const tl = timelineLines(a);
  out.push(...(tl.length ? tl : ["  (none)"]));
  out.push("");
  out.push("Subnegotiations by option");
  const keys = [...a.subnegCounts.keys()].sort();
  for (const k of keys) {
    const [from, opt] = k.split(" ");
    out.push(
      `  ${from === "mud" ? "MUD   " : "client"}  ${pad(opt, 3)} ${optionName(Number(opt)).padEnd(
        12,
      )} ${pad(a.subnegCounts.get(k), 7)}`,
    );
  }
  if (keys.length === 0) out.push("  (none)");
  out.push("");
  out.push("GMCP messages from the MUD (names only)");
  out.push(...table(a.gmcp.mud, (k) => k));
  out.push("");
  out.push("GMCP messages from the client (names only)");
  out.push(...table(a.gmcp.client, (k) => k));
  out.push("");
  out.push("Other telnet commands");
  for (const side of ["mud", "client"]) {
    for (const [c, n] of [...a.commands[side].entries()].sort((x, y) => x[0] - y[0])) {
      out.push(
        `  ${side === "mud" ? "MUD   " : "client"}  IAC ${c} ${
          COMMAND_NAMES[c] ?? "unknown"
        }: ${n}`,
      );
    }
  }
  if (a.commands.mud.size + a.commands.client.size === 0) out.push("  (none)");
  return out.join("\n");
}

export function reportFile(file) {
  return formatReport(analyse(parseRecording(readFileSync(file, "utf8"))));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? newestRecording();
  if (!file) {
    console.error(`No recording given and none found in ${RECORDINGS_DIR}.`);
    process.exit(1);
  }
  console.log(reportFile(file));
}
