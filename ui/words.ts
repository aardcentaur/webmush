// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What the page says to the player: the connection's state and every way it
// can close, the world, notices, restarts, start-up failures and the
// session-long warnings. Plain sentences; no protocol words.

import type { Encoding } from "../protocol/envelope.ts";
import type {
  CloseReason,
  ConnectionStatus,
  EngineRestartedMessage,
  EngineRestartingMessage,
  Notice,
  ScriptSource,
  WorldStatus,
} from "../protocol/session.ts";
import type { Degradation, PageFindings, StartFailure } from "../protocol/startup.ts";
import { decodeBytes } from "./text.ts";
import { shownPath } from "./installpath.ts";

/** Why the connection closed, in words, with the close code for a bug report. */
export function describeCloseReason(reason: CloseReason): string {
  const code = ` (code ${reason.code})`;
  switch (reason.kind) {
    case "client-closed":
      return `Disconnected${code}.`;
    case "mud-closed":
      return `The MUD closed the connection${code}.`;
    case "unknown-target":
      return `The proxy does not know this world's address${code}.`;
    case "connect-failed": {
      const why = {
        refused: "the MUD refused the connection",
        "timed out": "the MUD did not answer in time",
        "no such host": "there is no such host",
        unreachable: "the network cannot reach the MUD",
        unknown: "of a reason this version does not know",
      }[reason.reason];
      return `Could not connect to the MUD because ${why}${code}.`;
    }
    case "mud-error":
      return `The connection to the MUD failed after it was made${code}.`;
    case "too-many-connections":
      return `The proxy refused the connection: too many connections${code}.`;
    case "ping-timeout":
      return `The proxy heard nothing back from this page and closed the connection${code}.`;
    case "proxy-shutdown":
      return `The proxy is shutting down${code}.`;
    case "text-refused":
      return (
        `The proxy closed the connection because this page sent text where it ` +
        `expects bytes; this is a bug in WebMUSH${code}.`
      );
    case "message-too-big":
      return (
        `The proxy closed the connection because this page sent a message that ` +
        `was too large; this is a bug in WebMUSH${code}.`
      );
    case "connection-lost":
      return `The connection was lost${code}.`;
    default:
      return unreachable(reason);
  }
}

function unreachable(value: never): never {
  throw new Error(`not handled: ${JSON.stringify(value)}`);
}

/** The connection's state in a few words. */
export function describeConnection(status: ConnectionStatus): string {
  switch (status.state) {
    case "disconnected":
      return "Not connected.";
    case "connecting":
      return "Connecting…";
    case "connected":
      return "Connected.";
    case "closed":
      return describeCloseReason(status.reason);
    default:
      return unreachable(status);
  }
}

/** The world's state in a few words. Store paths are shown as Windows-1252 bytes. */
export function describeWorld(world: WorldStatus): string {
  switch (world.state) {
    case "none":
      return "No world open.";
    case "opening":
      return `Opening ${decodeBytes(world.file, "windows-1252")}: ${world.progress}`;
    case "open":
      return decodeBytes(world.name, world.encoding);
    case "failed":
      return `Could not open ${decodeBytes(world.file, "windows-1252")}: ${world.reason}`;
    default:
      return unreachable(world);
  }
}

/** "plugin “X”, alias “y”" or "the world's trigger “y”". */
export function describeSource(source: ScriptSource, encoding: Encoding): string {
  const item = `${source.item.type} “${decodeBytes(source.item.name, encoding)}”`;
  if (source.item.type === "script") {
    return source.plugin === null
      ? "the world's script"
      : `the script of plugin “${decodeBytes(source.plugin.name, encoding)}”`;
  }
  return source.plugin === null
    ? `the world's ${item}`
    : `plugin “${decodeBytes(source.plugin.name, encoding)}”, ${item}`;
}

