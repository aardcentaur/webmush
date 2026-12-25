// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A scripted stand-in for the engine's worker, for checking the page in a
// browser before the real engine exists. It speaks the real protocol: on
// start it reports ready; opening and connecting play a short session (lines
// in colours, a link, UTF-8 text, a prompt left open, a surface with pixels and
// two overlapping hotspots); typed commands drive the rest:
//
//   ask <kind>   a dialog of that kind (inputbox when no kind); the worker
//                sleeps on the answer window, then writes what it read back
//                as a note (pieces, acknowledgements and all)
//   wait         a message box during a "running script" (run 7): the stop
//                control must wake it with the status "stopped"
//   big <kb>     an edit box whose answer is <kb> KiB, read in pieces
//   spam <n>     n lines in one batch
//   restart      the engine restarting and restarted, pending requests answered
//   notify       one of each notice
//   flood <n> <per> <ms>
//                n lines of mixed colours and styles, <per> to a batch, a
//                batch every <ms> milliseconds (default 100000 100 25)
//   drop         the connection is lost (as if the network failed)
//   persist      the engine asks the page to ask the browser to keep the data
//   space <level>
//                the store's level becomes ok, low or full
//   savefail     saving the world fails from now on (again: it works again)
//   limit        the store reports a browser that holds 253 files open and
//                a budget of 221 (again: no limit)
//
// A page whose address holds `exportonly` gets `exportOnly` in place of
// `ready`: WebMUSH "could not open all of its files". Then only `listFiles`
// and `exportEverything` are answered; with `exportonly-partial` the first
// download leaves one file out and names another as read without a handle.
// With `exportonly-unreadable` it says it met an error reading the files.
//
// Worlds, options, import and export, and the triggers, aliases, timers,
// variables and plugins (stand-in-items.ts, one set for every world) are kept in the stand-in's memory
// (forgotten on reload) and answered through the real requests. The
// stand-in's own world has options that differ from MUSHclient's defaults
// (`STAND_IN_OPTIONS`), so the page can be seen following them; a world the
// page makes has the defaults. Every world option MUSHclient has is answered,
// with its defaults and ranges (stand-in-options.ts), and `setOptions`
// refuses what the engine refuses: an unknown name, a value of the wrong
// kind, a number out of range, an unknown keypad key or a password; the 30
// keypad strings are answered and changed as the engine does. Each world's
// colours start as MUSHclient's defaults and are changed and refused as the
// engine does (stand-in-colours.ts). A zip is not read: planning one
// refuses it.
//
// Its store holds a few files that came with the client (one already
// modified, one already deleted) which, as the engine's, can be deleted
// (then listed as deleted when asked for), replaced (then modified) and
// restored; the open world's file and a loaded plugin's file carry the
// engine's locks, and a log it holds open refuses a delete.
//
// Pointer events and the stop detail are written back as notes, so a check
// can read them on the page.

import type { AnswerValue, AskRequest } from "../../protocol/ask.ts";
import type { Bytes } from "../../protocol/envelope.ts";
import { PROTOCOL_VERSION } from "../../protocol/envelope.ts";
import type { EngineHandlers } from "../../protocol/handlers.ts";
import type { Line, LineChange, Link } from "../../protocol/lines.ts";
import { STYLE } from "../../protocol/lines.ts";
import type { EngineToPage, PageToEngine } from "../../protocol/messages.ts";
import type { RequestError, RequestMessage, WorldColours } from "../../protocol/requests.ts";
import type { CloseReason, ConnectionStatus, WorldStatus } from "../../protocol/session.ts";
import type { ClientWorld, StartMessage } from "../../protocol/startup.ts";
import { readSettings } from "../../protocol/client-settings.ts";
import type { SettingsResponse, SingleSettings } from "../../protocol/client-settings.ts";
import { STOP_DETAIL, STOP_SIGNAL } from "../../protocol/stop.ts";
import { transferables } from "../../protocol/transfer.ts";
import { decodeAnswer, takePiece } from "../../protocol/answer.ts";
import { receive } from "../receive.ts";
import { StandInItems } from "./stand-in-items.ts";
import { checkedOptions, defaultOptions } from "./stand-in-options.ts";
import { changedColours, defaultColours, standInAdjust } from "./stand-in-colours.ts";

import type { ItemFields, PlannedImport, RequestOf, RequestOp } from "../../protocol/requests.ts";
import type { StorageLevel } from "../../protocol/storage.ts";
import type { WorldEntry } from "../../protocol/startup.ts";

const scope = self as unknown as {
  postMessage(message: unknown, options?: { transfer?: Transferable[] }): void;
  addEventListener(type: "message", listener: (e: MessageEvent) => void): void;
};

const V = PROTOCOL_VERSION;
const enc = new TextEncoder();
const dec = new TextDecoder();
const b = (text: string): Bytes => enc.encode(text);

function post(message: EngineToPage): void {
  scope.postMessage(message, { transfer: transferables(message) });
}

interface State {
  stop: Int32Array | null;
  window: SharedArrayBuffer | null;
  width: number;
  height: number;
  nextLine: number;
  openPrompt: number | null;
  nextAsk: number;
  world: WorldStatus;
  connection: ConnectionStatus;
  /** The address the stand-in's "proxy" told for the open world's latest connection. */
  mudAddress: string | null;
  pendingRequests: RequestMessage[];
  restarting: boolean;
  moves: number;
  /** Files by full path (`C:\MUSHclient\...`). */
  files: Map<string, Uint8Array>;
  /** Each world file's options. */
  options: Map<string, Record<string, Bytes | number>>;
  /** Each world file's colours, once changed (MUSHclient's defaults until then). */
  colours: Map<string, WorldColours>;
  saveFails: boolean;
  evictionProtected: boolean | null;
  /** The `limit` command: the store reports a limit on open files. */
  limited: boolean;
  /** The files are open only to be copied out (the page's address asked for it). */
  exportOnly: { leaveOut: number } | null;
}

const st: State = {
  stop: null,
  window: null,
  width: 800,
  height: 400,
  nextLine: 1,
  openPrompt: null,
  nextAsk: 1,
  world: { state: "none" },
  connection: { state: "disconnected" },
  mudAddress: null,
  pendingRequests: [],
  restarting: false,
  moves: 0,
  files: new Map(),
  options: new Map(),
  colours: new Map(),
  saveFails: false,
  evictionProtected: null,
  limited: false,
  exportOnly: null,
};

// Colours are 0x00BBGGRR.
const SILVER = 0xc0c0c0;
const GREEN = 0x00ff00;
const RED = 0x0000ff;
const BLUE = 0xff0000;
const YELLOW = 0x00ffff;
const CYAN = 0xffff00;

/**
 * A run: text, its colours as displayed, its style bits and link. An inverse
 * run's colours are given already swapped, as the engine sends them.
 */
type Part = readonly [
  text: string,
  fore: number,
  flags?: number,
  link?: Link | null,
  back?: number,
];

function makeLine(kind: Line["kind"], parts: readonly Part[], ended: boolean, id?: number): Line {
  const chunks = parts.map(([text]) => b(text));
  const text = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    text.set(c, at);
    at += c.length;
  }
  return {
    id: id ?? st.nextLine++,
    kind,
    text,
    runs: parts.map(([, fore, flags, link, back], i) => ({
      length: chunks[i]?.length ?? 0,
      fore,
      back: back ?? 0,
      flags: 0x0200 | (flags ?? 0),
      link: link ?? null,
    })),
    ended,
    time: Date.now(),
  };
}

