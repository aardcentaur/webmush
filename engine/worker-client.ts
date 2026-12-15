// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A client built for one MUD. The server says which MUD (its target name),
// which world file to open and which of that world's plugins to leave out,
// in its answer to `GET client`. The engine asks for that answer itself
// (the page's word is never taken for it) and holds to it whatever the page
// does: only that world opens, every connection goes to that target
// whatever the world file's `site` says, worlds are neither made nor
// deleted, and the named plugins are not loaded.
//
// The player may bring their own world file for the MUD (imported from
// MUSHclient, naming whatever host they used) and choose it in place of the
// configured one. The choice is a one-line text file in the player's layer
// (`CHOICE_FILE`) naming the world file relative to the install folder. The
// configured file is never written by the choice, so it stays the fallback:
// when the chosen file is gone, or the choice is removed, the configured one
// opens again. The choice is read back with the same checks as when it was
// made, since a plugin (through `io`) or an import can write that file too.

import type { Bytes } from "../protocol/envelope.ts";
import type { RequestError } from "../protocol/requests.ts";
import type { SingleSettings } from "../protocol/client-settings.ts";
import type { ClientSetup, ClientWorld } from "../protocol/startup.ts";
import type { BundleEntry, ByteString, Storage } from "./api/storage.ts";
import { bytes, text } from "./script/bytes.ts";
import { loadWorld } from "./script/xml/loader.ts";
import { DEFAULTS_RECORD } from "./storage/defaults.ts";
import { EACCES, isError, plainReason, refuse } from "./storage/errors.ts";
import { fromInstall } from "./storage/transfer.ts";
import { fold } from "./storage/winpath.ts";

/** Where the player's choice of world file is kept, relative to the install folder. */
export const CHOICE_FILE = "webmush\\client-world.txt";

/** The single-MUD settings as the engine uses them. */
export interface ClientMode {
  /** The proxy's target name every connection goes to. */
  readonly target: string;
  /** The configured world file, relative to the install folder. */
  readonly world: ByteString;
  /** Plugin file names not loaded, folded to upper case. */
  readonly skip: ReadonlySet<string>;
}

/** The page's `start.client` as the engine would keep it (only compared with the server's). */
export function clientMode(setup: ClientSetup): ClientMode {
  return {
    target: setup.target,
    world: text(setup.world),
    skip: new Set(setup.skipPlugins.map((p) => fold(fileName(text(p))))),
  };
}

/** The server's settings, read by the engine itself, as it holds to them. */
export function modeFromSettings(settings: SingleSettings): ClientMode {
  return {
    target: settings.target,
    world: windows1252(settings.world),
    skip: new Set(settings.skipPlugins.map((p) => fold(fileName(windows1252(p))))),
  };
}

/** Whether two modes are the same client: target, world file and plugins left out. */
export function sameMode(a: ClientMode | null, b: ClientMode | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.target === b.target &&
    fold(a.world) === fold(b.world) &&
    a.skip.size === b.skip.size &&
    [...a.skip].every((p) => b.skip.has(p))
  );
}

let cp1252: Map<number, number> | null = null;

/** Text from the server's JSON as Windows-1252 bytes, one per character (`?` for none). */
export function windows1252(value: string): ByteString {
  if (cp1252 === null) {
    cp1252 = new Map();
    const d = new TextDecoder("windows-1252");
    for (let b = 0; b < 256; b++) cp1252.set(d.decode(new Uint8Array([b])).codePointAt(0)!, b);
  }
  let out = "";
  for (const ch of value) out += String.fromCharCode(cp1252.get(ch.codePointAt(0)!) ?? 0x3f);
  return out;
}

/** The last part of a Windows or URL-style path. */
export function baseName(path: ByteString): ByteString {
  return path.replace(/^.*[\\/]/, "");
}

/**
 * A file's own name as Windows reads it from the last part of a path: no
 * stream (`name:stream`, `name::$DATA`) and no trailing dots or spaces, which
 * Windows drops ("x.xml. ." is "x.xml").
 */
function fileName(path: ByteString): ByteString {
  return baseName(path)
    .replace(/:.*$/, "")
    .replace(/[. ]+$/, "");
}

/**
 * The name of the file `path` reaches, folded, as the store resolves it:
 * the store's own full path (its current folder, `.` and `..`, both
 * separators, trailing dots and spaces, streams and the case of names all
 * as the store reads them), then the last name of that. A path the store
 * cannot resolve is read by the same Windows rules alone.
 */
