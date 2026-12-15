// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The list of the player's worlds and what can be done with each, and the
// one notice that says what state the client is in, from what the engine
// has reported. No DOM: app.ts draws what this returns.
//
// The engine holds one world at a time. Another world can be opened while
// the open one is not connected: the page closes it first and opens the next
// once the engine reports it closed. While a world is connected, the others
// cannot be opened, so a live connection is never dropped by a stray click.
//
// A client for one MUD has no list: its notice says when its own world file
// is not in the store, and offers to import it rather than to make a world.

import type { ConnectionStatus, WorldStatus } from "../protocol/session.ts";
import type { Target } from "./newworld.ts";
import { describeCloseReason } from "./words.ts";

export type WorldAction = "open" | "close" | "connect" | "disconnect" | "download" | "delete";

/** What can be done to a world's file whatever its state (deleting the open one is refused with why). */
export type ManageAction = Extract<WorldAction, "download" | "delete">;

/**
 * A world in the page's list: its file in the store, its name, and its
 * target (the world's site, or the MUD chosen for it, when `site` and
 * `port` give the address its file names).
 */
export interface WorldItem {
  readonly file: Uint8Array;
  readonly name: string;
  readonly target: string;
  readonly site?: string;
  readonly port?: number;
}

export interface WorldRow {
  readonly file: Uint8Array;
  readonly name: string;
  /** The MUD it connects to, for the player: the proxy's title for it, or its name. */
  readonly mud: string;
  /** Why the world cannot connect as it stands (the server does not offer its MUD), or null. */
  readonly targetProblem: string | null;
  /** The address the world file itself names, when a MUD was chosen for it here, in words. */
  readonly address: string | null;
  /** Choosing which of the server's MUDs the world connects to, or null when there is none to choose. */
  readonly choice: TargetChoice | null;
  /** In words, for the player. */
  readonly state: string;
  readonly current: boolean;
  /** What the player can do now, in the order shown. */
  readonly actions: readonly WorldAction[];
  /** Actions shown but not available now, with why. */
  readonly unavailable: string | null;
  /** Downloading and deleting, shown apart from the actions above. */
  readonly manage: readonly ManageAction[];
}

export type BannerId =
  "starting" | "no-worlds" | "failed" | "restarting" | "restarted" | "dropped" | "no-world-file";

export interface Banner {
  readonly id: BannerId;
  readonly tone: "info" | "warning" | "problem";
  readonly text: string;
  /** A button the banner offers, if any. */
  readonly action: "reload" | "connect" | "dismiss" | "new-world" | "import" | null;
}

/** What the worlds panel needs from the page's view. */
export interface WorldsInput {
  readonly phase: "idle" | "starting" | "ready" | "failed" | "exportOnly";
  readonly failure: string | null;
  readonly failureReason: "version" | "elsewhere" | "module" | "storage" | "engine" | null;
  readonly worlds: readonly WorldItem[];
  /** The MUDs the server offers, or null while not known. */
  readonly targets: readonly Target[] | null;
  readonly world: WorldStatus;
  readonly worldText: string;
  readonly connection: ConnectionStatus;
  readonly restarting: string | null;
  readonly restarted: string | null;
  /** The page can make a new world. */
  readonly canMake: boolean;
  /** A world the page will open once the engine reports the current one closed. */
  readonly opening: Uint8Array | null;
  /**
   * A client for one MUD: its name for the player, the world file it opens
   * and whether that file is in the store. Null for a client that keeps any
   * number of worlds.
   */
  readonly single?: {
    readonly title: string;
    readonly world: string;
    readonly exists: boolean;
  } | null;
}

