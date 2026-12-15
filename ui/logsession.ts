// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// File > Log Session as rules, without the DOM (`OnFileLogsession`, doc.cpp,
// and its dialog `CLogDlg`, logdlg.cpp, `IDD_LINE_COUNT` in MUSHclient.rc):
//
// - with a log open, the command asks "Close log file <name>?" (MUSHclient's
//   global preference to ask, which this client keeps on) and closes it on OK;
// - otherwise, unless the world logs raw, the dialog: how many lines of the
//   output to write first (a whole number from 0 to 500000, as the dialog's
//   check has it), the comment, what to log, appending, the world's name;
//   OK asks "You are not logging output from the MUD - is this intentional?"
//   when output is not logged, and stays open on No;
// - then the file name, in a text field holding the engine's suggestion
//   (the log is written into the player's files, so there is no picker);
//   a file already there that is not appended to is replaced only when the
//   player says so, as the save dialog asks.
//
// And this client's own: when the connection closes and a log was open at
// any time while it was connected, the page may download the log file
// (`LogDownloads`), once per closed connection, when the player chose so
// under "This browser".

import type { ConnectionStatus } from "../protocol/session.ts";

/** The dialog's words, as MUSHclient's resources have them. */
export const LOG_DIALOG = {
  title: "Log game session",
  include: "Include:",
  lines: "lines from screen buffer in log file.",
  comment: "Comment to put in log file:",
  output: "Log Output",
  commands: "Log Commands",
  notes: "Log Notes",
  append: "Append to existing log file",
  worldName: "Write world name to log file",
  ok: "OK",
  cancel: "Cancel",
} as const;

/** The file name's dialog: its title as MUSHclient sets it, and the save dialog's button. */
export const LOG_NAME_DIALOG = { title: "Log file name", ok: "Save", cancel: "Cancel" } as const;

/** The most lines the dialog accepts (`DDV_MinMaxLong (pDX, m_lines, 0, 500000)`). */
export const MAX_LOG_LINES = 500000;

/** MUSHclient's question when output is not logged (Yes / No, No the default). */
export const NOT_LOGGING_OUTPUT = "You are not logging output from the MUD - is this intentional?";

/** What the dialog shows and the player changes. `lines` is the text of its field. */
export interface LogDialogValues {
  readonly lines: string;
  readonly preamble: string;
  readonly output: boolean;
  readonly commands: boolean;
  readonly notes: boolean;
  readonly append: boolean;
  readonly worldName: boolean;
}

/** What OK does with the dialog's values. */
export type LogDialogOutcome =
  | { readonly kind: "problem"; readonly field: "lines"; readonly text: string }
  | { readonly kind: "ask"; readonly question: string }
  | { readonly kind: "ok"; readonly lines: number };

/**
 * The line count's field as Windows' dialog data exchange reads a number:
 * a whole number, optionally signed, with spaces around it.
 */
export function parseLines(text: string): number | null {
  const t = text.trim();
  if (!/^[+-]?\d+$/.test(t)) return null;
  return Number(t);
}

/**
 * OK pressed: the line count checked first (MFC's own sentences), then the
 * question about output when it is not logged. `confirmed` is true once the
 * player answered Yes to that question.
 */
export function checkLogDialog(v: LogDialogValues, confirmed = false): LogDialogOutcome {
  const n = parseLines(v.lines);
  if (n === null) return { kind: "problem", field: "lines", text: "Please enter an integer." };
  if (n < 0 || n > MAX_LOG_LINES) {
    return {
      kind: "problem",
      field: "lines",
      text: `Please enter an integer between 0 and ${MAX_LOG_LINES}.`,
    };
  }
  if (!v.output && !confirmed) return { kind: "ask", question: NOT_LOGGING_OUTPUT };
  return { kind: "ok", lines: n };
}

/** The question before an open log is closed (`OnFileLogsession`). */
export function closeLogQuestion(name: string): string {
  return `Close log file ${name}?`;
}

/** The save dialog's question before a file already there is replaced. */
export function replaceQuestion(name: string): string {
  return `${name} already exists. Do you want to replace it?`;
}

/** Why the typed file name cannot be used, or null. */
export function logNameProblem(name: string): string | null {
  return name.trim() === "" ? "Type a name for the log file." : null;
}

/** The status bar's log pane (`OnUpdateStatuslineLog`): LOG while a log is open. */
export function logPaneText(worldOpen: boolean, logOpen: boolean): "" | "LOG" {
  return worldOpen && logOpen ? "LOG" : "";
}

/**
 * When to download the log file: watching the log's state and the
 * connection, it names the file to download as a connection closes (the
 * MUD closed it, the player disconnected, or it was lost) if a log was open
 * at any time while it was connected: the last one open, once. A
 * connection that never connected closes nothing.
 */
export class LogDownloads {
  #connected = false;
  #open = false;
  #path: Uint8Array = new Uint8Array(0);
  /** The log open during this connection, or null. */
  #used: Uint8Array | null = null;

  /** The engine's `logFile` effect. */
  log(open: boolean, path: Uint8Array): void {
    this.#open = open;
    if (path.length > 0) this.#path = path;
    if (open && this.#connected && path.length > 0) this.#used = path;
  }

  /**
   * The connection as the engine last reported it. Returns the log file's
   * path when this report closes a connection during which a log was open,
   * else null.
   */
  connection(c: ConnectionStatus): Uint8Array | null {
    const connected = c.state === "connected";
    if (connected === this.#connected) return null;
    this.#connected = connected;
    if (connected) {
      this.#used = this.#open && this.#path.length > 0 ? this.#path : null;
      return null;
    }
    const used = this.#used;
    this.#used = null;
    return used;
  }
}

/** What the page says when it downloaded a log by itself (no click led to it). */
export function downloadedText(name: string): string {
  return (
    `The log file ${name} was offered as a download when the connection closed. A ` +
    "browser may refuse a download the page starts by itself; if it did, download it here."
  );
}

/** What the page says when the log file could not be read for its download. */
export function downloadFailedText(problem: string): string {
  return `The log file could not be read for its download: ${problem}`;
}