export function storeFileName(storage: Storage, path: ByteString): ByteString {
  const full = storage.fullPath(path);
  return fold(fileName(isError(full) ? path : full));
}

/**
 * Whether a plugin file is one the client leaves out: by the name of the
 * file the path reaches in the store, without regard to case. Every way of
 * loading a plugin (the world file, `LoadPlugin`, installing one from the
 * page) asks this with the path it will read, so no other spelling of the
 * same file gets past it.
 */
export function skipsPlugin(mode: ClientMode, storage: Storage, path: ByteString): boolean {
  return mode.skip.has(storeFileName(storage, path));
}

/** Two paths relative to the install folder (or full) name the same file. */
export function sameStoreFile(storage: Storage, a: ByteString, b: ByteString): boolean {
  const fa = fromInstall(storage, a);
  const fb = fromInstall(storage, b);
  return !isError(fa) && !isError(fb) && fold(fa) === fold(fb);
}

function fileExists(storage: Storage, path: ByteString): boolean {
  const full = fromInstall(storage, path);
  if (isError(full)) return false;
  const st = storage.stat(full);
  return !isError(st) && st.kind === "file";
}

/** The world file the player chose, as written, or null for none. */
function readChoice(storage: Storage): ByteString | null {
  const data = storage.readFile(storage.installFolder + CHOICE_FILE);
  if (isError(data)) return null;
  const line = text(data).split(/\r?\n/)[0]?.trim() ?? "";
  return line === "" ? null : line;
}

/**
 * Why `file` (relative to the install folder) cannot be the client's world
 * file, or its full path: it must be a `.mcl` file directly in the worlds
 * folder, and it must exist.
 */
function worldProblem(
  storage: Storage,
  file: ByteString,
): { readonly full: ByteString } | { readonly error: RequestError } {
  const full = fromInstall(storage, file);
  const worlds = fold(storage.installFolder + "worlds\\");
  if (
    isError(full) ||
    !fold(full).startsWith(worlds) ||
    full.slice(worlds.length).includes("\\") ||
    full.includes(":", 2) ||
    !/\.mcl$/i.test(full)
  ) {
    return { error: { code: "rejected", message: `${file} is not a world in the worlds folder.` } };
  }
  if (!fileExists(storage, full)) {
    return { error: { code: "not-found", message: `There is no world file ${file}.` } };
  }
  return { full };
}

/**
 * The world file the client opens now: the player's choice while it is a
 * world file in the worlds folder that exists, else the configured one. A
 * choice that fails those checks is passed over and `ignored` is told why.
 */
export function activeWorld(
  storage: Storage,
  mode: ClientMode,
  ignored?: (reason: string) => void,
): ClientWorld {
  const chosen = readChoice(storage);
  if (chosen !== null && !sameStoreFile(storage, chosen, mode.world)) {
    const checked = worldProblem(storage, chosen);
    if ("full" in checked) return { world: bytes(chosen), exists: true, chosen: true };
    ignored?.(`the world file chosen in ${CHOICE_FILE} was passed over: ${checked.error.message}`);
  }
  return { world: bytes(mode.world), exists: fileExists(storage, mode.world), chosen: false };
}

/**
 * The files a client for one MUD does not delete, each as a full store path
 * with why: the world file it opens now and the file holding the player's
 * choice, as `deleteWorld` keeps every world. A path the store cannot
 * resolve is left out.
 */
export function keptFiles(
  storage: Storage,
  mode: ClientMode,
): { readonly path: ByteString; readonly reason: string }[] {
  const active = text(activeWorld(storage, mode).world);
  const out: { readonly path: ByteString; readonly reason: string }[] = [];
  const add = (path: ByteString, reason: string): void => {
    const full = fromInstall(storage, path);
    if (!isError(full)) out.push({ path: full, reason });
  };
  add(active, `This client opens ${active}: it does not delete the world file it plays.`);
  add(CHOICE_FILE, `${CHOICE_FILE} holds the choice of world file: choose the world file instead.`);
  return out;
}

/**
 * Why a client for one MUD refuses to delete `path` (relative to the install
 * folder), or null (`keptFiles`).
 */
export function deleteRefused(storage: Storage, mode: ClientMode, path: ByteString): string | null {
  const full = fromInstall(storage, path);
  if (isError(full)) return null;
  return keptFiles(storage, mode).find((k) => fold(k.path) === fold(full))?.reason ?? null;
}

/** Why an import does not write the file holding the choice of world file. */
export const CHOICE_IMPORT_REASON = `${CHOICE_FILE} holds this browser's choice of world file; an import does not replace it.`;

