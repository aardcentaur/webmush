// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Putting the scripting side of a world together: a VM with the world
// functions bound, the script host on it, the world loader and saver on the
// store, the core, and the session world functions act on. After the module
// dies the loader makes a new VM the same way and the core loads the world
// again from what was last saved.
//
//   const engine = await startWorldEngine({ loadHost, storage, worldPath, clock, loop, output });
//   engine.core.submit({ kind: "start" });
//
// `output.connect()` and `output.disconnect()` open and close the wire (the
// core asks for them: `Connect`, `Disconnect`, closing the world, and the
// page's own `connect` and `disconnect` tasks); the wire's events come back
// as `connected`, `disconnected` and `data` tasks. A miniwindow session's
// `tasks` is the core itself (`engine.core.onTaskEnd`). After the module
// dies the loader makes the new VM and calls `core.restored` itself.

import type { CoreClock, CoreEventLoop, CoreOutput } from "../api/core.ts";
import type { CreateDecoder, DecoderSettings } from "../api/net.ts";
import type { LogWriter } from "../api/log.ts";
import type { ByteString } from "../api/model.ts";
import type { PageAsker } from "../api/script.ts";
import type { Storage } from "../api/storage.ts";
import type { LuaValue, VmHost, VmState } from "../api/vm.ts";
import type { PluginLoadResult } from "../api/loader.ts";
import type { WorldRegistry } from "../api/world.ts";
import type { Notice } from "../../protocol/session.ts";
import { createCore } from "../core/core.ts";
import type { CoreImpl } from "../core/core.ts";
import { defaultDecoderSettings } from "../net/colours.ts";
import { createDecoder as netDecoder } from "../net/decoder.ts";
import type { MiniwinScripts } from "../api/miniwin.ts";
import { miniwinScripts } from "./callbacks.ts";
import { bindWorldFunctions, type WorldBinding, type WorldLogEntry } from "./binding.ts";
import { prepareState, type ReplacementModules } from "./preload.ts";
import { MersenneTwister } from "./random.ts";
import { REGISTRIES } from "./registries.ts";
import { ScriptHostImpl } from "./script-host.ts";
import type { ThreadManager } from "./thread-manager.ts";
import {
  attachSession,
  defaultDirectories,
  type PageFacts,
  regexOf,
  type ScriptSession,
  type SessionDirectories,
} from "./session.ts";
import { type PluginLoadWatch, WorldLoaderImpl } from "./world-loader.ts";
import { loadWorld } from "./xml/loader.ts";

export interface WorldEngineSetup {
  /** A fresh VM, with the store attached; called again after the module died. */
  readonly loadHost: () => Promise<VmHost>;
  readonly storage: Storage;
  /** The world file on the store, Windows style. */
  readonly worldPath: ByteString;
  readonly clock: CoreClock;
  readonly loop: CoreEventLoop;
  readonly output: CoreOutput;
  readonly dirs?: SessionDirectories;
  readonly asker?: PageAsker | null;
  /** The `llthreads2` threads of this world. Absent: threads never run. */
  readonly threads?: ThreadManager | null;
  readonly registries?: readonly WorldRegistry[];
  /**
   * Registries made per session, bound with the static ones on every VM of
   * this world (the miniwindow registry: `new MiniwinSession({ scripts:
   * parts.miniwinScripts, ... }).registry`). Called once, after the core and
   * the session exist and before any Lua state is made.
   */
  readonly sessionRegistries?: (parts: SessionParts) => readonly WorldRegistry[];
  readonly modules?: ReplacementModules;
  readonly createDecoder?: CreateDecoder;
  readonly decoderSettings?: DecoderSettings;
  readonly timerIntervalSeconds?: number;
  readonly sliceLines?: number;
  readonly stateSaveIntervalMs?: number;
  /** The binding's log (missing functions, stubs, exceptions). */
  readonly log?: (entry: WorldLogEntry) => void;
  /** When the program started, ms since 1970 (default: now). */
  readonly clientStarted?: number;
  /** Writes the log file (default: none, so no log can be opened). */
  readonly logWriter?: LogWriter;
  /**
   * Whether alias patterns compile as UTF-8 text in a UTF-8 world, read each
   * time an alias is compiled (default: never, as in MUSHclient).
   */
  readonly aliasesUtf8?: () => boolean;
  /**
   * Told of every plugin load the loader finishes, accepted or not (a world's
   * plugins, `LoadPlugin`, `ReloadPlugin`), with the loader's result.
   */
  readonly onPluginLoad?: (path: ByteString, result: PluginLoadResult) => void;
  /**
   * Plugin files this client leaves out (given a path; matched however the
   * client likes), whether the world file names them or a script or the
   * player loads them later, and what is told of each one passed over: its
   * full path and who asked for it ("the world file", "the player", "the
   * world's script", "the plugin <name> (<id>)"). The world file keeps naming
   * its own when saved.
   */
  readonly skipPlugin?: (path: ByteString) => boolean;
  readonly onPluginSkipped?: (path: ByteString, askedBy: string) => void;
  /** Told when each plugin's load begins and ends (world-loader.ts `PluginLoadWatch`). */
  readonly watch?: PluginLoadWatch;
  /**
   * Run in every Lua state this world makes (the world's, each plugin's, and
   * those of a VM made after a death), after WebMUSH's own preparation and
   * before any script of the world or plugin runs in it.
   */
  readonly afterState?: (host: VmHost, state: VmState) => void;
}

