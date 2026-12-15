// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's Info page (its group boxes, labels and figures) as rules
// without the DOM: the engine's figures for the open world formatted as
// `LoadPrefsP15` and `CalculateMemoryUsage` format them. The page is
// read-only; MUSHclient's MXP statistics are left out, as WebMUSH has no MXP.
//
// The memory figure is worked out at once when the buffer holds at most
// 1000 lines, otherwise when "Calculate" is pressed (once); until then the
// figure's place shows the words its resource gives it. WebMUSH's figure is
// the buffer's text in bytes, as the engine counts it.

import type { RequestTypes } from "../protocol/requests.ts";

export type WorldInfo = RequestTypes["worldInfo"]["result"];

export interface InfoRow {
  /** The label before the figure, MUSHclient's own; empty where its page has none. */
  readonly label: string;
  readonly value: string;
  /** A second label and figure on the same row ("out:"). */
  readonly more?: { readonly label: string; readonly value: string };
  /** The row holds the "Calculate" button, enabled or not. */
  readonly calculate?: { readonly enabled: boolean };
}

export interface InfoGroup {
  /** The group box's label; null for the rows above the first box. */
  readonly label: string | null;
  readonly rows: readonly InfoRow[];
}

/** The page's caption, as MUSHclient's resource names it. */
export const INFO_CAPTION = "Info";

/** The Calculate button's label (MUSHclient's "&Calculate", without the access key). */
export const CALCULATE_LABEL = "Calculate";

/** The Refresh button's label: the page's one word that is not MUSHclient's. */
export const REFRESH_LABEL = "Refresh";

/** MUSHclient works the memory figure out as the page opens when the buffer holds at most this many lines. */
export const QUICK_LINES = 1000;

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const two = (n: number): string => String(n).padStart(2, "0");

/** `CTime::Format ("%A, %B %d, %Y, %#I:%M %p")` in local time. */
export function connectionTime(ms: number): string {
  const d = new Date(ms);
  const h = d.getHours() % 12 === 0 ? 12 : d.getHours() % 12;
  return (
    `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${two(d.getDate())}, ${d.getFullYear()}, ` +
    `${h}:${two(d.getMinutes())} ${d.getHours() < 12 ? "AM" : "PM"}`
  );
}

/** `CTimeSpan::Format ("%Dd %Hh %Mm %Ss")`: whole days, then hours, minutes and seconds in two digits. */
export function connectionDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 86400)}d ${two(Math.floor((s % 86400) / 3600))}h ${two(
    Math.floor((s % 3600) / 60),
  )}m ${two(s % 60)}s`;
}

/** printf's `%<width>.<digits>f`: right-aligned in `width` characters. */
function fixed(value: number, width: number, digits: number): string {
  return value.toFixed(digits).padStart(width, " ");
}

/** The memory figure as `CalculateMemoryUsage` writes it, in Kb below a megabyte, else Mb. */
export function memoryText(bytes: number, lines: number): string {
  const size =
    bytes < 1024 * 1024
      ? `${Math.floor(bytes / 1024)} Kb`
      : `${fixed(bytes / (1024 * 1024), 5, 1)} Mb`;
  return lines > 0 ? `${size} (${Math.trunc(bytes / lines)} bytes/line)` : size;
}

/**
 * The page's groups and rows. `shown` is what was read as the page was
 * shown; `memory` what the memory figure was worked out from (the same
 * reading when it was quick, a later one after "Calculate"), or null while
 * it is not worked out.
 */
export function infoPage(shown: WorldInfo, memory: WorldInfo | null): InfoGroup[] {
  const r = shown;
  let lines = `${r.lines} / ${r.maxLines}`;
  if (memory !== null) lines += ` (${memory.styles} styles)`;
  const ratio =
    r.uncompressedBytes !== 0
      ? `${fixed((r.compressedBytes / r.uncompressedBytes) * 100, 6, 1)}% (lower is better)` +
        (r.mccpVersion === 1 ? " MCCP v 1" : r.mccpVersion === 2 ? " MCCP v 2" : "")
      : "(world is not using compression)";
  const compressedIn = r.uncompressedBytes !== 0 ? String(r.compressedBytes) : "n/a";
  const compressedOut = r.uncompressedBytes !== 0 ? String(r.uncompressedBytes) : "n/a";
  const compressing =
    (r.compressionSeconds !== 0 ? `${fixed(r.compressionSeconds, 12, 6)} seconds ` : "") +
    (r.compressing ? "(MCCP active)" : "(MCCP not active)");
  const bytes = (n: number) => `${n} bytes (${Math.floor(n / 1024)} Kb)`;
  return [
    { label: null, rows: [{ label: "TCP/IP address of this world:", value: r.address }] },
    {
      label: "Memory usage",
      rows: [
        { label: "Lines in output buffer:", value: lines },
        {
          label: "Memory used by output buffer:",
          // Until worked out, the figure's place keeps its resource's words.
          value:
            memory === null
              ? "Memory used by output buffer:"
              : memoryText(memory.bufferBytes, memory.lines),
          calculate: { enabled: memory === null },
        },
      ],
    },
    {
      label: "Time",
      rows: [
        {
          label: "Time connection established:",
          value: r.connected ? connectionTime(r.connectTime) : "n/a",
        },
        { label: "Connection duration:", value: connectionDuration(r.connectedSeconds) },
      ],
    },
    {
      label: "Counts",
      rows: [
        { label: "Triggers:", value: `${r.triggers}   (${r.triggersMatched} matched)` },
        { label: "", value: `${fixed(r.triggerSeconds, 12, 6)} seconds.` },
        { label: "Aliases:", value: `${r.aliases}   (${r.aliasesMatched} used)` },
        { label: "Timers:", value: `${r.timers}   (${r.timersFired} fired)` },
      ],
    },
    {
      label: "Compression (MCCP)",
      rows: [
        { label: "Compression ratio:", value: ratio },
        {
          label: "Compressed in:",
          value: compressedIn,
          more: { label: "out:", value: compressedOut },
        },
        { label: "", value: compressing },
      ],
    },
    {
      label: "Input/Output",
      rows: [
        { label: "Received:", value: bytes(r.bytesReceived) },
        { label: "Sent:", value: bytes(r.bytesSent) },
      ],
    },
  ];
}

/** Whether the memory figure is worked out as the page is shown, without asking. */
export function quickMemory(shown: WorldInfo): boolean {
  return shown.lines <= QUICK_LINES;
}

/**
 * Refresh: reads the figures again, one read at a time. A press while a
 * read is out does nothing (its promise settles with null at once).
 */
export class RefreshGate {
  #busy = false;

  get busy(): boolean {
    return this.#busy;
  }

  async run<T>(read: () => Promise<T>): Promise<T | null> {
    if (this.#busy) return null;
    this.#busy = true;
    try {
      return await read();
    } finally {
      this.#busy = false;
    }
  }
}