function lines(changes: LineChange[]): void {
  post({ version: V, kind: "lines", changes });
}

/** Finishes the open prompt (without a line ending), as writing anything else does. */
function closePrompt(): LineChange[] {
  if (st.openPrompt === null) return [];
  const id = st.openPrompt;
  st.openPrompt = null;
  return [{ op: "finish", line: makeLine("mud", [["<100hp 50mn> ", YELLOW]], false, id) }];
}

function note(text: string, colour = CYAN): void {
  lines([...closePrompt(), { op: "finish", line: makeLine("note", [[text, colour]], true) }]);
}

function prompt(): void {
  const line = makeLine("mud", [["<100hp 50mn> ", YELLOW]], false);
  st.openPrompt = line.id;
  lines([{ op: "open", line }]);
}

function status(): void {
  post({
    version: V,
    kind: "status",
    world: st.world,
    connection: st.connection,
    lines: st.nextLine - 1,
  });
}

// --- Start-up and the session ----------------------------------------------------

/**
 * A client for one MUD, as the stand-in holds to it: read from `client.json`
 * beside this file, as the engine reads the server's `client`; when that
 * cannot be read, what the page was told in `start.client`. Null: any number
 * of worlds.
 */
let single: SingleSettings | null = null;
/** The world file the player chose in place of the configured one, or null. */
let chosenWorld: string | null = null;

async function readOwnSettings(page: StartMessage["client"]): Promise<SingleSettings | null> {
  let response: SettingsResponse;
  try {
    const r = await fetch(new URL("client.json", self.location.href), { cache: "no-store" });
    response = { status: r.status, body: await r.text() };
  } catch (e) {
    response = { error: String(e) };
  }
  const answer = readSettings(response);
  if (answer.definite) return answer.settings.mode === "single" ? answer.settings : null;
  post({
    version: V,
    kind: "log",
    level: "warning",
    text: `stand-in: its client.json could not be read (${answer.reason}); using the page's`,
  });
  if (page === undefined) return null;
  return {
    mode: "single",
    target: page.target,
    world: dec1252(page.world),
    title: page.target,
    knownSites: [],
    skipPlugins: page.skipPlugins.map(dec1252),
    maskTypingDefault: false,
    webAccess: [],
  };
}

/** The world file a client for one MUD opens now. */
function clientWorld(s: SingleSettings): ClientWorld {
  const file = chosenWorld ?? s.world;
  return {
    world: enc1252(file),
    exists:
      st.files.has(INSTALL + file) ||
      [...st.files.keys()].some((p) => p.toLowerCase() === (INSTALL + file).toLowerCase()),
    chosen: chosenWorld !== null,
  };
}

async function onStart(m: StartMessage): Promise<void> {
  single = await readOwnSettings(m.client);
  st.stop = m.stopSignal === null ? null : new Int32Array(m.stopSignal);
  st.window = m.answerWindow;
  st.width = m.page.output.width;
  st.height = m.page.output.height;
  const degraded: ("no-storage" | "no-dialogs" | "no-stop")[] = [];
  if (!m.found.privateFileSystem) degraded.push("no-storage");
  if (m.answerWindow === null) degraded.push("no-dialogs");
  if (m.stopSignal === null) degraded.push("no-stop");
  if (/exportonly/i.test(m.servedFrom)) {
    st.exportOnly = { leaveOut: /exportonly-partial/i.test(m.servedFrom) ? 1 : 0 };
    post({
      version: V,
      kind: "exportOnly",
      files: st.files.size,
      folders: 3,
      ...(/exportonly-unreadable/i.test(m.servedFrom) ? { unreadable: true } : {}),
    });
    return;
  }
  post({
    version: V,
    kind: "ready",
    worlds: worldList(),
    degraded,
    ...(single === null ? {} : { client: clientWorld(single), settings: single }),
  });
}

// --- The stand-in's store: worlds, options, files ------------------------------------

const INSTALL = "C:\\MUSHclient\\";
const enc1252 = (s: string): Bytes => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const dec1252 = (bytes: Bytes): string => String.fromCharCode(...bytes);
/** A world's site as text; empty when it has none. */
const siteOf = (options: Record<string, Bytes | number> | undefined): string => {
  const site = options?.["site"];
  return site instanceof Uint8Array ? dec.decode(site) : "";
};

/** The stand-in world's options that differ from MUSHclient's defaults. */
const STAND_IN_OPTIONS: Record<string, Bytes | number> = {
  arrow_keys_wrap: 1,
  max_output_lines: 2000,
  "keypad:5": b("glance"),
  "keypad:Ctrl+8": b("run north"),
};

function worldXml(name: string, site: string): Bytes {
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return enc1252(
    `<?xml version="1.0" encoding="iso-8859-1"?>\r\n<!DOCTYPE muclient>\r\n<muclient>\r\n` +
      `<world name="${esc(name)}" site="${esc(site)}" port="4000" />\r\n</muclient>\r\n`,
  );
}

function addWorld(name: string, site: string, options: Record<string, Bytes | number>): void {
  const path = `${INSTALL}worlds\\${name}.mcl`;
  st.files.set(path, worldXml(name, site));
  st.options.set(path, {
    ...defaultOptions(name),
    site: b(site),
    port: 4000,
    ...options,
  });
}

addWorld("Stand-in MUD", "stand-in", STAND_IN_OPTIONS);
// A world as MUSHclient would have it: its site is a host name, no target of the proxy's.
addWorld("Imported", "mud.example.org", {});

/** Targets chosen for worlds (`chooseTarget`), by full path. */
const chosenTargets = new Map<string, string>();

/** Keys bound by the stand-in's `keys` command. */
let boundKeys: { key: string; send: Bytes; sendTo: number; plugin: string | null }[] = [];

/** Two plugin files in storage: one that loads, one that does not. */
st.files.set(
  `${INSTALL}worlds\\plugins\\stand_in_helper.xml`,
  enc1252(
    `<?xml version="1.0" encoding="iso-8859-1"?>\r\n<!DOCTYPE muclient>\r\n<muclient>\r\n` +
      `<plugin name="Stand-in helper" author="WebMUSH" id="0123456789abcdef01234567" ` +
      `language="Lua" purpose="Shows a plugin in the list" version="1.5" ` +
      `date_written="2026-12-09" requires="4.0" save_state="n">\r\n` +
      `<description><![CDATA[A plugin the stand-in installs, with one trigger.]]></description>\r\n` +
      `</plugin>\r\n<triggers>\r\n<trigger match="You are hungry." name="hungry" ` +
      `group="needs" sequence="50" />\r\n</triggers>\r\n</muclient>\r\n`,
  ),
);
st.files.set(
  `${INSTALL}worlds\\plugins\\not_a_plugin.xml`,
  enc1252(`<?xml version="1.0"?>\r\n<muclient>\r\n<world name="oops" />\r\n</muclient>\r\n`),
);

/**
 * The files that came with the client (the bundle layer) by full path, with
 * their bytes and when each last changed, kept apart from the store as the
 * engine keeps them: a default file written since is modified, one deleted
 * is remembered (listed when asked for) until it is restored. Also a log the
 * stand-in holds open, whose delete is refused as the engine refuses an open
 * file.
 */
