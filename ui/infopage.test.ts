// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The Info page's groups, labels and figures, formatted as MUSHclient's
// page formats them.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connectionDuration,
  connectionTime,
  infoPage,
  memoryText,
  quickMemory,
  REFRESH_LABEL,
  RefreshGate,
  type WorldInfo,
} from "./infopage.ts";

// Never connected: the engine gives the world's site as entered.
const NOT_CONNECTED: WorldInfo = {
  address: "mud.example.org",
  lines: 12,
  maxLines: 5000,
  bufferBytes: 600,
  styles: 30,
  connected: false,
  connectTime: 0,
  connectedSeconds: 0,
  triggers: 2,
  triggersMatched: 0,
  triggerSeconds: 0,
  aliases: 1,
  aliasesMatched: 0,
  timers: 0,
  timersFired: 0,
  bytesReceived: 0,
  bytesSent: 0,
  compressing: false,
  mccpVersion: 0,
  compressedBytes: 0,
  uncompressedBytes: 0,
  compressionSeconds: 0,
};

// Connected: the engine gives the address the proxy told.
const CONNECTED: WorldInfo = {
  ...NOT_CONNECTED,
  address: "198.51.100.202",
  lines: 1200,
  bufferBytes: (3 * 1024 * 1024) / 2,
  styles: 2500,
  connected: true,
  connectTime: new Date(2026, 11, 5, 15, 7, 9).getTime(),
  connectedSeconds: 2 * 86400 + 3 * 3600 + 4 * 60 + 5,
  triggersMatched: 17,
  triggerSeconds: 0.0123456,
  aliasesMatched: 3,
  timers: 4,
  timersFired: 40,
  bytesReceived: 5000,
  bytesSent: 1024,
  compressing: true,
  mccpVersion: 1,
  compressedBytes: 1000,
  uncompressedBytes: 3000,
  compressionSeconds: 0.25,
};

type Table = [string | null, [string, string, ...string[]][]][];

function table(shown: WorldInfo, memory: WorldInfo | null): Table {
  return infoPage(shown, memory).map((g) => [
    g.label,
    g.rows.map((r) => {
      const row: [string, string, ...string[]] = [r.label, r.value];
      if (r.more !== undefined) row.push(r.more.label, r.more.value);
      if (r.calculate !== undefined) {
        row.push(r.calculate.enabled ? "[Calculate]" : "[Calculate off]");
      }
      return row;
    }),
  ]);
}

test("not connected, a short buffer: the memory worked out at once, no compression", () => {
  assert.equal(quickMemory(NOT_CONNECTED), true);
  assert.deepEqual(table(NOT_CONNECTED, NOT_CONNECTED), [
    [null, [["TCP/IP address of this world:", "mud.example.org"]]],
    [
      "Memory usage",
      [
        ["Lines in output buffer:", "12 / 5000 (30 styles)"],
        ["Memory used by output buffer:", "0 Kb (50 bytes/line)", "[Calculate off]"],
      ],
    ],
    [
      "Time",
      [
        ["Time connection established:", "n/a"],
        ["Connection duration:", "0d 00h 00m 00s"],
      ],
    ],
    [
      "Counts",
      [
        ["Triggers:", "2   (0 matched)"],
        ["", "    0.000000 seconds."],
        ["Aliases:", "1   (0 used)"],
        ["Timers:", "0   (0 fired)"],
      ],
    ],
    [
      "Compression (MCCP)",
      [
        ["Compression ratio:", "(world is not using compression)"],
        ["Compressed in:", "n/a", "out:", "n/a"],
        ["", "(MCCP not active)"],
      ],
    ],
    [
      "Input/Output",
      [
        ["Received:", "0 bytes (0 Kb)"],
        ["Sent:", "0 bytes (0 Kb)"],
      ],
    ],
  ]);
});