/** What a per-session registry is made from. */
export interface SessionParts {
  readonly session: ScriptSession;
  /** The scripts as the miniwindow engine calls them (hotspot callbacks run as core tasks). */
  readonly miniwinScripts: MiniwinScripts;
  /**
   * Answers `GetInfo` selectors from a part of the engine that holds the fact
   * (selectors 272 to 279 and 282, the text rectangle as `TextRectangle` last
   * set it, are the miniwindow engine's). Without it those selectors raise
   * "not implemented". Selectors the script host answers itself are not
   * passed on.
   */
  provideInfo(selectors: readonly number[], answer: (selector: number) => LuaValue): void;
  /**
   * Gives the session the page's latest facts (the output area's size, the
   * screen, the scroll position), read when a script asks: `GetInfo` 280,
   * 281 and 296, `GetSystemMetrics` and `GetDeviceCaps` answer from them.
   * A `PageState` from the page's messages will do. Without it those parts
   * raise "not implemented" or answer as Windows does for an unknown index.
   */
  providePage(read: () => PageFacts | null): void;
}

export interface WorldEngine {
  readonly core: CoreImpl;
  readonly session: ScriptSession;
  readonly scripts: ScriptHostImpl;
  readonly loader: WorldLoaderImpl;
  /** The VM in use now (a new one after a death). */
  host(): VmHost | null;
  /** Calls of missing world functions so far, by name, across every VM of this world. */
  missingCalls(): ReadonlyMap<string, number>;
}

/** The world's id from its file, or a new one if it has none (as MUSHclient makes one). */
function readWorldId(storage: Storage, path: ByteString, dirs: SessionDirectories): string {
  const fresh = (): string => {
    const b = new Uint8Array(12);
    globalThis.crypto.getRandomValues(b);
    return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  };
  if (path === "") return fresh();
  const id = fresh();
  const r = loadWorld(path, {
    readFile: (p) => {
      const f = storage.readFile(p);
      return f instanceof Uint8Array ? f : null;
    },
    dirs,
    newWorldId: () => id,
  });
  return r.world?.alphaOptions["id"] || id;
}

/** The world's ANSI colours: its file's, over MUSHclient's defaults. */
/** The world's ANSI colours as the model holds them now, copied. */
function worldColours(core: CoreImpl): { normal: number[]; bold: number[] } {
  return { normal: [...core.model.ansiNormal], bold: [...core.model.ansiBold] };
}

