// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What world functions act on: the core, the script host, the page asker
// and the facts of the session, found from the VM a function was called on.
// A registry's implementations are plain functions shared by every VM, so
// each looks its session up by `context.host`.
//
// A VM with no session attached (one a test harness made and ran a script on
// directly) gets a detached world of its own the first time a world
// function asks: a real core with no connection, no page and no files,
// in which the calling state acts for its owner (the world, or a plugin of
// that id put in the plugin list without callbacks). Everything the
// functions do is then real, on that world.

import type { CoreClock, CoreForScripts } from "../api/core.ts";
import type { ByteString, OwnerId } from "../api/model.ts";
import type { RegexEngine } from "../api/regex.ts";
import type { PageAsker } from "../api/script.ts";
import type { Storage } from "../api/storage.ts";
import type { LuaValue, VmHost, VmState } from "../api/vm.ts";
import type { WorldContext } from "../api/world.ts";
import { createCore } from "../core/core.ts";
import type { CoreImpl } from "../core/core.ts";
import type { PluginImpl, WorldModelImpl } from "../core/model.ts";
import { defaultDecoderSettings } from "../net/colours.ts";
import type { Notice } from "../../protocol/session.ts";
import { createDecoder } from "../net/decoder.ts";
import { MersenneTwister } from "./random.ts";
import { prepareState } from "./preload.ts";
import type { ThreadManager } from "./thread-manager.ts";
import { ownerOfLabel, ScriptHostImpl } from "./script-host.ts";

/** MUSHclient's folders, Windows style, each ending in a backslash, as the
 * program has them by default (relative to its own folder). */
export interface SessionDirectories {
  /** Where MUSHclient.exe is: the store's install folder. */
  readonly program: ByteString;
  /** The default world-file folder (`DefaultWorldFileDirectory`). */
  readonly worlds: ByteString;
  /** The plugins folder. */
  readonly plugins: ByteString;
  /** Where plugin state files are. */
  readonly state: ByteString;
  /** The default log-file folder. */
  readonly logs: ByteString;
}

/** MUSHclient's defaults, relative as its global preferences hold them. */
export const RELATIVE_DIRECTORIES = {
  worlds: ".\\worlds\\",
  plugins: ".\\worlds\\plugins\\",
  state: ".\\worlds\\plugins\\state\\",
  logs: ".\\logs\\",
} as const;

export function defaultDirectories(program = "C:\\MUSHclient\\"): SessionDirectories {
  return {
    program,
    worlds: program + "worlds\\",
    plugins: program + "worlds\\plugins\\",
    state: program + "worlds\\plugins\\state\\",
    logs: program + "logs\\",
  };
}

/** What the plugin manager knows of a plugin beyond the core's model. */
export interface PluginRecord {
  /** The script language as the file gives it, lower case ("lua"), or "" for none. */
  readonly language: ByteString;
  /** The plugin's folder, with a trailing backslash. */
  readonly directory: ByteString;
  /** The plugin's script, as loaded. */
  readonly script: ByteString;
  /** When it was installed, milliseconds since 1970. */
  readonly installed: number;
}

/** Loading and unloading plugins, for `LoadPlugin` and its relatives. */
export interface PluginManager {
  /**
   * `LoadPlugin`: 0, or MUSHclient's code (30030 not found, 30031 any other problem, 30033 already
   * loaded). `askedBy` is the owner whose script called it (null the world's); left out when the
   * player asked. A file the client leaves out loads nothing and gives 0.
   */
  loadPlugin(path: ByteString, askedBy?: OwnerId): number;
  /** `ReloadPlugin` of a plugin by id or name; `current` (the caller) may not reload itself. */
  reloadPlugin(idOrName: string, current: OwnerId): number;
  /** `UnloadPlugin` of a plugin by id or name; `current` may not unload itself. */
  unloadPlugin(idOrName: string, current: OwnerId): number;
  /** What the manager recorded at load. */
  record(id: string): PluginRecord | undefined;
}

/** Things the engine's other parts know and the script host only reads. */
export interface SessionFacts {
  /** When the program started (MUSHclient's client start time), ms since 1970. */
  readonly clientStarted: number;
  /** When this world was opened, ms since 1970. */
  readonly worldStarted: number;
}

