// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// How the server says this client is set up, without the DOM. The page asks
// for `client` relative to the client's root as it starts (`<meta
// name="webmush-client">`) and reads the answer by the rule both it and the
// engine use (client-settings.ts), which fails closed: an answer that is
// not definite is asked for again, never taken for "many". "many" is the
// page as it always was: the player keeps any number of worlds. "single" is
// a client for one MUD: it opens that MUD's world file by itself, connects
// to that MUD whatever the world file names, and offers no world list, no
// new world and no deleting worlds.
//
// The page's reading is only for what it draws: the engine reads the
// settings itself and holds to its own reading, which `ready` carries; when
// the two differ the page takes the engine's.

import type { ClientSettings, SingleSettings } from "../protocol/client-settings.ts";
import type { ClientSetup } from "../protocol/startup.ts";
import { decodeBytes, encodeText } from "./text.ts";
import { insideInstall } from "./installpath.ts";

/** A client for one MUD, as the server describes it. */
export type SingleClient = SingleSettings;

export type ClientConfig = ClientSettings;

export const MANY: ClientConfig = { mode: "many", webAccess: [] };

/** What `start` tells the engine of a client for one MUD; nothing for "many". */
export function clientSetup(config: ClientConfig): ClientSetup | undefined {
  if (config.mode !== "single") return undefined;
  return {
    target: config.target,
    world: encodeText(config.world, "windows-1252"),
    skipPlugins: config.skipPlugins.map((p) => encodeText(p, "windows-1252")),
  };
}

/** The page's config again from what `start` carried (recorded conversations name only that). */
export function configFromSetup(setup: ClientSetup | undefined, title?: string): ClientConfig {
  if (setup === undefined) return MANY;
  return {
    mode: "single",
    target: setup.target,
    world: decodeBytes(setup.world, "windows-1252"),
    title: title ?? setup.target,
    knownSites: [],
    skipPlugins: setup.skipPlugins.map((p) => decodeBytes(p, "windows-1252")),
    maskTypingDefault: false,
    webAccess: [],
  };
}

/**
 * Whether what is typed while the MUD has echo off is masked for a player
 * who has kept no choice: the server's word for a client for one MUD, off
 * otherwise.
 */
export function maskTypingDefault(config: ClientConfig): boolean {
  return config.mode === "single" && config.maskTypingDefault;
}

/** A host name compared as DNS does: without regard to case, without a final dot. */
const host = (s: string): string => s.trim().toLowerCase().replace(/\.$/, "");

/**
 * The warning for an imported world file whose `site` is not among the
 * client's known sites, or null. A world file that names no site needs none.
 */
export function siteWarning(config: ClientConfig, site: string | null): string | null {
  if (config.mode !== "single" || site === null || site.trim() === "") return null;
  if (config.knownSites.some((k) => host(k) === host(site))) return null;
  return (
    `This world file is for ${site}; this client connects to ${config.title}. ` +
    `Its settings will be used with ${config.title}.`
  );
}

/** A world file's path relative to the install folder, from a full store path; null when outside it. */
export function installRelative(full: string): string | null {
  return insideInstall(full);
}

/** Two store paths name the same file (Windows ignores the case of ASCII letters). */
export function samePath(a: string, b: string): boolean {
  return a.replace(/\//g, "\\").toUpperCase() === b.replace(/\//g, "\\").toUpperCase();
}

/**
 * After an import in a client for one MUD: which of the world files it
 * wrote the page offers as the client's world. The configured file wins
 * when the import brought it; otherwise the only one; otherwise the player
 * chooses among them. Empty when no world file was written.
 */
export function worldOffer(
  config: SingleClient,
  written: readonly string[],
): { readonly candidates: readonly string[]; readonly preferred: string | null } {
  const worlds = written
    .map(installRelative)
    .filter((p): p is string => p !== null && /^worlds\\[^\\]+\.mcl$/i.test(p));
  const configured = worlds.find((w) => samePath(w, config.world));
  if (configured !== undefined) return { candidates: [configured], preferred: configured };
  return { candidates: worlds, preferred: worlds.length === 1 ? (worlds[0] ?? null) : null };
}