const defaults = new Map<string, { readonly data: Bytes; readonly at: number }>();
const modifiedDefaults = new Set<string>();
const deletedDefaults = new Set<string>();
const changedAt = new Map<string, number>();
const OPEN_LOG = `${INSTALL}logs\\example.txt`;
const LOADED_AT = Date.now();
{
  const day = 24 * 60 * 60 * 1000;
  const own: [string, string, number][] = [
    ["lua\\example\\colours.lua", "-- colour names\r\nreturn {}\r\n", 40 * day],
    ["lua\\example\\tables.lua", "-- table helpers\r\nreturn {}\r\n", 40 * day],
    ["sounds\\example_bell.wav", "RIFF", 90 * day],
    ["sounds\\example_chime.wav", "RIFF", 90 * day],
    ["worlds\\plugins\\example_helper.lua", "-- helper\r\n", 40 * day],
  ];
  for (const [path, text, ago] of own) {
    const data = enc1252(text);
    st.files.set(`${INSTALL}${path}`, data.slice());
    defaults.set(`${INSTALL}${path}`, { data, at: LOADED_AT - ago });
    changedAt.set(`${INSTALL}${path}`, LOADED_AT - ago);
  }
  // One of each: a default file the player changed, and one the player deleted.
  const tables = `${INSTALL}lua\\example\\tables.lua`;
  st.files.set(tables, enc1252("-- table helpers, changed by the player\r\nreturn { n = 1 }\r\n"));
  modifiedDefaults.add(tables);
  changedAt.set(tables, LOADED_AT - 2 * day);
  st.files.delete(`${INSTALL}sounds\\example_chime.wav`);
  deletedDefaults.add(`${INSTALL}sounds\\example_chime.wav`);
  st.files.set(OPEN_LOG, enc1252("A log the stand-in keeps open.\r\n"));
  changedAt.set(OPEN_LOG, LOADED_AT - 60 * 60 * 1000);
  st.files.set(`${INSTALL}worlds\\plugins\\state\\example_helper_state.xml`, enc1252("<x />"));
  changedAt.set(`${INSTALL}worlds\\plugins\\state\\example_helper_state.xml`, LOADED_AT - 3 * day);
}

/** A file written by the player or a script: a default file there becomes modified. */
function written(path: string, data: Bytes): void {
  st.files.set(path, data);
  changedAt.set(path, Date.now());
  if (defaults.has(path)) {
    modifiedDefaults.add(path);
    deletedDefaults.delete(path);
  }
}

/** A file deleted: a default file is remembered as deleted. False when there was none. */
function removed(path: string): boolean {
  if (!st.files.delete(path)) return false;
  modifiedDefaults.delete(path);
  if (defaults.has(path)) deletedDefaults.add(path);
  return true;
}

const same = (a: string, z: string): boolean => a.toLowerCase() === z.toLowerCase();

/**
 * Why a file cannot be deleted, or its default restored, now, in the
 * engine's words for `path` as the page names it: the open world's file is
 * neither deleted nor restored, and a loaded plugin's file is not deleted.
 */
function locks(file: string, path: string): { noDelete?: string; noRestore?: string } {
  if (st.world.state === "open" && same(file, full(st.world.file))) {
    return {
      noDelete: `${path} is the open world's file: close the world to delete it.`,
      noRestore: `${path} is the open world's file: close the world to restore its default.`,
    };
  }
  const plugin = items.loadedPlugins().find((x) => same(x.file, file));
  if (plugin !== undefined) {
    return {
      noDelete:
        `${path} is the file of a loaded plugin (${plugin.name}): remove the plugin ` +
        "before deleting its file. A replaced file is used once the plugin is reinstalled.",
    };
  }
  return {};
}

/** A file as `listFiles` lists it: one in the store, or a deleted default file. */
function listed([p, d]: [string, Uint8Array], gone = false): StoredFileShape {
  const own = defaults.get(p);
  const path = p.slice(INSTALL.length);
  const state =
    own === undefined ? "own" : gone ? "deleted" : modifiedDefaults.has(p) ? "modified" : "default";
  return {
    path: enc1252(path),
    size: gone && own !== undefined ? own.data.length : d.length,
    modifiedMs: gone && own !== undefined ? own.at : (changedAt.get(p) ?? LOADED_AT),
    layer: state === "default" || state === "deleted" ? "bundle" : "player",
    state,
    ...locks(p, path),
  };
}

type StoredFileShape = {
  path: Bytes;
  size: number;
  modifiedMs: number;
  layer: "bundle" | "player";
  state: "default" | "modified" | "deleted" | "own";
  noDelete?: string;
  noRestore?: string;
};

const items = new StandInItems((path) => st.files.get(path));
items.seed(null, "trigger", {
  name: "prompt",
  match: "^<(\\d+)hp>",
  regexp: true,
  send: "",
  group: "status",
  sequence: 90,
});
items.seed(null, "trigger", {
  name: "hp_low",
  match: "You are bleeding*",
  send: "quaff heal",
  group: "status",
});
items.seed(null, "alias", { name: "wait", match: "w", send: "wait" });
items.seed(null, "alias", { name: "ask", match: "ask *", send: "say %1?", enabled: false });
items.seed(null, "timer", { name: "tick", every_minute: 1, send: "save", group: "upkeep" });
items.seed(null, "variable", { name: "target", contents: "rat" });
items.seedPlugin(`${INSTALL}worlds\\plugins\\stand_in_helper.xml`);

/** An attribute of a world file's `<world>` element. */
function attribute(data: Bytes, name: string): string | null {
  const m = new RegExp(`<world\\b[^>]*\\s${name}="([^"]*)"`).exec(dec1252(data));
  return m === null
    ? null
    : (m[1] ?? "")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, "<")
        .replace(/&amp;/g, "&");
}

function worldList(): WorldEntry[] {
  return [...st.files]
    .filter(([p]) => /^C:\\MUSHclient\\worlds\\[^\\]+\.mcl$/i.test(p))
    .sort(([a], [z]) => (a.toLowerCase() < z.toLowerCase() ? -1 : 1))
    .map(([p, data]) => {
      const file = p.slice(INSTALL.length);
      const site = attribute(data, "site") ?? "";
      const chosen = chosenTargets.get(p);
      return {
        file: enc1252(file),
        name: enc1252(attribute(data, "name") ?? file.slice(7, -4)),
        target: enc1252(chosen ?? site),
        ...(chosen === undefined ? {} : { site: enc1252(site), port: 4000 }),
      };
    });
}

const full = (path: Bytes): string => {
  const p = dec1252(path);
  return /^[A-Za-z]:\\/.test(p) ? p : INSTALL + p;
};

type Picked = { name: Bytes; data: Bytes; folder?: Bytes };

/**
 * The plan for picked files. A file from a folder goes to the chosen folder
 * in its folders (without the top one with `dropTop`); the stand-in offers
 * no top folder and checks no names.
 */
function plan(files: readonly Picked[], folder?: Bytes, dropTop = false): PlannedImport[] {
  return files.map((f) => {
    const inside = f.folder === undefined ? [] : dec1252(f.folder).split(/[\\/]/);
    const kept = dropTop ? inside.slice(1) : inside;
    const name = [...kept, dec1252(f.name)].join("\\");
    const source =
      f.folder === undefined ? f.name : enc1252([...inside, dec1252(f.name)].join("\\"));
    let target = "";
    let reason: string | null = null;
    if (inside.length > 0 && folder === undefined) reason = "choose a folder";
    else if (inside.length === 0 && /\.zip$/i.test(name)) reason = "the stand-in cannot read zips";
    else if (folder !== undefined) target = `${full(folder).replace(/\\?$/, "\\")}${name}`;
    else if (/\.mcl$/i.test(name)) target = `${INSTALL}worlds\\${name}`;
    else if (/\.(xml|lua)$/i.test(name)) target = `${INSTALL}worlds\\plugins\\${name}`;
    else reason = "only world files and plugins go in without a folder named";
    const status = reason !== null ? "refused" : st.files.has(target) ? "replaces" : "new";
    return { source, target: enc1252(target), status, reason, size: f.data.length };
  });
}

