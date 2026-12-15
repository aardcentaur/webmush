// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The new-world form's logic: the MUDs the proxy offers, and checking what
// the player filled in. A world is a name and one of the proxy's targets
// (the browser never names a host or port; the proxy maps the target to
// one). The form has no password field and no connect-text field: WebMUSH
// keeps no saved password.
//
// The proxy lists its targets at `targets`, beside the WebSocket, as JSON:
// `[{"name": "amethyst", "title": "Amethyst"}, ...]`, without addresses.

import { decodeBytes, encodeText } from "./text.ts";

/** A MUD the proxy can connect to. */
export interface Target {
  /** The target's name, as the world file's site holds it. */
  readonly name: string;
  /** For the player. */
  readonly title: string;
}

/** A target name: 1 to 64 characters from A-Z a-z 0-9 . _ - (the proxy's rule). */
export const TARGET_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** The targets from the proxy's JSON, or a sentence saying what was wrong with it. */
export function parseTargets(value: unknown): Target[] | string {
  if (!Array.isArray(value)) return "The server's list of MUDs is not a list.";
  const out: Target[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) {
      return "The server's list of MUDs holds something that is not a MUD.";
    }
    const name = (item as Record<string, unknown>)["name"];
    const title = (item as Record<string, unknown>)["title"];
    if (typeof name !== "string" || !TARGET_NAME.test(name)) {
      return "The server's list of MUDs holds a name that is not allowed.";
    }
    out.push({ name, title: typeof title === "string" && title !== "" ? title : name });
  }
  return out;
}

/** Longest world name accepted, in characters. */
export const MAX_NAME = 100;

/** Characters a world name may not hold: they cannot be in a file name. */
const NOT_IN_FILE_NAMES = /[\\/:*?"<>|]/;

/** A control character (below space, or delete). */
const hasControl = (s: string): boolean => [...s].some((c) => c < " " || c === "\x7f");

export interface NewWorldProblem {
  readonly field: "name" | "target";
  readonly text: string;
}

export type NewWorldCheck =
  | { readonly ok: true; readonly name: string; readonly target: string }
  | { readonly ok: false; readonly problems: readonly NewWorldProblem[] };

/**
 * Checks the form: a name (trimmed, not empty, not too long, usable in a file
 * name, written in the characters a world file holds, not the name of a
 * world the player has already) and a target from the proxy's list.
 */
export function checkNewWorld(
  input: { readonly name: string; readonly target: string },
  targets: readonly Target[],
  existing: readonly string[],
): NewWorldCheck {
  const problems: NewWorldProblem[] = [];
  const name = input.name.trim();
  if (name === "") problems.push({ field: "name", text: "Give the world a name." });
  else if (name.length > MAX_NAME) {
    problems.push({ field: "name", text: `Keep the name to ${MAX_NAME} characters or fewer.` });
  } else if (NOT_IN_FILE_NAMES.test(name) || hasControl(name)) {
    problems.push({
      field: "name",
      text: 'A world name cannot hold any of \\ / : * ? " < > |.',
    });
  } else if (decodeBytes(encodeText(name, "windows-1252"), "windows-1252") !== name) {
    problems.push({
      field: "name",
      text: "Use letters, digits and punctuation of Western European languages in the name.",
    });
  } else if (existing.some((e) => e.toLowerCase() === name.toLowerCase())) {
    problems.push({ field: "name", text: "You already have a world with that name." });
  }
  if (input.target === "") problems.push({ field: "target", text: "Choose the MUD." });
  else if (!targets.some((t) => t.name === input.target)) {
    problems.push({ field: "target", text: "That MUD is not in the server's list." });
  }
  return problems.length === 0 ? { ok: true, name, target: input.target } : { ok: false, problems };
}