/** Why an import does not write the store's record of the files that came with the client. */
export const RECORD_IMPORT_REASON =
  `${DEFAULTS_RECORD} is WebMUSH's own record of the files that came with the client; an ` +
  "import does not replace it.";

/** Whether an import target (a full store path) is the file holding the choice of world file. */
export function isChoiceFile(storage: Storage, target: ByteString): boolean {
  return sameStoreFile(storage, target, CHOICE_FILE);
}

/**
 * Why an import never writes `target` (a full store path), or null: the
 * file holding the choice of world file, and the store's record of the
 * files that came with the client, which only the store writes. Asked in
 * every client mode.
 */
export function importRefused(storage: Storage, target: ByteString): string | null {
  if (isChoiceFile(storage, target)) return CHOICE_IMPORT_REASON;
  if (sameStoreFile(storage, target, DEFAULTS_RECORD)) return RECORD_IMPORT_REASON;
  return null;
}

/**
 * The store as an import sees it: the same store, except that it never
 * writes a file `importRefused` names, whatever the files or the zip hold;
 * such an entry is reported as refused with its reason.
 */
export function importGuard(storage: Storage): Storage {
  return new Proxy(storage, {
    get(target, prop, receiver) {
      if (prop !== "importEntries") {
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      }
      const run: Storage["importEntries"] = async (root, entries, options) => {
        const refused = new Map<BundleEntry, string>();
        for (const e of entries) {
          const why = e.kind === "file" ? importRefused(target, root + e.path) : null;
          if (why !== null) refused.set(e, why);
        }
        const kept = entries.filter((e) => !refused.has(e));
        const report = await target.importEntries(root, kept, options);
        if (isError(report) || refused.size === 0) return report;
        return {
          ...report,
          failed: [
            ...report.failed,
            ...[...refused].map(([e, why]) => ({ path: e.path, error: refuse(EACCES, why) })),
          ],
        };
      };
      return run;
    },
  });
}

type Used = { readonly ok: ClientWorld } | { readonly error: RequestError };

/**
 * Makes `file` (relative to the install folder) the world file the client
 * opens; naming the configured file removes the choice. Only a world file in
 * the worlds folder that exists can be chosen.
 */
export function useWorld(storage: Storage, mode: ClientMode, file: ByteString): Used {
  const checked = worldProblem(storage, file);
  if ("error" in checked) return checked;
  const full = checked.full;
  const choice = storage.installFolder + CHOICE_FILE;
  if (sameStoreFile(storage, full, mode.world)) {
    const there = storage.stat(choice);
    if (!isError(there)) {
      const gone = storage.remove(choice);
      if (gone !== undefined) {
        return { error: { code: "failed", message: plainReason(gone, CHOICE_FILE) } };
      }
    }
    return { ok: activeWorld(storage, mode) };
  }
  const relative = full.slice(storage.installFolder.length);
  const folder = storage.installFolder + "webmush";
  if (isError(storage.stat(folder))) {
    const made = storage.mkdir(folder);
    if (made !== undefined) {
      return { error: { code: "failed", message: plainReason(made, "webmush") } };
    }
  }
  const written = storage.writeFile(choice, bytes(relative + "\r\n"));
  if (written !== undefined) {
    return { error: { code: "failed", message: plainReason(written, CHOICE_FILE) } };
  }
  return { ok: activeWorld(storage, mode) };
}

/**
 * The `site` a world file names, read with the world loader alone (no
 * includes, no plugins, no scripts); null when the bytes are not a world
 * file the loader accepts.
 */
export function worldSite(data: Uint8Array): Bytes | null {
  const path = "C:\\import\\world.mcl";
  const read = loadWorld(path, {
    readFile: (p) => (p === path ? data : null),
    newWorldId: () => "0".repeat(24),
  });
  if (read.world === null) return null;
  return bytes(read.world.alphaOptions["site"] ?? "");
}

/** The plain reasons single mode gives for what it refuses. */
export const SINGLE_MODE = {
  createWorld: "This client plays one MUD with its own world file: it does not make new worlds.",
  deleteWorld: "This client plays one MUD with its own world file: it does not delete worlds.",
  chooseTarget: "This client connects to its one MUD whatever a world file names.",
  notSingle: "This client is not set up for one MUD.",
  otherWorld: (active: ByteString, asked: ByteString) =>
    `This client opens only its own world file (${active}), not ${asked}.`,
} as const;
