// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's status bar as data, without the DOM: its panes in its order
// (`indicators`, mainfrm.cpp) and what each shows:
//
// - the status line: what a script set (`SetStatus`); while the pointer is
//   over, or the focus is on, a menu item or toolbar button, that command's
//   status-line text instead (Windows' "fly-by" help), "" for a command
//   with none;
// - pause (`OnUpdateStatuslineFreeze_helper`, mushview.cpp): CLOSED while
//   not connected, PAUSE while the output is paused, MORE (drawn inverse)
//   while paused and not at the end of the output, otherwise nothing;
//   nothing with no world open;
// - the world's name (`OnUpdateStatuslineMushname`), "(No world active)"
//   with no world open;
// - the time connected (`OnUpdateStatuslineTime`): nothing while not
//   connected, otherwise seconds, minutes and seconds, and so on, as
//   `CTimeSpan::Format` writes them;
// - the line count (`OnUpdateStatuslineLines`), as the engine counts the
//   lines in its buffer;
// - LOG while the world is logging (`OnUpdateStatuslineLog`), as the
//   engine says whenever a log opens or closes;
// - CAP while Caps Lock is on, as Windows' indicator pane.

import type { ConnectionStatus, WorldStatus } from "../protocol/session.ts";
import { logPaneText } from "./logsession.ts";

/** What the status bar is drawn from. */
export interface StatusBarInput {
  /** The status line a script set. */
  readonly statusText: string;
  /** A command's status-line text while one is pointed at or focused; null for none. */
  readonly flyBy: string | null;
  readonly world: WorldStatus;
  /** The open world's name as shown. */
  readonly worldName: string;
  readonly connection: ConnectionStatus;
  /** The output is paused (it does not follow new lines). */
  readonly frozen: boolean;
  /** The output shows its newest line. */
  readonly atEnd: boolean;
  /** Milliseconds connected, or null while not connected. */
  readonly connectedFor: number | null;
  /** Lines in the engine's buffer. */
  readonly lines: number;
  /** The world is logging. */
  readonly logOpen: boolean;
  /** Caps Lock is on, as the last key or pointer event said. */
  readonly capsLock: boolean;
}

/** The panes' texts, in MUSHclient's order. */
export interface StatusBarView {
  /** The status line pane's text: the fly-by text while there is one, else the status line. */
  readonly text: string;
  /** Whether `text` is a fly-by text rather than the status line. */
  readonly flyBy: boolean;
  readonly pause: "" | "CLOSED" | "PAUSE" | "MORE";
  readonly world: string;
  readonly time: string;
  readonly lines: string;
  readonly log: string;
  readonly caps: string;
}

/** The world pane's text with no world open. */
export const NO_WORLD = "(No world active)";

const two = (n: number): string => String(n).padStart(2, "0");

/**
 * The time connected as MUSHclient's status bar writes it: `%Ss`, `%Mm %Ss`,
 * `%Hh %Mm %Ss` or `%Dd %Hh %Mm %Ss`, the largest unit first, each but the
 * days in two digits.
 */
export function connectedText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor(total / 3600) % 24;
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  if (days > 0) return `${days}d ${two(hours)}h ${two(minutes)}m ${two(seconds)}s`;
  if (hours > 0) return `${two(hours)}h ${two(minutes)}m ${two(seconds)}s`;
  if (minutes > 0) return `${two(minutes)}m ${two(seconds)}s`;
  return `${two(seconds)}s`;
}

/** The pause pane's text. */
export function pauseText(
  v: Pick<StatusBarInput, "world" | "connection" | "frozen" | "atEnd">,
): StatusBarView["pause"] {
  if (v.world.state !== "open") return "";
  if (v.connection.state !== "connected") return "CLOSED";
  if (!v.frozen) return "";
  return v.atEnd ? "PAUSE" : "MORE";
}

/** The status bar as drawn now. */
export function statusBarView(v: StatusBarInput): StatusBarView {
  const open = v.world.state === "open";
  return {
    text: v.flyBy ?? v.statusText,
    flyBy: v.flyBy !== null,
    pause: pauseText(v),
    world: open ? v.worldName : NO_WORLD,
    time: open && v.connectedFor !== null ? connectedText(v.connectedFor) : "",
    lines: open ? String(Math.max(0, v.lines)) : "",
    log: logPaneText(open, v.logOpen),
    caps: v.capsLock ? "CAP" : "",
  };
}

/**
 * The time connected, counted by the page: from when it first saw the
 * connection connected, until it saw it leave that state.
 */
export class ConnectedClock {
  #since: number | null = null;

  /** The connection as last reported, at `now` (milliseconds). */
  update(c: ConnectionStatus, now: number): void {
    if (c.state !== "connected") this.#since = null;
    else if (this.#since === null) this.#since = now;
  }

  /** Milliseconds connected at `now`, or null while not connected. */
  elapsed(now: number): number | null {
    return this.#since === null ? null : Math.max(0, now - this.#since);
  }
}
