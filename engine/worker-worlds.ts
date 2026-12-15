// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The player's worlds in the store: listing them, making a new one, choosing
// the MUD one connects to, and deleting one. A world is a MUSHclient world
// file in the worlds folder. A new world's file is written by the same loader
// and writer as any saved world, so it is a complete MUSHclient world file
// with MUSHclient's defaults, and never holds a password or connect text.
//
// The proxy's target a world connects to is its `site`, unless the player
// chose one in WebMUSH: a world imported from MUSHclient names its MUD by
// host and port, which the proxy does not take. The choice is kept as the
// world variable `webmush_target` (`TARGET_VARIABLE`), so the world file
// stays a valid MUSHclient world file with its own `site` and `port` as they
// were, and the choice survives every save (the writer writes the world's
// variables). Scripts of the world can see the variable, as any other.

import type { Bytes, Encoding } from "../protocol/envelope.ts";
import type { RequestError } from "../protocol/requests.ts";
import type { WorldEntry } from "../protocol/startup.ts";
import type { ByteString, Storage } from "./api/storage.ts";
import { bytes, text } from "./script/bytes.ts";
import { loadWorld } from "./script/xml/loader.ts";
import { saveWorld } from "./script/xml/writer.ts";
import { isError, plainReason } from "./storage/errors.ts";
import { fold } from "./storage/winpath.ts";

const INSTALL = "C:\\MUSHclient\\";
const WORLDS = "worlds\\";

/** Longest world name, in bytes (the page checks the same). */
export const MAX_WORLD_NAME = 100;

