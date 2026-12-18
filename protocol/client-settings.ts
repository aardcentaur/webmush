// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The server's settings for this client: the answer to `GET client`,
// relative to the client's root, and how an answer is read. The page and the
// engine each ask, and read the answer by this one rule:
//
//   { "mode": "single" | "many", "target": string | null, "world": string | null,
//     "title": string | null, "knownSites": string[], "skipPlugins": string[],
//     "maskTypingDefault": boolean, "webAccess": string[] }
//
// Every field but "mode" and "webAccess" matters only in single mode.
// "maskTypingDefault" is optional (absent is false): whether the page masks
// what is typed while the MUD has echo off for a player who has made no
// choice of their own. "webAccess" is optional (absent is none): the HTTPS
// URL prefixes scripts may request; the page drops an entry that is not one.
//
// The rule fails closed. Only two answers are definite: HTTP 200 with JSON
// that fits the shape above, and HTTP 404 (no such endpoint, as a plain
// static server answers), which means a client for any number of worlds.
// Anything else (no answer, a timeout, another status, text that is not
// JSON, JSON of another shape) says nothing about how the client is set up,
// and must never be taken as "many": a client for one MUD whose settings
// could not be read would otherwise lose every restriction it has.

/** A client for one MUD, as the server describes it. */
export interface SingleSettings {
  readonly mode: "single";
  /** The proxy's name for the MUD. */
  readonly target: string;
  /** The world file, relative to the install folder (`worlds\Amethyst.mcl`). */
  readonly world: string;
  /** The MUD's name for the player (the target when the server gives none). */
  readonly title: string;
  /** Host names an imported world file may name without a warning. */
  readonly knownSites: readonly string[];
  /** Plugin files of the world that are not loaded, by file name. */
  readonly skipPlugins: readonly string[];
  /** Whether typing is masked while echo is off for a player who has kept no choice. */
  readonly maskTypingDefault: boolean;
  /** HTTPS URL prefixes scripts may request; none by default. */
  readonly webAccess: readonly string[];
}

export type ClientSettings =
  { readonly mode: "many"; readonly webAccess: readonly string[] } | SingleSettings;

/** What one request for the settings gave, before it is read. */
export type SettingsResponse =
  { readonly status: number; readonly body: string } | { readonly error: string };

/** A definite answer, or why there is none yet. */
export type SettingsAnswer =
  | { readonly definite: true; readonly settings: ClientSettings }
  | { readonly definite: false; readonly reason: string };

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** The settings from parsed JSON, or the reason the JSON does not fit the shape. */
export function parseSettings(json: unknown): ClientSettings | string {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return "the answer is not a JSON object";
  }
  const o = json as Record<string, unknown>;
  const mode = o["mode"];
  const webAccess = o["webAccess"] === undefined ? [] : o["webAccess"];
  if (!isStrings(webAccess)) return "webAccess is not a list of strings";
  if (mode === "many") return { mode: "many", webAccess: [...webAccess] };
  if (mode !== "single") return `the mode ${JSON.stringify(mode)} is not "single" or "many"`;
  const target = o["target"];
  const world = o["world"];
  const title = o["title"];
  const knownSites = o["knownSites"] === undefined ? [] : o["knownSites"];
  const skipPlugins = o["skipPlugins"] === undefined ? [] : o["skipPlugins"];
  const maskTypingDefault = o["maskTypingDefault"] === undefined ? false : o["maskTypingDefault"];
  if (typeof target !== "string" || target === "") return "single mode names no target";
  if (typeof world !== "string" || world === "") return "single mode names no world file";
  if (title !== undefined && title !== null && typeof title !== "string") {
    return "the title is not a string";
  }
  if (!isStrings(knownSites)) return "knownSites is not a list of strings";
  if (!isStrings(skipPlugins)) return "skipPlugins is not a list of strings";
  if (typeof maskTypingDefault !== "boolean") return "maskTypingDefault is not true or false";
  return {
    mode: "single",
    target,
    world,
    title: typeof title === "string" && title !== "" ? title : target,
    knownSites: knownSites.filter((x) => x !== ""),
    skipPlugins: skipPlugins.filter((x) => x !== ""),
    maskTypingDefault,
    webAccess: [...webAccess],
  };
}

/** Reads one response to `GET client` by the rule above. */
export function readSettings(response: SettingsResponse): SettingsAnswer {
  if ("error" in response) {
    return { definite: false, reason: `the server could not be reached (${response.error})` };
  }
  if (response.status === 404) {
    return { definite: true, settings: { mode: "many", webAccess: [] } };
  }
  if (response.status !== 200) {
    return { definite: false, reason: `the server answered with status ${response.status}` };
  }
  let json: unknown;
  try {
    json = JSON.parse(response.body);
  } catch {
    return { definite: false, reason: "the server's answer is not JSON" };
  }
  const settings = parseSettings(json);
  if (typeof settings === "string") {
    return { definite: false, reason: `the server's answer does not fit: ${settings}` };
  }
  return { definite: true, settings };
}

/** How long to wait before asking again after the `attempt`th answer that was not definite (from 1). */
export function retryDelayMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, Math.min(attempt - 1, 5)));
}

/** How long one request for the settings may take before it counts as no answer. */
export const SETTINGS_TIMEOUT_MS = 5000;

/**
 * Whether two sets of settings describe the same client, by what the engine
 * holds to (the title, the known sites, the masking default and the web
 * access list matter only to the page).
 */
export function sameSettings(a: ClientSettings, b: ClientSettings): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === "many" || b.mode === "many") return true;
  const list = (x: readonly string[]): string => JSON.stringify(x.map((s) => s.toUpperCase()));
  return (
    a.target === b.target &&
    a.world.toUpperCase() === b.world.toUpperCase() &&
    list(a.skipPlugins) === list(b.skipPlugins)
  );
}