const megabytes = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MB`;

/** A notice in words, and any detail (a traceback) shown beneath it. */
export function describeNotice(
  notice: Notice,
  encoding: Encoding,
): { readonly text: string; readonly detail: string | null } {
  switch (notice.notice) {
    case "scriptError":
      return {
        text: `Script error in ${describeSource(notice.source, encoding)}: ${decodeBytes(
          notice.message,
          encoding,
        )}`,
        detail: notice.traceback === null ? null : decodeBytes(notice.traceback, encoding),
      };
    case "stopped":
      return { text: `Stopped ${describeSource(notice.source, encoding)}.`, detail: null };
    case "disabled":
      return {
        text: `Disabled ${describeSource(notice.source, encoding)} because ${
          notice.because === "stopped" ? "it was stopped" : "it was running when the engine failed"
        }.`,
        detail: null,
      };
    case "regexLimit":
      return {
        text: `The pattern of ${describeSource(
          notice.source,
          encoding,
        )} took too long and was treated as not matching.`,
        detail: null,
      };
    case "storageNearlyFull":
      return {
        text: `Storage is nearly full: ${megabytes(notice.used)} of ${megabytes(
          notice.quota,
        )} used.`,
        detail: null,
      };
    case "pluginNotLoaded": {
      const f = notice.report.failure;
      const file = decodeBytes(notice.report.file, "windows-1252");
      const script = notice.report.warnings.find(
        (w) => decodeBytes(w.type, "windows-1252") === "Script error",
      );
      const why =
        script !== undefined
          ? decodeBytes(script.message, encoding)
          : f === null
            ? "no reason was given"
            : `${decodeBytes(f.message, encoding)} (line ${f.line})`;
      const lines = [...notice.report.warnings, ...(f === null ? [] : [f])].map(
        (m) =>
          `${decodeBytes(m.file, "windows-1252")}, line ${m.line}: ${decodeBytes(
            m.message,
            encoding,
          )} (${decodeBytes(m.type, "windows-1252")})`,
      );
      return {
        // The file relative to the install folder; the lines below quote it whole.
        text: `The plugin ${shownPath(file)} did not load: ${why}.`,
        detail: lines.length === 0 ? null : lines.join("\n"),
      };
    }
    case "worldWarnings": {
      const file = decodeBytes(notice.report.file, "windows-1252");
      const n = notice.report.warnings.length;
      return {
        text:
          `The world file ${file} gave ${n} warning${n === 1 ? "" : "s"} as it opened ` +
          "(what it could not load is left out).",
        detail: notice.report.warnings
          .map(
            (m) =>
              `${decodeBytes(m.file, "windows-1252")}, line ${m.line}: ${decodeBytes(
                m.message,
                encoding,
              )} (${decodeBytes(m.type, "windows-1252")})`,
          )
          .join("\n"),
      };
    }
    case "passwordDropped":
      return {
        text: `The world file ${decodeBytes(
          notice.file,
          "windows-1252",
        )} held a saved password. WebMUSH does not keep saved passwords.`,
        detail: null,
      };
    default:
      return unreachable(notice);
  }
}

/** The engine is reloading after its module died. */
export function describeRestarting(m: EngineRestartingMessage, encoding: Encoding): string {
  const what = m.running === null ? "" : ` while running ${describeSource(m.running, encoding)}`;
  return (
    `The script engine failed${what} and is reloading the world. ` + "The connection stays open."
  );
}

/** The engine is back. */
export function describeRestarted(m: EngineRestartedMessage, encoding: Encoding): string {
  const disabled =
    m.disabled === null ? "" : ` ${describeSource(m.disabled, encoding)} was disabled.`;
  const lost =
    m.lastSaved === null
      ? " The world had never been saved, so changes made in this session were lost."
      : ` Changes made since ${new Date(m.lastSaved).toLocaleString()} were lost.`;
  return `The world is loaded again.${disabled}${lost}`;
}

/** Shown when any message has another protocol version. */
export const VERSION_MISMATCH =
  "This page and the engine are from different versions of WebMUSH (a stale cached file). " +
  "Reload the page to get the current version.";

/** The worker's file did not load: the address the page tried, and what the browser said if anything. */
export function engineNotLoaded(address: string, detail: string): string {
  const said = detail === "" ? "" : ` The browser said: ${detail}`;
  return (
    `The engine did not load. The page tried to start it from ${address}, and it did ` +
    `not run.${said}`
  );
}

/** Why start-up failed, for the player. */
export function describeFailure(reason: StartFailure, message: string): string {
  const lead = {
    version: VERSION_MISMATCH,
    elsewhere:
      "WebMUSH is already open in another tab, which holds the saved worlds. " +
      "Close it, then reload this page.",
    module: "The script engine could not be loaded.",
    storage: "The saved worlds could not be opened.",
  }[reason];
  return message === "" || reason === "version" ? lead : `${lead} ${message}`;
}

/** One warning that stays on screen for the whole session. */
export interface SessionWarning {
  readonly id: Degradation | "no-workers";
  readonly text: string;
}

const WARNINGS: Record<SessionWarning["id"], string> = {
  "no-storage":
    "Nothing will be saved: this browser does not give the page its private " +
    "file system (it may be in a private window), so worlds and plugins live in memory only.",
  "not-persistent":
    "The browser has not agreed to keep this site's data: saved worlds may " +
    "be cleared when space runs low.",
  "no-dialogs":
    "Dialogs from scripts cannot work: the page is not cross-origin isolated " +
    "(the server did not send the isolation headers), so shared memory is unavailable. " +
    "A script that asks a question gets an error at once.",
  "no-stop":
    "Runaway scripts cannot be stopped: the page is not cross-origin isolated, " +
    "so there is no shared memory for the stop signal.",
  "no-workers": "This browser cannot run WebMUSH: it does not offer module workers.",
};

/**
 * The session warnings from what the page found and what the engine reported,
 * each once, in a fixed order.
 */
export function sessionWarnings(
  found: PageFindings,
  degraded: readonly Degradation[],
): SessionWarning[] {
  const ids = new Set<SessionWarning["id"]>(degraded);
  if (!found.privateFileSystem) ids.add("no-storage");
  if (!found.crossOriginIsolated) {
    ids.add("no-dialogs");
    ids.add("no-stop");
  }
  if (!found.workers) ids.add("no-workers");
  const order: SessionWarning["id"][] = [
    "no-workers",
    "no-storage",
    "not-persistent",
    "no-dialogs",
    "no-stop",
  ];
  return order.filter((id) => ids.has(id)).map((id) => ({ id, text: WARNINGS[id] }));
}

/**
 * The scroll-lock button: how many lines arrived below while the player read
 * above. There is no text for none: the button is hidden until a line arrives.
 */
export function describeUnseen(count: number): string {
  return `${count.toLocaleString("en")} new line${count === 1 ? "" : "s"} below: go to the newest`;
}

/** The scroll-lock button's words, or null when it stays hidden: following, or nothing new below. */
export function scrollNotice(following: boolean, unseen: number): string | null {
  return following || unseen === 0 ? null : describeUnseen(unseen);
}
