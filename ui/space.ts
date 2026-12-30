// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What the page says about where the player's worlds are kept: how full the
// browser's storage for this site is, whether the browser has agreed to keep
// it, and the question that asks the browser to. No DOM: dom-space.ts draws
// these.
//
// Only a page can ask the browser to keep its data, and some browsers
// answer only from a click, so the question is a button the player presses.
//
// Some browsers (Safari) let a site hold only so many files open at once,
// and the store keeps every file open, so it keeps a budget of the player's
// own files and folders below that limit and refuses new ones past it. A
// store that already has more (made in another browser) opens with the
// extra files closed: kept and exported, but not opened, changed or deleted.
// The sentences here say the same as the store's own refusals.

import type { StorageLevel } from "../protocol/storage.ts";

/** Bytes in units a player reads: bytes, KB, MB or GB (of 1024). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "an unknown amount";
  if (n < 1024) return `${Math.round(n)} byte${Math.round(n) === 1 ? "" : "s"}`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v).toString()} ${units[u]}`;
}

/** The store's level as the engine last reported it. */
export interface SpaceState {
  readonly level: StorageLevel;
  readonly used: number;
  readonly quota: number | null;
}

export interface SpaceNotice {
  readonly tone: "warning" | "problem";
  readonly text: string;
  /** Whether the notice offers a download of everything. */
  readonly download: boolean;
}

function usedOf(s: SpaceState): string {
  return s.quota === null
    ? `${formatBytes(s.used)} used`
    : `${formatBytes(s.used)} of ${formatBytes(s.quota)} used`;
}

/**
 * The notice for the store's level: none at `ok`, a warning at `low`, a
 * problem at `full`, and at `stopped` a problem that lasts until the page is
 * reloaded.
 */
export function spaceNotice(s: SpaceState | null): SpaceNotice | null {
  if (s === null || s.level === "ok") return null;
  if (s.level === "stopped") {
    return {
      tone: "problem",
      download: false,
      text:
        "Storage has stopped answering. Worlds and scripts cannot read or save their files " +
        "until you reload this page. Nothing already saved is lost.",
    };
  }
  if (s.level === "low") {
    return {
      tone: "warning",
      download: true,
      text:
        `Storage for your worlds is getting full (${usedOf(s)}). Once it is full, ` +
        "worlds and scripts can no longer save. Download a copy of your worlds, and delete " +
        "worlds you no longer play.",
    };
  }
  return {
    tone: "problem",
    download: true,
    text:
      `Storage for your worlds is full (${usedOf(s)}). Saving is failing now: worlds ` +
      "and scripts cannot write their files. Download a copy of your worlds, then delete " +
      "worlds you no longer play to make room.",
  };
}

/**
 * Where asking the browser to keep the data stands:
 * - `ask`: the engine asked; the page shows the question;
 * - `asking`: the player pressed the button and the browser has not answered;
 * - `granted`: the browser agreed (a false answer closes the notice);
 * - `unavailable`: this browser offers no way to ask;
 * - `failed`: asking threw (`detail` says what the browser said).
 */
export type Persistence =
  | { readonly state: "ask" }
  | { readonly state: "asking" }
  | { readonly state: "granted" }
  | { readonly state: "unavailable" }
  | { readonly state: "failed"; readonly detail: string };

export interface PersistenceNotice {
  readonly tone: "info" | "warning";
  readonly text: string;
  /** The button: ask the browser, or close the notice. */
  readonly actions: readonly ("ask" | "dismiss")[];
}

/** The label of the button that asks the browser to keep the data. */
export const KEEP_BUTTON = "Keep my client configuration on this computer";

/** The notice for where asking stands. */
export function persistenceNotice(p: Persistence): PersistenceNotice {
  switch (p.state) {
    case "ask":
      return {
        tone: "info",
        text:
          "This browser may clear your saved client configuration (aliases, triggers, " +
          "scripts, plugins, etc.) when space runs short. Ask it to keep it?",
        actions: ["ask", "dismiss"],
      };
    case "asking":
      return { tone: "info", text: "Asking the browser…", actions: [] };
    case "granted":
      return {
        tone: "info",
        text:
          "This browser will keep your client configuration. It stays until you clear " +
          "this site's data yourself.",
        actions: ["dismiss"],
      };
    case "unavailable":
      return {
        tone: "info",
        text: "This browser can't be asked to keep your client configuration.",
        actions: ["dismiss"],
      };
    case "failed":
      return {
        tone: "warning",
        text: `Couldn't ask the browser to keep your client configuration (${p.detail}).`,
        actions: ["dismiss"],
      };
  }
}

/** What the store says about the browser's limit on files open at once (`storageUsage`). */
export interface FileCounts {
  /** The player's own files and folders, as the budget counts them. */
  readonly own: number;
  /** How many this browser lets WebMUSH keep; null when no limit is known. */
  readonly budget: number | null;
  /** The browser's limit on files open at once; null when none is known. */
  readonly limit: number | null;
}

/** The counts from a `storageUsage` result; null from an engine that does not give them. */
export function fileCounts(u: {
  readonly ownFiles?: number;
  readonly fileBudget?: number | null;
  readonly handleLimit?: number | null;
}): FileCounts | null {
  if (u.ownFiles === undefined) return null;
  return {
    own: u.ownFiles,
    budget: u.fileBudget ?? null,
    limit: u.handleLimit ?? null,
  };
}

/**
 * How many files the player has of how many this browser lets WebMUSH keep,
 * with why: "37 of about 221 files and folders. …". Null when no limit is
 * known, when nothing more is said.
 */
export function fileCountText(c: FileCounts | null): string | null {
  if (c === null || c.budget === null) return null;
  const n = (x: number) => x.toLocaleString("en-GB");
  return (
    `Your files: ${n(c.own)} of about ${n(c.budget)} files and folders. This browser lets ` +
    `a site keep only so many files, so new ones past about ${n(c.budget)} are refused.`
  );
}

/** The storage part of the panel, from `storageUsage`'s result. */
export function usageSummary(u: {
  readonly used: number;
  readonly quota: number | null;
  readonly persistent: boolean;
  readonly evictionProtected: boolean | null;
  readonly ownFiles?: number;
  readonly fileBudget?: number | null;
  readonly handleLimit?: number | null;
}): string {
  if (!u.persistent) {
    return (
      `Nothing is saved in this session: your worlds are kept in memory only ` +
      `(${formatBytes(u.used)}) and are lost when this tab closes.`
    );
  }
  const size =
    u.quota === null
      ? `Your worlds and files use ${formatBytes(u.used)}.`
      : `Your worlds and files use ${formatBytes(u.used)} of the ${formatBytes(
          u.quota,
        )} this browser allows this site.`;
  // Kept data needs no word; only a browser that may clear it, or one that
  // does not say, is worth a sentence.
  const kept =
    u.evictionProtected === true
      ? null
      : u.evictionProtected === false
        ? "This browser does not guarantee it will keep your configuration files. You should " +
          "download a backup regularly."
        : "Whether this browser will keep them is not known.";
  const counts = fileCountText(fileCounts(u));
  return [size, kept, counts].filter((t) => t !== null).join(" ");
}

/**
 * The storage line as the Options page and the file browser show it: the
 * figures from `storageUsage`, or, when they could not be read, why.
 */
export function storageLine(
  reply: { readonly ok: Parameters<typeof usageSummary>[0] } | { readonly problem: string | null },
): string {
  if ("ok" in reply) return usageSummary(reply.ok);
  return `How much storage is used is not known: ${reply.problem ?? ""}.`;
}