function importPicked(
  files: readonly Picked[],
  replace: "all" | readonly Bytes[],
  folder?: Bytes,
  dropTop = false,
): { written: Bytes[]; kept: Bytes[]; failed: { source: Bytes; reason: string }[] } {
  const chosen = replace === "all" ? null : new Set(replace.map(dec1252));
  const out = {
    written: [] as Bytes[],
    kept: [] as Bytes[],
    failed: [] as { source: Bytes; reason: string }[],
  };
  plan(files, folder, dropTop).forEach((p, i) => {
    const t = dec1252(p.target);
    if (p.status === "refused") out.failed.push({ source: p.source, reason: p.reason ?? "" });
    else if (p.status === "replaces" && chosen !== null && !chosen.has(t)) out.kept.push(p.target);
    else {
      written(t, files[i]?.data ?? new Uint8Array(0));
      if (/\.mcl$/i.test(t) && !st.options.has(t)) {
        st.options.set(t, defaultOptions(t.replace(/^.*\\/, "").replace(/\.mcl$/i, "")));
      }
      out.written.push(p.target);
    }
  });
  return out;
}

/** A zip of the files, stored without compression. */
function zip(entries: readonly [string, Bytes][]): Bytes {
  const table = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (d: Bytes) => {
    let c = 0xffffffff;
    for (const x of d) c = (table[(c ^ x) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const parts: Bytes[] = [];
  const central: Bytes[] = [];
  let offset = 0;
  for (const [path, data] of entries) {
    const name = enc1252(path.replace(/\\/g, "/"));
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint32(14, crc(data), true);
    head.setUint32(18, data.length, true);
    head.setUint32(22, data.length, true);
    head.setUint16(26, name.length, true);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint32(16, crc(data), true);
    dir.setUint32(20, data.length, true);
    dir.setUint32(24, data.length, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, offset, true);
    parts.push(new Uint8Array(head.buffer), name, data);
    central.push(new Uint8Array(dir.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of all) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function space(level: StorageLevel): void {
  const quota = 60 * 1024 * 1024;
  const used = { ok: 10, low: 50, full: 60 }[level] * 1024 * 1024;
  post({ version: V, kind: "storageSpace", used, quota, level });
}

/** Opens a world file in the stand-in's store. */
function onOpen(file: Bytes): void {
  st.mudAddress = null;
  st.world = { state: "opening", file, progress: "loading the stand-in" };
  status();
  const data = st.files.get(full(file));
  if (data === undefined) {
    st.world = { state: "failed", file, reason: "there is no such world file" };
    status();
    return;
  }
  const name = attribute(data, "name") ?? dec1252(file);
  st.world = { state: "open", file, name: enc1252(name), encoding: "utf-8" };
  status();
}

/** The surface: a 120 by 80 picture, a transparent band, and one hotspot. */
function surface(): void {
  const w = 120;
  const h = 80;
  const left = Math.max(0, st.width - w - 16);
  const top = 16;
  post({
    version: V,
    kind: "surface",
    change: {
      op: "create",
      surface: 1,
      name: b("stand_in_map"),
      width: w,
      height: h,
      placement: { left, top, width: w, height: h, fit: "none" },
      layer: { underneath: false, order: 1 },
    },
  });
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = Math.round((x / w) * 255);
      rgba[i + 1] = 64;
      rgba[i + 2] = Math.round((y / h) * 255);
      // Rows 50 to 59 are fully transparent: the text shows through.
      rgba[i + 3] = y >= 50 && y < 60 ? 0 : 255;
    }
  }
  post({
    version: V,
    kind: "surface",
    change: {
      op: "pixels",
      surface: 1,
      width: w,
      height: h,
      rgba,
      // Two hotspots that overlap at x 40 to 59, y 20 to 39, in id order as the engine sends
      // them: over the overlap the first (hand, "first hotspot") must show.
      hotspots: [
        {
          id: b("hs1"),
          left: 10,
          top: 10,
          right: 60,
          bottom: 40,
          cursor: 1,
          tooltip: b("First hotspot (hs1)"),
        },
        {
          id: b("hs2"),
          left: 40,
          top: 20,
          right: 100,
          bottom: 60,
          cursor: 11,
          tooltip: b("Second hotspot (hs2)"),
        },
      ],
    },
  });
  post({ version: V, kind: "surface", change: { op: "show", surface: 1 } });
  note(`Surface 1 placed at left ${left}, top ${top}, 120 by 80.`, SILVER);
}

function onConnect(): void {
  st.connection = { state: "connecting" };
  status();
  st.connection = { state: "connected", since: Date.now() };
  // An address reserved for documentation, as a proxy would tell it.
  st.mudAddress = "192.0.2.1";
  status();
  const look: Link = { action: b("look"), hint: b("Look around"), type: "send" };
  lines([
    {
      op: "finish",
      line: makeLine(
        "mud",
        [
          ["Welcome to the ", SILVER],
          ["stand-in", GREEN, STYLE.HILITE],
          [" MUD.", SILVER],
        ],
        true,
      ),
    },
    {
      op: "finish",
      line: makeLine(
        "mud",
        [
          ["Red ", RED],
          ["Blue ", BLUE],
          // Silver on black, inverted: sent as black on silver.
          ["Inverse", 0x000000, STYLE.INVERSE, null, SILVER],
          [" ", SILVER],
          ["underlined", SILVER, STYLE.UNDERLINE],
          [" ", SILVER],
          ["[look]", CYAN, 0, look],
        ],
        true,
      ),
    },
    { op: "finish", line: makeLine("mud", [["Café, naïve, ✓ — UTF-8 text.", SILVER]], true) },
  ]);
  post({ version: V, kind: "effect", effect: { effect: "statusText", text: b("stand-in ready") } });
  surface();
  prompt();
}

function onDisconnect(): void {
  const reason: CloseReason = { kind: "client-closed", code: 1000 };
  st.connection = { state: "closed", reason, at: Date.now() };
  status();
}

// --- Asks -------------------------------------------------------------------------

/** Sleeps on the answer window until the page has written the whole answer. */
function waitAnswer(ask: number): {
  status: string;
  value: AnswerValue | undefined;
  pieces: number;
} {
  const window = st.window;
  if (window === null) return { status: "no window", value: undefined, pieces: 0 };
  const signal = new Int32Array(window, 0, 16);
  let bytes = new Uint8Array(0);
  let pieces = 0;
  for (;;) {
    Atomics.wait(signal, 0, 0);
    const piece = takePiece(window);
    if (piece === null || piece.ask !== ask) continue;
    pieces++;
    if (piece.status !== "answered") {
      post({ version: V, kind: "resumed", ask, status: piece.status });
      return { status: piece.status, value: undefined, pieces };
    }
    if (bytes.length !== piece.total) bytes = new Uint8Array(piece.total);
    bytes.set(piece.bytes, piece.offset);
    const received = piece.offset + piece.bytes.length;
    if (received < piece.total) {
      post({ version: V, kind: "askAck", ask, received });
      continue;
    }
    post({ version: V, kind: "resumed", ask, status: "answered" });
    return { status: "answered", value: decodeAnswer(bytes), pieces };
  }
}

function show(value: AnswerValue | undefined): string {
  if (value === undefined) return "nothing";
  if (value === null) return "nil";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (value instanceof Uint8Array) {
    const t = dec.decode(value);
    return t.length > 60 ? `"${t.slice(0, 60)}…" (${value.length} bytes)` : `"${t}"`;
  }
  const keyed = value.keyed.map(([k, v]) => `${show(k)}=${show(v)}`);
  return `{ ${[...value.array.map(show), ...keyed].join(", ")} }`;
}

const PLUGIN = { plugin: { id: "0123456789abcdef01234567", name: b("Stand-in plugin") } };
const EXTRA = {
  boxWidth: 0,
  boxHeight: 0,
  promptWidth: 0,
  promptHeight: 0,
  replyWidth: 0,
  replyHeight: 0,
  maxLength: 0,
  readOnly: false,
  okLabel: b(""),
  cancelLabel: b(""),
  okWidth: 0,
  cancelWidth: 0,
  noDefault: false,
};
const CHOICES = [
  { key: b("r"), value: b("red") },
  { key: 2, value: b("green") },
  { key: b("b"), value: b("blue") },
];

function sample(kind: string, bigText = ""): AskRequest | null {
  const title = b("Stand-in plugin");
  switch (kind) {
    case "msgbox":
      return {
        type: "msgbox",
        message: b("Really?"),
        title,
        buttons: "yesnocancel",
        icon: "question",
        defaultButton: 1,
        utf8: false,
      };
    case "inputbox":
      return {
        type: "inputbox",
        message: b("Your character's name?"),
        title,
        default: b(""),
        font: b(""),
        fontSize: 9,
        extra: EXTRA,
        validate: false,
      };
    case "editbox":
      return {
        type: "editbox",
        message: b("Edit the text"),
        title,
        default: b(bigText),
        font: b(""),
        fontSize: 9,
        extra: EXTRA,
        validate: false,
      };
    case "listbox":
    case "choose":
      return { type: kind, message: b("Pick a colour"), title, choices: CHOICES, default: 1 };
    case "multilistbox":
      return {
        type: "multilistbox",
        message: b("Pick colours"),
        title,
        choices: CHOICES,
        defaults: [0],
      };
    case "colour":
      return { type: "colour", suggested: RED };
    case "font":
      return { type: "font", name: b("Courier New"), size: 10, colour: SILVER };
    case "file":
      return {
        type: "file",
        title,
        defaultName: b("notes"),
        defaultExtension: b("txt"),
        filters: [{ suffix: b("txt"), description: b("Text files") }],
        save: true,
      };
    case "folder":
      return { type: "folder", title, defaultName: b("worlds") };
    case "menu":
      return {
        type: "menu",
        surface: 1,
        x: 40,
        y: 40,
        align: { horizontal: "left", vertical: "top" },
        entries: [
          { type: "item", label: b("First"), checked: true, disabled: false },
          { type: "item", label: b("Greyed"), checked: false, disabled: true },
          { type: "separator" },
          { type: "submenu", label: b("More") },
          { type: "item", label: b("Second"), checked: false, disabled: false },
          { type: "end" },
        ],
      };
    case "clipboard":
      return { type: "clipboard" };
    case "localFile":
      return { type: "localFile", title, filters: [] };
    default:
      return null;
  }
}

function ask(request: AskRequest, running = 0): void {
  if (st.window === null) {
    note("A script asked a question, but there are no dialogs in this session.", RED);
    return;
  }
  const id = st.nextAsk++;
  // Anything written before the ask is shown first; the open prompt is finished.
  const pending = closePrompt();
  if (pending.length > 0) lines(pending);
  if (running !== 0 && st.stop !== null) Atomics.store(st.stop, STOP_SIGNAL.RUNNING, running);
  post({ version: V, kind: "ask", id, from: PLUGIN, request });
  post({ version: V, kind: "paused", ask: id });
  const result = waitAnswer(id);
  if (running !== 0 && st.stop !== null) {
    const requested = Atomics.load(st.stop, STOP_SIGNAL.REQUEST);
    const disable = Atomics.load(st.stop, STOP_SIGNAL.DETAIL) === STOP_DETAIL.AND_DISABLE;
    Atomics.store(st.stop, STOP_SIGNAL.RUNNING, 0);
    note(
      `Woken: ${result.status}; the stop signal asks to stop run ${requested} (running ` +
        `${running})${requested === running && disable ? ", and to disable it" : ""}.`,
      result.status === "stopped" ? RED : CYAN,
    );
    if (result.status === "stopped") {
      post({
        version: V,
        kind: "notify",
        notice: {
          notice: "stopped",
          source: { plugin: PLUGIN.plugin, item: { type: "alias", name: b("wait") } },
        },
      });
    }
    return;
  }
  note(
    `Answer to ${request.type}: ${result.status}, ${show(result.value)}, in ${result.pieces} ` +
      `piece${result.pieces === 1 ? "" : "s"}.`,
  );
}

// --- Commands ----------------------------------------------------------------------

function onCommand(text: string, origin: string): void {
  lines([...closePrompt(), { op: "finish", line: makeLine("input", [[text, YELLOW]], true) }]);
  // A paused view runs on to the end after a send (the world's unpause_on_send).
  post({
    version: V,
    kind: "effect",
    effect: { effect: "outputView", action: { op: "pause", paused: false } },
  });
  const [word = "", arg = ""] = text.trim().split(/\s+/, 2);
  switch (word) {
    case "ask": {
      const request = sample(arg === "" ? "inputbox" : arg);
      if (request === null) note(`No such ask kind: ${arg}`, RED);
      else ask(request);
      break;
    }
    case "wait":
      ask(sample("msgbox") as AskRequest, 7);
      break;
    case "big": {
      const kb = Math.max(1, Number(arg) || 200);
      ask(sample("editbox", "x".repeat(kb * 1024)) as AskRequest);
      break;
    }
    case "spam": {
      const n = Math.max(1, Number(arg) || 5000);
      const changes: LineChange[] = [];
      for (let i = 0; i < n; i++) {
        changes.push({
          op: "finish",
          line: makeLine(
            "mud",
            [[`Flood line ${i + 1} of ${n}`, i % 2 === 0 ? SILVER : GREEN]],
            true,
          ),
        });
      }
      lines(changes);
      break;
    }
    case "flood": {
      const [, total = "100000", per = "100", every = "25"] = text.trim().split(/\s+/);
      flood(Number(total) || 100000, Number(per) || 100, Number(every) || 25);
      break;
    }
    case "restart":
      restart();
      return;
    case "drop":
      st.connection = {
        state: "closed",
        reason: { kind: "connection-lost", code: 1006 },
        at: Date.now(),
      };
      status();
      return;
    case "notify":
      notices();
      break;
    case "keys":
      boundKeys = [
        { key: "F5", send: b("look"), sendTo: 10, plugin: null },
        { key: "Ctrl+F5", send: b("Note 'hi'"), sendTo: 12, plugin: "0123456789abcdef01234567" },
        { key: "Ctrl+W", send: b("who"), sendTo: 10, plugin: null },
        { key: "LButton", send: b("x"), sendTo: 10, plugin: null },
      ];
      post({
        version: V,
        kind: "effect",
        effect: { effect: "accelerators", accelerators: boundKeys },
      });
      note("Bound F5, Ctrl+F5, Ctrl+W and LButton.");
      break;
    case "clip":
      post({
        version: V,
        kind: "effect",
        effect: { effect: "clipboard", text: b(arg || "copied") },
      });
      note("Asked the page to put text on the clipboard.");
      break;
    case "badplugin":
      post({
        version: V,
        kind: "notify",
        notice: {
          notice: "pluginNotLoaded",
          report: {
            file: b("C:\\MUSHclient\\worlds\\plugins\\broken.xml"),
            failure: {
              file: b("C:\\MUSHclient\\worlds\\plugins\\broken.xml"),
              line: 12,
              type: b("Cannot load"),
              message: b("Error parsing script"),
            },
            warnings: [],
          },
        },
      });
      break;
    case "persist":
      post({ version: V, kind: "requestPersistence" });
      break;
    case "space":
      if (arg === "ok" || arg === "low" || arg === "full") space(arg);
      else note("space ok, space low or space full", RED);
      break;
    case "limit":
      st.limited = !st.limited;
      note(
        st.limited
          ? "The store reports a limit of 253 files open and a budget of 221."
          : "The store reports no limit on open files.",
      );
      break;
    case "savefail":
      st.saveFails = !st.saveFails;
      note(st.saveFails ? "Saving the world fails from now on." : "Saving works again.");
      break;
    default:
      note(`The stand-in heard (${origin}): ${text}`);
  }
  prompt();
}

// --- A flood of mixed lines, for measuring the output view -------------------------

/** The sixteen ANSI colours as 0x00BBGGRR. */
const ANSI = [
  0x000000, 0x000080, 0x008000, 0x008080, 0x800000, 0x800080, 0x808000, 0xc0c0c0, 0x808080,
  0x0000ff, 0x00ff00, 0x00ffff, 0xff0000, 0xff00ff, 0xffff00, 0xffffff,
];
const WORDS = (
  "the a goblin hits you misses dodge parry north south east west you are standing " +
  "in a dark forest gold coins sword shield potion of healing mana fireball your " +
  "[ 1234/1234hp 567/890mn 4321mv ] tells you says exits room Aylor market square " +
  "café naïve über — ✓"
).split(" ");

/** A small deterministic generator, so every run floods the same lines. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One line of 1 to 6 runs in mixed colours and styles; one in 20 is long enough to wrap. */
function floodLine(random: () => number, n: number): Line {
  const parts: Part[] = [];
  const runs = 1 + Math.floor(random() * 6);
  const long = random() < 0.05;
  for (let r = 0; r < runs; r++) {
    const words = (long ? 8 : 1) + Math.floor(random() * 6);
    let text = "";
    for (let w = 0; w < words; w++) text += `${WORDS[Math.floor(random() * WORDS.length)]} `;
    const fore = ANSI[8 + Math.floor(random() * 8)] ?? SILVER;
    const roll = random();
    const flags = roll < 0.15 ? STYLE.HILITE : roll < 0.2 ? STYLE.UNDERLINE : 0;
    const back = random() < 0.05 ? (ANSI[1 + Math.floor(random() * 6)] ?? 0) : 0;
    const link =
      random() < 0.01 ? { action: b(`look ${n}`), hint: b("Look"), type: "send" as const } : null;
    parts.push([r === 0 ? `${n}: ${text}` : text, fore, flags, link, back]);
  }
  return makeLine("mud", parts, true);
}

/** `total` lines, `per` to a batch, a batch every `every` milliseconds. */
function flood(total: number, per: number, every: number): void {
  const random = prng(1);
  let sent = 0;
  const started = Date.now();
  const tick = (): void => {
    const changes: LineChange[] = [];
    for (let i = 0; i < per && sent < total; i++) {
      changes.push({ op: "finish", line: floodLine(random, ++sent) });
    }
    lines(changes);
    if (sent < total) setTimeout(tick, every);
    else note(`Flood done: ${total} lines in ${Date.now() - started} ms.`);
  };
  tick();
}

function restart(): void {
  st.restarting = true;
  post({
    version: V,
    kind: "engineRestarting",
    running: { plugin: null, item: { type: "trigger", name: b("deep_recursion") } },
    description: "stand-in: a pretend module failure",
  });
  for (const r of st.pendingRequests) {
    post({ version: V, kind: "reply", id: r.id, op: r.request.op, outcome: "restarted" });
  }
  st.pendingRequests = [];
  setTimeout(() => {
    st.restarting = false;
    post({
      version: V,
      kind: "engineRestarted",
      disabled: { plugin: null, item: { type: "trigger", name: b("deep_recursion") } },
      lastSaved: Date.now() - 60_000,
    });
    prompt();
  }, 1500);
}

function notices(): void {
  const source = { plugin: PLUGIN.plugin, item: { type: "trigger" as const, name: b("hp_low") } };
  const all = [
    {
      notice: "scriptError",
      source,
      message: b("attempt to index a nil value"),
      traceback: b("[string]:1: in main chunk"),
    },
    { notice: "regexLimit", source },
    { notice: "storageNearlyFull", used: 950 * 1024 * 1024, quota: 1024 * 1024 * 1024 },
    { notice: "passwordDropped", file: b("worlds/Stand-in.mcl") },
  ] as const;
  for (const notice of all) post({ version: V, kind: "notify", notice });
}

function onRequest(m: RequestMessage): void {
  if (st.restarting) {
    st.pendingRequests.push(m);
    return;
  }
  const r = m.request;
  if (st.exportOnly !== null) {
    const answer = exportOnlyRequest(r, st.exportOnly);
    if ("ok" in answer) {
      post({
        version: V,
        kind: "reply",
        id: m.id,
        op: r.op,
        outcome: "ok",
        result: answer.ok,
      } as EngineToPage);
    } else {
      post({
        version: V,
        kind: "reply",
        id: m.id,
        op: r.op,
        outcome: "error",
        error: answer.error,
      });
    }
    return;
  }
  switch (r.op) {
    case "storageUsage":
      post({
        version: V,
        kind: "reply",
        id: m.id,
        op: "storageUsage",
        outcome: "ok",
        result: {
          used: [...st.files.values()].reduce((n, d) => n + d.length, 0),
          quota: 1024 * 1024 * 1024,
          persistent: true,
          evictionProtected: st.evictionProtected,
          ownFiles: st.files.size,
          fileBudget: st.limited ? 221 : null,
          handleLimit: st.limited ? 253 : null,
        },
      });
      return;
    default: {
      const answer = storeRequest(r);
      if (answer === null) {
        post({
          version: V,
          kind: "reply",
          id: m.id,
          op: r.op,
          outcome: "error",
          error: { code: "not-found", message: `the stand-in does not do ${r.op}` },
        } as EngineToPage);
      } else if ("error" in answer) {
        post({
          version: V,
          kind: "reply",
          id: m.id,
          op: r.op,
          outcome: "error",
          error: answer.error,
        } as EngineToPage);
      } else {
        post({
          version: V,
          kind: "reply",
          id: m.id,
          op: r.op,
          outcome: "ok",
          result: answer.ok,
        } as EngineToPage);
      }
    }
  }
}

type Answer = { readonly ok: unknown } | { readonly error: RequestError };
const rejected = (message: string): Answer => ({ error: { code: "rejected", message } });

/** The requests the stand-in answers from its store. */
/** A request while the files are open only to be copied out. */
function exportOnlyRequest(r: RequestOf<RequestOp>, eo: NonNullable<typeof st.exportOnly>): Answer {
  const all = [...st.files].sort(([a], [z]) => (a.toLowerCase() < z.toLowerCase() ? -1 : 1));
  switch (r.op) {
    case "listFiles":
      // nothing is known there of the client's files: each is the player's own
      return {
        ok: {
          files: all.map(([p, d]) => ({
            path: enc1252(p.slice(INSTALL.length)),
            size: d.length,
            modifiedMs: changedAt.get(p) ?? LOADED_AT,
            layer: "player",
            state: "own",
          })),
        },
      };
    case "exportEverything": {
      const left = all.slice(0, eo.leaveOut);
      const kept = all.slice(eo.leaveOut);
      const unsure = kept.slice(0, eo.leaveOut);
      eo.leaveOut = 0;
      const made = zip(kept.map(([p, d]) => [p.slice(3), d]));
      return {
        ok: {
          zip: made,
          files: kept.length,
          notExported: left.map(([p]) => ({
            path: enc1252(p.slice(INSTALL.length)),
            reason: "the browser could not read it",
          })),
          notLatest: unsure.map(([p]) => ({
            path: enc1252(p.slice(INSTALL.length)),
            reason: "read without a handle: it may not hold the latest changes",
          })),
          notCarried: [],
          marks: 0,
        },
      };
    }
    default:
      return {
        error: {
          code: "failed",
          message: "WebMUSH has opened your files only to copy them out in this session.",
        },
      };
  }
}

function storeRequest(r: RequestOf<RequestOp>): Answer | null {
  const open = st.world.state === "open" ? full(st.world.file) : null;
  const itemAnswer = items.answer(r);
  if (itemAnswer !== null) {
    return open === null && r.op !== "apiCoverage"
      ? { error: { code: "failed", message: "no world is open" } }
      : itemAnswer;
  }
  switch (r.op) {
    case "listWorlds":
      return { ok: { worlds: worldList() } };
    case "fontFamilies":
      // A few families as if the store's font folder held them, one proportional.
      return {
        ok: {
          families: [
            { name: "Dina", fixedPitch: true },
            { name: "Stand-in Sans", fixedPitch: false },
            { name: "Stand-in Mono", fixedPitch: true },
          ],
        },
      };
    case "clientWorld":
    case "useWorld": {
      if (single === null) return rejected("This client is not set up for one MUD.");
      if (r.op === "clientWorld") return { ok: clientWorld(single) };
      const file = dec1252(r.file);
      if (!/^worlds\\[^\\]+\.mcl$/i.test(file)) {
        return rejected(`${file} is not a world in the worlds folder.`);
      }
      const path = full(r.file);
      if (![...st.files.keys()].some((p) => p.toLowerCase() === path.toLowerCase())) {
        return { error: { code: "not-found", message: `There is no world file ${file}.` } };
      }
      chosenWorld = file.toLowerCase() === single.world.toLowerCase() ? null : file;
      return { ok: clientWorld(single) };
    }
    case "createWorld": {
      if (single !== null) return rejected("This client plays one MUD: it does not make worlds.");
      const name = dec1252(r.name).trim();
      const target = dec1252(r.target);
      if (name === "" || /[\\/:*?"<>|]/.test(name)) {
        return rejected("that name cannot be a file name");
      }
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(target)) return rejected("that is not a target name");
      const path = `${INSTALL}worlds\\${name}.mcl`;
      if ([...st.files.keys()].some((p) => p.toLowerCase() === path.toLowerCase())) {
        return rejected("a world of that name exists");
      }
      addWorld(name, target, {});
      return {
        ok: {
          world: {
            file: enc1252(path.slice(INSTALL.length)),
            name: enc1252(name),
            target: r.target,
          },
        },
      };
    }
    case "chooseTarget": {
      if (single !== null) return rejected("This client connects to its one MUD.");
      const target = dec1252(r.target);
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(target)) return rejected("that is not a target name");
      const path = full(r.file);
      if (!st.files.has(path)) {
        return {
          error: { code: "not-found", message: `there is no world file ${dec1252(r.file)}` },
        };
      }
      chosenTargets.set(path, target);
      const world = worldList().find((w) => full(w.file) === path);
      return { ok: { world } };
    }
    case "tabComplete":
      // The stand-in keeps no output buffer to search: nothing is completed.
      return { ok: { completion: null } };
    case "functionMenu":
      // A few names, enough to show the menu.
      return {
        ok: {
          functions: [
            { name: "Note", args: "( Message )" },
            { name: "Send", args: "( Message )" },
            { name: "SetStatus", args: "( Message )" },
          ],
          lua: { functions: ["print", "string.format"], tables: ["sendto.world"] },
          extra: [],
        },
      };
    case "testPattern": {
      // The stand-in tries JavaScript's own regular expressions: enough to show the box.
      const m = r.fields["match"];
      const text = m instanceof Uint8Array ? dec1252(m) : "";
      const source =
        r.fields["regexp"] === true
          ? text
          : `^${text.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "(.*?)")}$`;
      let re: RegExp;
      try {
        re = new RegExp(source, r.fields["ignore_case"] === true ? "i" : "");
      } catch (e) {
        return {
          error: {
            code: "rejected",
            message: `The regular expression does not compile: ${String(e)}`,
            pattern: { message: String(e), offset: 0 },
          },
        };
      }
      const found = re.exec(dec1252(r.line));
      return {
        ok: {
          matched: found !== null,
          wildcards: found === null ? [] : [...found].map((x) => enc1252(x ?? "")),
          named: [],
          problem: null,
        },
      };
    }
    case "deleteWorld": {
      if (single !== null) return rejected("This client plays one MUD: it does not delete worlds.");
      const path = full(r.file);
      if (path === open) return rejected("close the world before deleting it");
      if (!removed(path)) {
        return {
          error: { code: "not-found", message: `there is no world file ${dec1252(r.file)}` },
        };
      }
      st.options.delete(path);
      st.colours.delete(path);
      return { ok: {} };
    }
    case "getOptions":
    case "setOptions": {
      if (open === null) return { error: { code: "failed", message: "no world is open" } };
      if (r.owner !== null) return rejected("a plugin has no options");
      const options = st.options.get(open) ?? defaultOptions();
      if (r.op === "setOptions") {
        const checked = checkedOptions(r.options);
        if ("problem" in checked) return rejected(checked.problem);
        Object.assign(options, checked.ok);
        st.options.set(open, options);
      }
      return { ok: { options: { ...options } as ItemFields } };
    }
    case "adjustColours":
      return { ok: { colours: r.colours.map((c) => standInAdjust(c, r.method)) } };
    case "worldColours":
    case "setColours": {
      if (open === null) return { error: { code: "failed", message: "no world is open" } };
      const now = st.colours.get(open) ?? defaultColours();
      if (r.op === "worldColours") return { ok: { colours: now } };
      const set = changedColours(now, r.colours, r.names);
      if ("problem" in set) return rejected(set.problem);
      st.colours.set(open, set.ok);
      return { ok: { colours: set.ok } };
    }
    case "worldInfo": {
      // Plausible figures: the stand-in keeps no item counts or byte counts of its own.
      if (open === null) return { error: { code: "failed", message: "no world is open" } };
      const lines = st.nextLine - 1;
      const c = st.connection;
      const connected = c.state === "connected";
      return {
        ok: {
          // The address told, else the world's site, as the engine gives it.
          address: st.mudAddress ?? siteOf(st.options.get(open)),
          lines,
          maxLines: 5000,
          bufferBytes: lines * 48,
          styles: lines * 2,
          connected,
          connectTime: connected ? c.since : 0,
          connectedSeconds: connected ? Math.floor((Date.now() - c.since) / 1000) : 0,
          triggers: 3,
          triggersMatched: 12,
          triggerSeconds: 0.004213,
          aliases: 2,
          aliasesMatched: 5,
          timers: 1,
          timersFired: 7,
          bytesReceived: lines * 50,
          bytesSent: 300,
          compressing: connected,
          mccpVersion: connected ? 2 : 0,
          compressedBytes: connected ? lines * 12 : 0,
          uncompressedBytes: connected ? lines * 50 : 0,
          compressionSeconds: connected ? 0.0012 : 0,
        },
      };
    }
    case "saveWorld":
      if (open === null) return { error: { code: "failed", message: "no world is open" } };
      if (st.saveFails) {
        return { error: { code: "failed", message: "the stand-in was told to fail" } };
      }
      return { ok: { savedAt: Date.now() } };
    case "planImport":
      return {
        ok: { files: plan(r.files, r.folder, r.dropTopFolder), folders: [], topFolders: [] },
      };
    case "importFiles":
      return { ok: importPicked(r.files, r.replace, r.folder, r.dropTopFolder) };
    case "importZip":
      return { ok: importPicked([{ name: b("import.zip"), data: r.zip }], r.replace, r.folder) };
    case "exportFile": {
      const data = st.files.get(full(r.path));
      if (data === undefined) return { error: { code: "not-found", message: "no such file" } };
      return { ok: { name: enc1252(full(r.path).replace(/^.*\\/, "")), data: data.slice() } };
    }
    case "exportZip": {
      // The folder's own name is the zip's top folder, as the engine makes it.
      const folder = full(r.folder).replace(/\\?$/, "\\");
      const top = folder === INSTALL ? "MUSHclient" : folder.slice(0, -1).replace(/^.*\\/, "");
      return {
        ok: {
          zip: zip(
            [...st.files]
              .filter(([p]) => p.toLowerCase().startsWith(folder.toLowerCase()))
              .map(([p, d]) => [`${top}\\${p.slice(folder.length)}`, d]),
          ),
        },
      };
    }
    case "listFiles": {
      const folder = r.folder === undefined ? INSTALL : full(r.folder).replace(/\\?$/, "\\");
      const under = ([p]: [string, unknown]) => p.toLowerCase().startsWith(folder.toLowerCase());
      const inside = [...st.files].filter(under).map((f) => listed(f));
      if (inside.length === 0 && folder !== INSTALL) {
        return { error: { code: "not-found", message: "There is no such folder." } };
      }
      const gone =
        r.deleted === true
          ? [...deletedDefaults]
              .map((p): [string, Bytes] => [p, defaults.get(p)?.data ?? b("")])
              .filter(under)
              .map((f) => listed(f, true))
          : [];
      const key = (f: StoredFileShape) => dec1252(f.path).toLowerCase();
      return {
        ok: { files: [...inside, ...gone].sort((a, z) => (key(a) < key(z) ? -1 : 1)) },
      };
    }
    case "deleteFile": {
      const path = full(r.path);
      const named = dec1252(r.path);
      const lock = locks(path, named).noDelete;
      if (lock !== undefined) return rejected(lock);
      if (same(path, OPEN_LOG)) {
        return rejected(
          `${named} is open (a log being written, or a database a script holds), so it cannot ` +
            "be deleted now.",
        );
      }
      return removed(path)
        ? { ok: {} }
        : { error: { code: "not-found", message: "There is no such file." } };
    }
    case "restoreDefault": {
      const path = full(r.path);
      const named = dec1252(r.path);
      const lock = locks(path, named).noRestore;
      if (lock !== undefined) return rejected(lock);
      const own = defaults.get(path);
      if (own === undefined) {
        return rejected(
          `${named} did not come with the client, so there is no default to restore.`,
        );
      }
      st.files.set(path, own.data.slice());
      changedAt.set(path, own.at);
      modifiedDefaults.delete(path);
      deletedDefaults.delete(path);
      return { ok: {} };
    }
    case "readFile": {
      const data = st.files.get(full(r.path));
      return data === undefined
        ? { error: { code: "not-found", message: "no such file" } }
        : { ok: { data: data.slice() } };
    }
    default:
      return null;
  }
}

const handlers = {
  start: (m) => void onStart(m),
  openWorld: (m) => onOpen(m.file),
  closeWorld: () => {
    st.world = { state: "none" };
    st.connection = { state: "disconnected" };
    st.mudAddress = null;
    status();
  },
  connect: () => onConnect(),
  disconnect: () => onDisconnect(),
  command: (m) => onCommand(dec.decode(m.text), m.origin),
  pageState: (m) => {
    st.width = m.page.output.width;
    st.height = m.page.output.height;
    post({
      version: V,
      kind: "log",
      level: "info",
      text:
        `page state: ${m.page.output.width} by ${m.page.output.height} pixels, ` +
        `${m.page.output.columns} by ${m.page.output.rows} characters, focused ${m.page.focused}`,
    });
  },
  pointer: (m) => {
    if (m.event === "move") {
      st.moves++;
      return;
    }
    note(
      `Pointer ${m.event}${m.button === null ? "" : ` ${m.button}`}` +
        `${m.event === "wheel" ? ` amount ${m.wheel}` : ""} at ${m.x}, ${m.y} on ` +
        `surface ${m.surface}${m.double ? " (double)" : ""}; ${st.moves} moves before it.`,
      SILVER,
    );
  },
  request: (m) => onRequest(m),
  accelerator: (m) => {
    const bound = boundKeys.find((k) => k.key === m.key);
    note(
      bound === undefined
        ? `The page sent ${m.key}, which is not bound.`
        : `Pressed ${m.key}: ${dec1252(bound.send)} (send to ${bound.sendTo}).`,
    );
  },
  persistenceResult: (m) => {
    st.evictionProtected = m.granted;
    note(`The page says the browser ${m.granted ? "agreed" : "did not agree"} to keep the data.`);
  },
  // The stand-in keeps no input line, selection or sounds of its own, and no font files.
  commandLine: () => {},
  selection: () => {},
  soundEnded: () => {},
  fontWanted: (m) =>
    post({
      version: V,
      kind: "fontFile",
      family: m.family,
      bold: m.bold,
      italic: m.italic,
      answer: { kind: "none" },
    }),
  // The stand-in makes no notepads.
  notepadAction: () => {},
  // The stand-in sends nothing line by line: it says so at once.
  sendToWorld: (m) => {
    if (m.action.op !== "start") return;
    post({
      version: V,
      kind: "effect",
      effect: {
        effect: "sendProgress",
        source: m.action.source,
        state: "stopped",
        sent: 0,
        total: 0,
        reason: "The stand-in engine does not send text to a world.",
      },
    });
  },
  // The stand-in has no packets to dump.
  debugPackets: () => {},
  pageCommand: () => {},
  threadFiles: () => {},
} satisfies EngineHandlers;

scope.addEventListener("message", (e: MessageEvent) => {
  receive<PageToEngine, void>(handlers, e.data, undefined, {
    mismatch: () => post({ version: V, kind: "failed", reason: "version", message: "" }),
    unknown: (v) =>
      post({
        version: V,
        kind: "log",
        level: "warning",
        text: `stand-in ignored ${JSON.stringify(v)}`,
      }),
    failed: (kind, error) =>
      post({
        version: V,
        kind: "log",
        level: "error",
        text: `stand-in failed on ${kind}: ${String(error)}`,
      }),
  });
});