/** A target name: 1 to 64 of A-Z a-z 0-9 . _ - (the proxy's rule). */
export const TARGET_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** Characters a world name may not hold: they cannot be in a Windows file name. */
const NOT_IN_FILE_NAMES = /[\\/:*?"<>|]/;

/** Bytes Windows-1252 leaves undefined, which no text the page encodes holds. */
const NOT_WINDOWS_1252 = /[\x81\x8d\x8f\x90\x9d]/;

/** An attribute of a world file's `<world>` element, entities decoded; null when absent. */
export function worldAttribute(file: Uint8Array, name: string): string | null {
  const s = text(file.subarray(0, Math.min(file.length, 16384)));
  const tag = /<world\b([^>]*)>/i.exec(s);
  if (tag === null) return null;
  const value = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`, "i").exec(tag[1] ?? "");
  return value === null ? null : unescapeXml(value[1] ?? "");
}

function unescapeXml(s: string): string {
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "amp") return "&";
    if (k === "quot") return '"';
    if (k === "apos") return "'";
    const n = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return n < 256 ? String.fromCharCode(n) : "?";
  });
}

function escapeXml(s: string): string {
  return s.replace(/[<>&"]/g, (c) =>
    c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : "&quot;",
  );
}

/** The world variable that holds a target chosen in WebMUSH. */
export const TARGET_VARIABLE = "webmush_target";

/** The value of a world variable in a world file's text, or null; entities decoded. */
export function worldVariable(file: Uint8Array, name: string): string | null {
  const s = text(file);
  const re = /<variable\b([^>]*)>([^<]*)<\/variable>/gi;
  for (let m = re.exec(s); m !== null; m = re.exec(s)) {
    const n = /(?:^|\s)name\s*=\s*"([^"]*)"/i.exec(m[1] ?? "");
    if (n !== null && unescapeXml(n[1] ?? "").toLowerCase() === name) {
      return unescapeXml(m[2] ?? "");
    }
  }
  return null;
}

/** A world's entry from its file's bytes. */
export function worldEntry(file: string, data: Uint8Array | null): WorldEntry {
  const name = data === null ? null : worldAttribute(data, "name");
  const site = data === null ? null : worldAttribute(data, "site");
  const chosen = data === null ? null : worldVariable(data, TARGET_VARIABLE);
  const entry = {
    file: bytes(file),
    name: bytes(name ?? (file.split("\\").pop() ?? file).replace(/\.mcl$/i, "")),
  };
  if (chosen === null || chosen === "") return { ...entry, target: bytes(site ?? "") };
  const port = Number.parseInt(data === null ? "" : (worldAttribute(data, "port") ?? ""), 10);
  return {
    ...entry,
    target: bytes(chosen),
    site: bytes(site ?? ""),
    ...(Number.isInteger(port) ? { port } : {}),
  };
}

/**
 * A world file's text with the world variable `name` set to `value`: an
 * existing one replaced, or a new one put first in `<variables>` (made
 * before `</muclient>` when the file has none). Nothing else in the file
 * changes. Null when the file has no `</muclient>`.
 */
export function withWorldVariable(
  file: Uint8Array,
  name: string,
  value: string,
): Uint8Array | null {
  const s = text(file);
  const line = `<variable name="${escapeXml(name)}">${escapeXml(value)}</variable>`;
  const re = /<variable\b([^>]*)>[^<]*<\/variable>/gi;
  for (let m = re.exec(s); m !== null; m = re.exec(s)) {
    const n = /(?:^|\s)name\s*=\s*"([^"]*)"/i.exec(m[1] ?? "");
    if (n !== null && unescapeXml(n[1] ?? "").toLowerCase() === name) {
      return bytes(s.slice(0, m.index) + line + s.slice(m.index + m[0].length));
    }
  }
  const open = /<variables\b[^>]*?(\/?)>/i.exec(s);
  if (open !== null) {
    const at = open.index + open[0].length;
    if (open[1] === "/") {
      const tag = open[0].replace(/\s*\/>$/, ">");
      return bytes(s.slice(0, open.index) + `${tag}\r\n  ${line}\r\n</variables>` + s.slice(at));
    }
    return bytes(s.slice(0, at) + `\r\n  ${line}` + s.slice(at));
  }
  const end = s.search(/<\/muclient\s*>/i);
  if (end < 0) return null;
  return bytes(
    s.slice(0, end) +
      `\r\n<!-- variables -->\r\n\r\n<variables>\r\n  ${line}\r\n</variables>\r\n` +
      s.slice(end),
  );
}

/** The worlds in the store's worlds folder (both layers), by file name. */
export function listWorlds(storage: Storage): WorldEntry[] {
  const found = storage.readdir(`${INSTALL}${WORLDS}*.mcl`);
  if (!Array.isArray(found)) return [];
  const out: WorldEntry[] = [];
  for (const e of [...found].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (e.folder) continue;
    const file = `${WORLDS}${e.name}`;
    const data = storage.readFile(INSTALL + file);
    out.push(worldEntry(file, data instanceof Uint8Array ? data : null));
  }
  return out;
}

type Made = { readonly ok: WorldEntry } | { readonly error: RequestError };

const refuse = (message: string): Made => ({ error: { code: "rejected", message } });

/** Why a world name cannot be used, or null. `name` is already trimmed. */
export function worldNameProblem(
  name: ByteString,
  encoding: Encoding,
  existing: readonly WorldEntry[],
): string | null {
  if (name === "") return "A world needs a name.";
  if (name.length > MAX_WORLD_NAME) {
    return `A world's name is at most ${MAX_WORLD_NAME} characters long.`;
  }
  if (NOT_IN_FILE_NAMES.test(name)) return "A world's name cannot hold any of \\ / : * ? \" < > |.";
  if ([...name].some((c) => c < " " || c === "\x7f")) {
    return "A world's name cannot hold a control character.";
  }
  if (encoding === "windows-1252" && NOT_WINDOWS_1252.test(name)) {
    return "A world's name holds a byte that is not a Windows-1252 character.";
  }
  const folded = fold(name);
  if (existing.some((w) => fold(text(w.name)) === folded)) {
    return "There is a world with that name already.";
  }
  return null;
}

/**
 * The bytes of a new world file for `name` (already checked) and `target`:
 * the world as MUSHclient's defaults make it, loaded through the world
 * loader from a `<world defaults="y">` element and written by the world
 * writer, with no save date. `newId` gives the world's id, so the same
 * arguments and id give the same bytes. `failure` is the loader's reason
 * when it refuses.
 */
export function newWorldFile(
  name: ByteString,
  target: ByteString,
  encoding: Encoding,
  newId: () => string,
): { readonly data: Uint8Array } | { readonly failure: string } {
  const source = bytes(
    '<?xml version="1.0" encoding="iso-8859-1"?>\r\n<!DOCTYPE muclient>\r\n<muclient>\r\n' +
      `<world defaults="y" name="${escapeXml(name)}" site="${escapeXml(target)}"` +
      `${encoding === "utf-8" ? ' utf_8="y"' : ""} />\r\n</muclient>\r\n`,
  );
  const loaded = loadWorld("C:\\new world.mcl", {
    readFile: (p) => (p === "C:\\new world.mcl" ? source : null),
    newWorldId: newId,
  });
  if (loaded.world === null) return { failure: loaded.failure?.message ?? "no reason given" };
  return { data: saveWorld(loaded.world) };
}