/** Everything a world function may act on. */
export interface ScriptSession {
  readonly core: CoreForScripts;
  readonly scripts: ScriptHostImpl;
  readonly clock: CoreClock;
  /** The page, for the calls that wait for it; null without shared memory. */
  readonly asker: PageAsker | null;
  /** The threads `llthreads2` started in this world; null where threads never run. */
  readonly threads: ThreadManager | null;
  readonly storage: Storage | null;
  readonly dirs: SessionDirectories;
  /** The world file's path, Windows style; "" for a world never saved. */
  readonly worldPath: ByteString;
  readonly facts: SessionFacts;
  readonly plugins: PluginManager | null;
  /** MUSHclient's one random-number generator (`MtSrand`, `MtRand`), seeded
   * with the session's clock in whole seconds when the session is made. */
  readonly random: MersenneTwister;
  /** True for the detached world a bare VM gets. */
  readonly detached: boolean;
  /** Tells the player something outside the output (a script error in a plugin called by another). */
  readonly notify: (notice: Notice) => void;
  /** Sets the status line's text; null when there is no page. */
  readonly statusLine: ((text: ByteString) => void) | null;
  /** The world's ANSI colours, normal and bold, eight each (RGB `0x00BBGGRR`). */
  colours(): { normal: number[]; bold: number[] };
  /**
   * `GetInfo` selectors whose facts another part of the engine holds (the
   * text rectangle is the miniwindow engine's), by selector. A selector this
   * folder answers itself is never looked up here.
   */
  readonly info?: ReadonlyMap<number, (selector: number) => LuaValue>;
  /**
   * What the page last reported of itself (sizes in CSS pixels), for the
   * functions that answer from the output window or the screen; null or
   * absent when no page has reported (a world opened without one).
   */
  readonly page?: () => PageFacts | null;
}

/**
 * The page's facts some world functions answer from. MUSHclient reads them
 * from Windows; in WebMUSH the page reports them, and the engine keeps the
 * latest so that a script can read them without waiting for the page.
 */
export interface PageFacts {
  /** The output area: MUSHclient's output view, its client rectangle's size. */
  readonly output: { readonly width: number; readonly height: number };
  /** CSS pixels to device pixels. */
  readonly devicePixelRatio: number;
  /** The screen, when the page reports it. */
  readonly screen?: { readonly width: number; readonly height: number } | null;
  /**
   * How far the output is scrolled: the pixel row of the whole output at the
   * top of the view (what MUSHclient's view calls its scroll position), when
   * the page reports it.
   */
  readonly scrollTop?: number | null;
  /** Whether the page has the keyboard focus (MUSHclient's active view), when it reports it. */
  readonly focused?: boolean;
}

const SESSIONS = new WeakMap<VmHost, ScriptSession>();

/** Makes `session` the one world functions called on `host` act on. */
export function attachSession(host: VmHost, session: ScriptSession): void {
  SESSIONS.set(host, session);
}

/** The session of a VM (a detached one if none was attached). */
export function sessionOf(host: VmHost): ScriptSession {
  const found = SESSIONS.get(host);
  if (found !== undefined) return found;
  const made = detachedSession(host);
  SESSIONS.set(host, made);
  return made;
}

/** The owner a world function acts for: the owner of the state that called it. */
export function callerOf(context: WorldContext): OwnerId {
  return ownerOfLabel(context.owner);
}

const DETACHED_PLUGINS = new WeakMap<ScriptSession, Map<string, DetachedPlugin>>();

/** What a harness tells a detached world about a plugin state it made itself. */
export interface DetachedPlugin {
  readonly id: string;
  readonly name: ByteString;
  /** The plugin file it was loaded from, Windows style. */
  readonly source: ByteString;
  readonly script?: ByteString;
}

/**
 * Tells the detached world of a bare VM that the state labelled `plugin.id`
 * is that plugin, loaded from `plugin.source`, before its script runs (a
 * test harness that runs a plugin's script on the VM directly). Its header
 * and folder are then what MUSHclient would report for a plugin loaded from
 * that file.
 */
export function describeDetachedPlugin(host: VmHost, plugin: DetachedPlugin): void {
  const session = sessionOf(host);
  if (!session.detached) throw new Error("this VM has a world attached");
  let m = DETACHED_PLUGINS.get(session);
  if (m === undefined) {
    m = new Map();
    DETACHED_PLUGINS.set(session, m);
  }
  m.set(plugin.id.toLowerCase(), plugin);
}