export async function startWorldEngine(setup: WorldEngineSetup): Promise<WorldEngine> {
  const dirs = setup.dirs ?? defaultDirectories(setup.storage.installFolder);
  const registries = setup.registries ?? REGISTRIES;
  const modules = setup.modules ?? {};
  let extra: readonly WorldRegistry[] = [];
  const bindings: WorldBinding[] = [];
  const bind = (host: VmHost): VmHost => {
    bindings.push(
      bindWorldFunctions(host, {
        registries: [...registries, ...extra],
        ...(setup.log ? { log: setup.log } : {}),
      }),
    );
    return host;
  };
  const host = await setup.loadHost();
  const scripts = new ScriptHostImpl(host, {
    prepareState: (h, state) => {
      prepareState(h, state, modules, { program: dirs.program });
      setup.afterState?.(h, state);
    },
    stateClosing: (label) => setup.threads?.endOwner(label),
    statesDropped: () => setup.threads?.endAll(),
  });
  let session: ScriptSession | null = null;
  const loader = new WorldLoaderImpl({
    storage: setup.storage,
    worldPath: setup.worldPath,
    dirs,
    scripts,
    regex: () => {
      const h = scripts.host;
      if (h === null) throw new Error("no VM");
      return regexOf(h);
    },
    clock: setup.clock,
    ...(setup.onPluginLoad === undefined ? {} : { onPluginLoad: setup.onPluginLoad }),
    ...(setup.skipPlugin === undefined ? {} : { skipPlugin: setup.skipPlugin }),
    ...(setup.onPluginSkipped === undefined ? {} : { onPluginSkipped: setup.onPluginSkipped }),
    ...(setup.watch === undefined ? {} : { watch: setup.watch }),
    notify: (notice) => setup.output.notify(notice),
    rebuildHost: async () => {
      scripts.attach(null);
      const next = bind(await setup.loadHost());
      scripts.attach(next);
      if (session !== null) attachSession(next, session);
      return regexOf(next);
    },
  });
  const notify = (notice: Notice): void => setup.output.notify(notice);
  let readPage: (() => PageFacts | null) | null = null;
  const core = createCore({
    clock: setup.clock,
    loop: setup.loop,
    scripts,
    regex: regexOf(host),
    createDecoder: setup.createDecoder ?? netDecoder,
    decoderSettings: setup.decoderSettings ?? defaultDecoderSettings(),
    output: setup.output,
    saver: loader,
    loader,
    worldId: readWorldId(setup.storage, setup.worldPath, dirs),
    folders: { program: dirs.program, worlds: dirs.worlds, logs: dirs.logs },
    focused: () => readPage?.()?.focused ?? true,
    ...(setup.logWriter === undefined ? {} : { logWriter: setup.logWriter }),
    ...(setup.aliasesUtf8 === undefined ? {} : { aliasesUtf8: setup.aliasesUtf8 }),
    ...(setup.timerIntervalSeconds === undefined
      ? {}
      : { timerIntervalSeconds: setup.timerIntervalSeconds }),
    ...(setup.sliceLines === undefined ? {} : { sliceLines: setup.sliceLines }),
    ...(setup.stateSaveIntervalMs === undefined
      ? {}
      : { stateSaveIntervalMs: setup.stateSaveIntervalMs }),
  });
  loader.setCore(core);
  const now = setup.clock.now();
  const info = new Map<number, (selector: number) => LuaValue>();
  session = {
    core,
    scripts,
    clock: setup.clock,
    asker: setup.asker ?? null,
    threads: setup.threads ?? null,
    storage: setup.storage,
    dirs,
    worldPath: setup.worldPath,
    facts: { clientStarted: setup.clientStarted ?? now, worldStarted: now },
    plugins: loader,
    random: MersenneTwister.fromClock(now),
    detached: false,
    notify,
    statusLine: (text) => setup.output.statusLine(text),
    colours: () => worldColours(core),
    info,
    page: () => readPage?.() ?? null,
  };
  const made = session;
  extra =
    setup.sessionRegistries?.({
      session: made,
      miniwinScripts: miniwinScripts(
        () => made,
        (run) => core.submit({ kind: "page", run }),
      ),
      provideInfo: (selectors, answer) => {
        for (const n of selectors) info.set(n, answer);
      },
      providePage: (read) => {
        readPage = read;
      },
    }) ?? [];
  bind(host);
  attachSession(host, session);
  const missingCalls = (): ReadonlyMap<string, number> => {
    const all = new Map<string, number>();
    for (const b of bindings) {
      for (const [name, n] of b.missingCalls()) all.set(name, (all.get(name) ?? 0) + n);
    }
    return all;
  };
  return { core, session, scripts, loader, host: () => scripts.host, missingCalls };
}