test("connected and compressing, a long buffer: the memory waits for Calculate", () => {
  assert.equal(quickMemory(CONNECTED), false);
  const t = table(CONNECTED, null);
  assert.deepEqual(t[0], [null, [["TCP/IP address of this world:", "198.51.100.202"]]]);
  assert.deepEqual(t[1], [
    "Memory usage",
    [
      ["Lines in output buffer:", "1200 / 5000"],
      ["Memory used by output buffer:", "Memory used by output buffer:", "[Calculate]"],
    ],
  ]);
  assert.deepEqual(t[2], [
    "Time",
    [
      ["Time connection established:", "Saturday, December 05, 2026, 3:07 PM"],
      ["Connection duration:", "2d 03h 04m 05s"],
    ],
  ]);
  assert.deepEqual(t[3]?.[1][0], ["Triggers:", "2   (17 matched)"]);
  assert.deepEqual(t[3]?.[1][1], ["", "    0.012346 seconds."]);
  assert.deepEqual(t[3]?.[1][3], ["Timers:", "4   (40 fired)"]);
  assert.deepEqual(t[4], [
    "Compression (MCCP)",
    [
      ["Compression ratio:", "  33.3% (lower is better) MCCP v 1"],
      ["Compressed in:", "1000", "out:", "3000"],
      ["", "    0.250000 seconds (MCCP active)"],
    ],
  ]);
  assert.deepEqual(t[5], [
    "Input/Output",
    [
      ["Received:", "5000 bytes (4 Kb)"],
      ["Sent:", "1024 bytes (1 Kb)"],
    ],
  ]);
  // Calculate pressed: the figures of that moment, and the button off.
  const later = { ...CONNECTED, lines: 1210, styles: 2600 };
  assert.deepEqual(table(CONNECTED, later)[1], [
    "Memory usage",
    [
      ["Lines in output buffer:", "1200 / 5000 (2600 styles)"],
      ["Memory used by output buffer:", "  1.5 Mb (1299 bytes/line)", "[Calculate off]"],
    ],
  ]);
});

test("MUSHclient's time, span and size formats", () => {
  assert.equal(
    connectionTime(new Date(2026, 0, 1, 0, 5).getTime()),
    "Thursday, January 01, 2026, 12:05 AM",
  );
  assert.equal(
    connectionTime(new Date(2026, 6, 4, 12, 30).getTime()),
    "Saturday, July 04, 2026, 12:30 PM",
  );
  assert.equal(connectionDuration(59), "0d 00h 00m 59s");
  assert.equal(connectionDuration(86400 * 12 + 61), "12d 00h 01m 01s");
  assert.equal(memoryText(1023, 0), "0 Kb");
  assert.equal(memoryText(2048, 4), "2 Kb (512 bytes/line)");
  assert.equal(memoryText(20 * 1024 * 1024, 1), " 20.0 Mb (20971520 bytes/line)");
});

test("Refresh reads the figures again; a press while a read is out does nothing", async () => {
  assert.equal(REFRESH_LABEL, "Refresh");
  const gate = new RefreshGate();
  let reads = 0;
  let release: (v: WorldInfo) => void = () => {};
  const read = () =>
    new Promise<WorldInfo>((resolve) => {
      reads++;
      release = resolve;
    });
  const first = gate.run(read);
  assert.equal(gate.busy, true);
  assert.equal(await gate.run(read), null, "ignored while the first is out");
  assert.equal(reads, 1);
  release({ ...NOT_CONNECTED, bytesReceived: 500 });
  assert.equal((await first)?.bytesReceived, 500);
  assert.equal(gate.busy, false);
  // Once it is back, a press reads again, and the memory follows the page's rule for the new figures.
  const second = gate.run(read);
  release({ ...NOT_CONNECTED, lines: 5000 });
  const again = await second;
  assert.equal(reads, 2);
  assert.ok(again !== null && !quickMemory(again), "a long buffer waits for Calculate again");
  // A read that fails frees the button too.
  await assert.rejects(gate.run(() => Promise.reject(new Error("gone"))));
  assert.equal(gate.busy, false);
});