/** What is recorded of a plugin: by its loader, or as a harness described it. */
export function pluginRecord(session: ScriptSession, id: string): PluginRecord | undefined {
  const r = session.plugins?.record(id);
  if (r !== undefined) return r;
  const d = DETACHED_PLUGINS.get(session)?.get(id.toLowerCase());
  if (d === undefined) return undefined;
  const i = d.source.lastIndexOf("\\");
  return {
    language: "lua",
    directory: i < 0 ? "" : d.source.slice(0, i + 1),
    script: d.script ?? "",
    installed: session.facts.worldStarted,
  };
}

/**
 * The session of a call, and the owner it acts for. In a detached world a
 * state the session has never seen is taken over first.
 */
export function sessionFor(context: WorldContext): { session: ScriptSession; owner: OwnerId } {
  const session = sessionOf(context.host);
  const owner = callerOf(context);
  if (session.detached) adoptState(session, context.state, owner);
  return { session, owner };
}

function randomId(): string {
  const b = new Uint8Array(12);
  globalThis.crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** A world of its own for a VM nobody attached a session to. */
function detachedSession(host: VmHost): ScriptSession {
  // A state made through it is a MUSHclient script engine (`check`), with no
  // replacement modules.
  const scripts = new ScriptHostImpl(host, { prepareState: (h, st) => prepareState(h, st, {}) });
  const clock: CoreClock = { now: () => Date.now() };
  const core: CoreImpl = createCore({
    clock,
    loop: {
      post: (run) => queueMicrotask(run),
      after: (ms, run) => {
        const handle = setTimeout(run, ms);
        return { cancel: () => clearTimeout(handle) };
      },
    },
    scripts,
    regex: regexOf(host),
    createDecoder,
    decoderSettings: defaultDecoderSettings(),
    output: {
      lines: () => {},
      notify: () => {},
      sendToMud: () => false,
      // No wire: a connection asked for is never made.
      connect: () => {},
      disconnect: () => {},
      commandBox: () => {},
      statusLine: () => {},
      notepad: () => {},
      sound: () => {},
      moduleDied: () => {},
      moduleRestored: () => {},
    },
    saver: { saveWorld: () => {}, savePluginState: () => {} },
    loader: { loadWorld: () => {}, loadWorldScript: () => {}, rebuild: () => {} },
    worldId: randomId(),
  });
  const now = clock.now();
  return {
    core,
    scripts,
    clock,
    asker: null,
    threads: null,
    storage: null,
    dirs: defaultDirectories(),
    worldPath: "",
    facts: { clientStarted: now, worldStarted: now },
    plugins: null,
    random: MersenneTwister.fromClock(now),
    detached: true,
    notify: () => {},
    statusLine: null,
    colours: () => ({ normal: [...core.model.ansiNormal], bold: [...core.model.ansiBold] }),
  };
}

/** The VM's regular-expression service (engine/vm-host's host has one). */
export function regexOf(host: VmHost): RegexEngine {
  const regex = (host as VmHost & { readonly regex?: RegexEngine }).regex;
  if (regex === undefined) throw new Error("this VM has no regular-expression service");
  return regex;
}

/**
 * In a detached world: the state that called becomes its owner's state, and
 * a plugin owner that the world does not have is put in its plugin list (no
 * callbacks run: the state's script has already been run by whoever made it).
 */
function adoptState(session: ScriptSession, state: VmState, owner: OwnerId): void {
  session.scripts.adopt(state);
  if (owner === null) return;
  const core = session.core;
  if (core.model.plugin(owner) !== undefined) return;
  const described = DETACHED_PLUGINS.get(session)?.get(owner.toLowerCase());
  const made = core.beginPlugin({
    id: owner,
    name: described?.name ?? owner,
    author: "",
    purpose: "",
    description: "",
    version: 0,
    requires: 0,
    date_written: "",
    date_modified: "",
    sequence: 5000,
    save_state: false,
    source: described?.source ?? "",
  });
  if (typeof made === "number") return;
  (core.model as WorldModelImpl).list(made as PluginImpl);
}