export function sameFile(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The connection ended other than by the player (or the world) closing it. */
export function dropped(connection: ConnectionStatus): boolean {
  return connection.state === "closed" && connection.reason.kind !== "client-closed";
}

function connectionWords(c: ConnectionStatus): string {
  switch (c.state) {
    case "disconnected":
      return "open, not connected";
    case "connecting":
      return "open, connecting…";
    case "connected":
      return "open, connected";
    case "closed":
      return c.reason.kind === "client-closed" ? "open, disconnected" : "open, connection lost";
  }
}

/** The MUD a world connects to, in words, and why it cannot connect if the server does not offer it. */
export function worldTarget(
  target: string,
  targets: readonly Target[] | null,
): { readonly mud: string; readonly problem: string | null } {
  if (target === "") {
    return {
      mud: "no MUD named",
      problem: "This world names no MUD, so it cannot connect.",
    };
  }
  if (targets === null) return { mud: target, problem: null };
  const t = targets.find((x) => x.name === target);
  if (t !== undefined) return { mud: t.title, problem: null };
  return {
    mud: target,
    problem: `This server does not offer the MUD “${target}”, so this world cannot connect here.`,
  };
}

/** Choosing the MUD a world connects to. */
export interface TargetChoice {
  /** The server's MUDs, to choose from. */
  readonly targets: readonly Target[];
  /** The one to show chosen at first, or "" for none. */
  readonly preselect: string;
  /**
   * Offer the choice without being asked: the world's MUD is not offered
   * here and exactly one is, so it is almost certainly the one meant.
   */
  readonly atOnce: boolean;
}

/**
 * Whether and how the player can choose the MUD a world connects to: any
 * world can be pointed at one of the server's MUDs (a world imported from
 * MUSHclient names its MUD by host, which the server does not take). The
 * target whose name is the world's `site` is chosen at first, else the
 * world's current one if offered, else the only one.
 */
export function targetChoice(
  entry: WorldItem,
  targets: readonly Target[] | null,
): TargetChoice | null {
  if (targets === null || targets.length === 0) return null;
  const site = entry.site ?? entry.target;
  const has = (name: string) => targets.some((t) => t.name === name);
  const preselect = has(site)
    ? site
    : has(entry.target)
      ? entry.target
      : targets.length === 1
        ? (targets[0]?.name ?? "")
        : "";
  return { targets, preselect, atOnce: !has(entry.target) && targets.length === 1 };
}

/** The address a world's file names, when a MUD was chosen for it here. */
export function fileAddress(entry: WorldItem): string | null {
  if (entry.site === undefined) return null;
  const port = entry.port === undefined ? "" : `, port ${entry.port}`;
  return `Its world file names ${
    entry.site === "" ? "no address" : entry.site
  }${port}, kept as it was.`;
}

/** The question asked before deleting a world. */
export function deleteQuestion(name: string): string {
  return (
    `Delete the world “${name}”? Its file is removed from this browser and cannot be ` +
    "brought back, unless you have downloaded a copy."
  );
}

/** Why a world cannot be deleted now, or null when it can. */
export function cannotDelete(v: WorldsInput, file: Uint8Array): string | null {
  const w = v.world;
  if (w.state === "none" || w.state === "failed" || !sameFile(w.file, file)) return null;
  const name = v.worlds.find((x) => sameFile(x.file, file))?.name ?? "this world";
  return `“${name}” is open. Close it first: a world cannot be deleted while it is open.`;
}

/** The rows of the worlds list. */
export function worldRows(v: WorldsInput): WorldRow[] {
  const ready = v.phase === "ready" && v.restarting === null;
  const w = v.world;
  const busyFile = w.state === "none" ? null : w.file;
  const connected =
    w.state === "open" &&
    (v.connection.state === "connected" || v.connection.state === "connecting");
  return v.worlds.map((entry) => {
    const current = busyFile !== null && sameFile(busyFile, entry.file);
    const pending = v.opening !== null && sameFile(v.opening, entry.file);
    let state = "closed";
    let actions: WorldAction[] = [];
    let unavailable: string | null = null;
    if (current && w.state === "opening") state = "opening…";
    else if (current && w.state === "failed") {
      state = `could not open: ${w.reason}`;
      actions = ["open"];
    } else if (current && w.state === "open") {
      state = connectionWords(v.connection);
      actions = connected ? ["disconnect", "close"] : ["connect", "close"];
    } else if (pending) state = "opening…";
    else if (connected) {
      unavailable = "Disconnect the open world first.";
    } else if (w.state === "opening" || v.opening !== null) {
      unavailable = "Another world is opening.";
    } else actions = ["open"];
    if (!ready) {
      actions = [];
      unavailable = null;
    }
    const { mud, problem } = worldTarget(entry.target, v.targets);
    return {
      file: entry.file,
      name: entry.name,
      mud,
      targetProblem: problem,
      address: fileAddress(entry),
      choice: ready ? targetChoice(entry, v.targets) : null,
      state,
      current,
      actions,
      unavailable,
      manage: ready ? ["download", "delete"] : [],
    };
  });
}

/** The one notice about the client's state, most important first, or null. */
/**
 * Whether the worlds panel is shown without the player asking for it, while
 * no world is open. A client for any number of worlds starts at its list, so
 * the panel is there from the start and the list fills in once the engine is
 * ready. A client for one MUD opens its own world by itself, so its panel
 * (the files, with no list) is shown only once the engine is ready and finds
 * that world's file missing, to be imported.
 */
export function panelWanted(v: WorldsInput): boolean {
  if (v.world.state !== "none") return false;
  const single = v.single ?? null;
  if (single === null) return v.phase === "idle" || v.phase === "starting" || v.phase === "ready";
  return v.phase === "ready" && !single.exists;
}

export function banner(v: WorldsInput): Banner | null {
  if (v.phase === "failed") {
    const reload =
      v.failureReason === "version" ||
      v.failureReason === "elsewhere" ||
      v.failureReason === "engine";
    return {
      id: "failed",
      tone: "problem",
      text: v.failure ?? "WebMUSH could not start.",
      action: reload ? "reload" : null,
    };
  }
  if (v.phase === "idle" || v.phase === "starting") {
    return { id: "starting", tone: "info", text: "Starting the script engine…", action: null };
  }
  // The export-only panel says everything there is to say.
  if (v.phase === "exportOnly") return null;
  if (v.restarting !== null) {
    return { id: "restarting", tone: "warning", text: v.restarting, action: null };
  }
  if (v.restarted !== null) {
    return { id: "restarted", tone: "info", text: v.restarted, action: "dismiss" };
  }
  if (v.world.state === "open" && dropped(v.connection) && v.connection.state === "closed") {
    return {
      id: "dropped",
      tone: "warning",
      text: `${describeCloseReason(v.connection.reason)} You can connect again.`,
      action: "connect",
    };
  }
  const single = v.single ?? null;
  if (single !== null) {
    if (single.exists) return null;
    return {
      id: "no-world-file",
      tone: "warning",
      text:
        `${single.title}'s world file (${single.world}) is not in this browser: this build ` +
        "has no preloaded files. Import the world file from MUSHclient, or a zip of your " +
        "MUSHclient folder.",
      action: "import",
    };
  }
  if (v.worlds.length === 0) {
    return {
      id: "no-worlds",
      tone: "info",
      text: v.canMake
        ? "You have no worlds yet. Make one to choose the MUD to play."
        : "You have no worlds yet, and this version of WebMUSH cannot make one on the page.",
      action: v.canMake ? "new-world" : null,
    };
  }
  return null;
}