/**
 * Makes a world file for `name` and `target` in the player's worlds
 * folder: the world as MUSHclient's defaults make it (loaded through the
 * world loader from a `<world defaults="y">` element), written by the world
 * writer. `newId` gives the world's id.
 */
export function createWorld(
  storage: Storage,
  request: { readonly name: Bytes; readonly target: Bytes; readonly encoding?: Encoding },
  newId: () => string,
): Made {
  const encoding = request.encoding ?? "windows-1252";
  const name = text(request.name).replace(/^ +| +$/g, "");
  const target = text(request.target);
  const problem = worldNameProblem(name, encoding, listWorlds(storage));
  if (problem !== null) return refuse(problem);
  if (!TARGET_NAME.test(target)) {
    return refuse("A MUD's name is 1 to 64 of A-Z a-z 0-9 . _ - (as the proxy names them).");
  }
  const file = `${WORLDS}${name}.mcl`;
  const path = INSTALL + file;
  const there = storage.stat(path);
  if (!isError(there)) return refuse(`There is a file ${file} already.`);

  const fresh = newWorldFile(name, target, encoding, newId);
  if ("failure" in fresh) {
    return {
      error: { code: "failed", message: `The new world could not be made: ${fresh.failure}.` },
    };
  }
  const data = fresh.data;
  const folder = storage.stat(INSTALL + WORLDS);
  if (isError(folder)) {
    const made = storage.mkdir(INSTALL + WORLDS);
    if (made !== undefined) {
      return { error: { code: "failed", message: plainReason(made, INSTALL + WORLDS) } };
    }
  }
  const written = storage.writeFile(path, data);
  if (written !== undefined) {
    storage.remove(path);
    return { error: { code: "failed", message: plainReason(written, file) } };
  }
  return { ok: { file: bytes(file), name: bytes(name), target: bytes(target) } };
}

/** The full path of a world in the worlds folder, or why `file` is not one. */
function worldPath(storage: Storage, file: ByteString): string | RequestError {
  const full = storage.fullPath(INSTALL + file);
  const folder = fold(INSTALL + WORLDS);
  if (
    isError(full) ||
    !fold(full).startsWith(folder) ||
    full.slice(folder.length).includes("\\") ||
    !/\.mcl$/i.test(full)
  ) {
    return { code: "rejected", message: `${file} is not a world in the worlds folder.` };
  }
  return full;
}

/**
 * Chooses the target a closed world connects to: the variable is set in
 * its file, which is written back otherwise unchanged. (The open world's
 * choice goes through its model instead; see `TARGET_VARIABLE`.)
 */
export function chooseTarget(storage: Storage, file: ByteString, target: ByteString): Made {
  if (!TARGET_NAME.test(target)) {
    return refuse("A MUD's name is 1 to 64 of A-Z a-z 0-9 . _ - (as the proxy names them).");
  }
  const full = worldPath(storage, file);
  if (typeof full !== "string") return { error: full };
  const data = storage.readFile(full);
  if (isError(data)) {
    return data.errno === 2
      ? { error: { code: "not-found", message: `There is no world file ${file}.` } }
      : { error: { code: "failed", message: plainReason(data, file) } };
  }
  const changed = withWorldVariable(data, TARGET_VARIABLE, target);
  if (changed === null) return refuse(`${file} is not a MUSHclient world file.`);
  const written = storage.writeFile(full, changed);
  if (written !== undefined) {
    return { error: { code: "failed", message: plainReason(written, file) } };
  }
  return { ok: worldEntry(file, changed) };
}

/**
 * Deletes the world file `file` (relative to the install folder, as
 * `WorldEntry.file` names it). `open` is the open world's file, if any.
 */
export function deleteWorld(
  storage: Storage,
  file: ByteString,
  open: ByteString | null,
): { readonly ok: Record<never, never> } | { readonly error: RequestError } {
  const full = worldPath(storage, file);
  if (typeof full !== "string") return { error: full };
  if (open !== null) {
    const openFull = storage.fullPath(INSTALL + open);
    if (!isError(openFull) && fold(openFull) === fold(full)) {
      return { error: { code: "rejected", message: "Close the world before deleting it." } };
    }
  }
  const there = storage.stat(full);
  if (isError(there) || there.kind !== "file") {
    return { error: { code: "not-found", message: `There is no world file ${file}.` } };
  }
  const removed = storage.remove(full);
  if (removed !== undefined) {
    return { error: { code: "failed", message: plainReason(removed, file) } };
  }
  return { ok: {} };
}
