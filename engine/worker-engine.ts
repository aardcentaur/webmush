// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The engine's worker, apart from the browser: what it does with each
// message from the page, and how the core's output, the wire and the
// miniwindows become messages to the page. Everything the browser alone
// provides (posting, fetching, the private file system, the VM module, the
// WebSocket, the clock and timers, `Atomics.wait`, glyph drawing) comes in
// through `WorkerEdge`, so the whole of this file runs in Node's tests;
// worker.ts is the edge.
//
// Start-up, in order, on the page's `start`:
//   1. the protocol version (a stale page or engine is refused with `failed`);
//   2. the bundle (the store's read-only layer), fetched;
//   3. the store, on the browser's private file system, or on memory with
//      the reason when the browser does not offer it; refused, with
//      `failed`, when another tab holds it;
//   4. the VM module, with the store attached, the page's stop signal, and
//      the depth limits for the detected browser engine (logged);
//   5. `ready`, listing the worlds in the store and what is degraded; then,
//      when the store is on the private file system and the browser has not
//      agreed to keep it, `requestPersistence` (only the page can ask).
// Opening a world then builds the core, the script host, the loader and
// the world functions (engine/script `startWorldEngine`), the miniwindow
// session, and starts the world as one task. Connecting opens the wire to
// the target the world names (its `site`, used as the proxy's target name).
//
// A client built for one MUD (`start.client`, worker-client.ts) opens only
// its own world file, connects to its one target whatever the world names,
// leaves out the plugins it is told to skip, and refuses to make, delete or
// re-target worlds, whatever the page asks.
//
// The store's level (how full it is against the browser's quota) is checked
// after a task during which something was written, at most once every
// `SPACE_CHECK_MS`, and at once when a write fails for want of room; the
// page is sent `storageSpace` when the level changes. The check is one
// call of the store's `usage` (a walk of the player's files in memory and
// the browser's estimate), never a read of any file.

import type { AskMessage } from "../protocol/ask.ts";
import type { Bytes } from "../protocol/envelope.ts";
import { isEnvelope, PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { EngineHandlers, Handlers } from "../protocol/handlers.ts";
import type { LineChange } from "../protocol/lines.ts";
import type { EngineToPage, PageToEngine } from "../protocol/messages.ts";
import { STOP_SIGNAL } from "../protocol/stop.ts";
import type {
  ImportFile,
  ImportReplace,
  MissingCalls,
  PluginLoadReport,
  RequestError,
  RequestMessage,
  RequestOp,
  RequestTypes,
} from "../protocol/requests.ts";
import type {
  CloseReason,
  CommandLineMessage,
  ConnectionStatus,
  Effect,
  Notice,
  SelectionMessage,
  WorldStatus,
} from "../protocol/session.ts";
import type { StorageLevel } from "../protocol/storage.ts";
import { STORAGE_FULL_FRACTION, STORAGE_LOW_FRACTION } from "../protocol/storage.ts";
import type { Degradation, PageState, StartMessage } from "../protocol/startup.ts";
import {
  readSettings,
  retryDelayMs,
  type SettingsResponse,
  type SingleSettings,
} from "../protocol/client-settings.ts";
import type { CoreClock, CoreEventLoop, CoreOutput, NoteStyle } from "./api/core.ts";
import type { PluginLoadResult } from "./api/loader.ts";
import type { ByteString, OwnerId } from "./api/model.ts";
import type { GlyphSource, MiniwinAskResult, MiniwinFiles } from "./api/miniwin.ts";
import type { OwnerModel } from "./api/model.ts";
import type { PageAnswer } from "./api/script.ts";
import type {
  BundleEntry,
  ExportOnlyStorage,
  Storage,
  StorageError,
  StorageStartOptions,
  StorageStartResult,
} from "./api/storage.ts";
import type { VmDeathReport, VmHost, VmHostOptions, VmState } from "./api/vm.ts";
import type { WorldBindingSpec, WorldRegistry } from "./api/world.ts";
import type { Wire, WireClose, WireConnector } from "./api/wire.ts";
import { E as MiniwinError, type Miniwindows } from "./miniwin/engine.ts";
import { MiniwinSession } from "./miniwin/session.ts";
import { bytes, text } from "./script/bytes.ts";
import type { ReplacementModules } from "./script/preload.ts";
import { ThreadManager } from "./script/thread-manager.ts";
import {
  AcceleratorTable,
  type Binding,
  createAcceleratorRegistry,
  SEND_TO_EXECUTE,
} from "./script/functions/accelerators.ts";
import { createClipboardRegistry } from "./script/functions/clipboard.ts";
import {
  createCommandWindowRegistry,
  type EngineMenuCommand,
} from "./script/functions/command-window.ts";
import { createCommandWrapRegistry } from "./script/functions/command-window-wrap.ts";
import {
  type OutputImages,
  outputImages,
  watchOutputImages,
} from "./script/functions/output-images.ts";
import {
  caretOf,
  createPageViewRegistry,
  PageMirror,
  physicalPoint,
} from "./script/functions/page-view.ts";
import {
  createInfoBarRegistry,
  INFO_BAR_SELECTORS,
  InfoBar,
  infoBarInfo,
} from "./script/functions/infobar.ts";
import { createSoundRegistry, playSoundFile, SoundBuffers } from "./script/functions/sounds.ts";
import { ACTION_SOURCE, type CoreImpl } from "./core/core.ts";
import { ownerOfLabel } from "./script/script-host.ts";
import { regexOf } from "./script/session.ts";
import { loadPlugin as readPluginFile, loadWorld } from "./script/xml/loader.ts";
import { startWorldEngine, type WorldEngine } from "./script/start.ts";
import { PRODUCTION_MODULES } from "./modules/index.ts";
import { withDefaultExtension } from "./core/logging.ts";
import { SEND_TO } from "./core/results.ts";
import { unpackBundle } from "./storage/bundle.ts";
import { EIO, ENOENT, ENOSPC, isError, plainReason } from "./storage/errors.ts";
import { globalOption } from "./storage/global-options.ts";
import { createLogWriter } from "./storage/log-writer.ts";
import {
  createDatabaseFunctions,
  createStorageRegistry,
  type DatabaseFunctions,
} from "./storage/registry.ts";
import {
  deleteFile,
  exportEverything,
  exportFile,
  exportZip,
  fromInstall,
  type KeptFile,
  listExportOnly,
  listFiles,
  type PickedFile,
  planImport,
  restoreDefault,
  runImport,
} from "./storage/transfer.ts";
import { DEFAULTS_RECORD } from "./storage/defaults.ts";
import { fold } from "./storage/winpath.ts";
import { WindowAsker } from "./script/window-asker.ts";
import { FACT_INFO_SELECTORS, factInfo, WorldFacts } from "./worker-facts.ts";
import { createTitleRegistry } from "./script/functions/titles.ts";
import { createWindowRegistry } from "./script/functions/windows.ts";
import { answerTabComplete } from "./worker-tab.ts";
import {
  changedLayers,
  drawArguments,
  highestScroll,
  outputImageEffect,
  PAGE_INFO_SELECTORS,
  pageFacts,
  pageInfo,
  scrollPosition,
  storeFonts,
  type ViewFacts,
} from "./worker-page.ts";
import { NO_TEXT_RECTANGLE } from "./miniwin/placement.ts";
import * as items from "./worker-requests.ts";
import {
  activeWorld,
  type ClientMode,
  clientMode,
  importGuard,
  importRefused,
  keptFiles,
  modeFromSettings,
  sameMode,
  sameStoreFile,
  SINGLE_MODE,
  skipsPlugin,
  useWorld,
  worldSite,
} from "./worker-client.ts";
import { unzipEntries } from "./storage/zip.ts";
import {
  fontFamilies,
  optionText,
  watchAddFont,
  watchFontOptions,
  WorldFonts,
} from "./worker-fonts.ts";
import { createOutputFontRegistry } from "./script/functions/output-font.ts";
import { createInputFontRegistry } from "./script/functions/input-font.ts";
import { createFunctionMenuRegistry, FunctionMenuItems } from "./script/functions/function-menu.ts";
import { functionMenu, inputFontKey, LuaNames, WorldInputFont } from "./worker-input.ts";
import { WorldSender } from "./worker-sendtext.ts";
import { worldInfo } from "./worker-info.ts";
import { UnseenLinesTeller } from "./worker-unseen.ts";
import {
  adjustColours,
  loadColoursFile,
  saveColoursFile,
  setColours,
  worldColours,
} from "./worker-colours.ts";
import { keypadTable } from "./worker-keypad.ts";
import { macroDescriptions, macroTable } from "./worker-macros.ts";
import type { FontWantedMessage } from "../protocol/fonts.ts";
import { missingLines, MissRecorder } from "./worker-misses.ts";
import { NotepadStore } from "./worker-notepads.ts";
import { createNotepadRegistry, notepadFromCore, worldLook } from "./script/functions/notepads.ts";
import {
  createUtilsPageRegistry,
  DEFAULT_MENU_FONT_SIZE,
  type MenuFont,
  NO_WORLD,
  programLook,
} from "./script/functions/utils-page.ts";
import type { PageCommand } from "../protocol/pagecommands.ts";
import {
  chooseTarget,
  createWorld,
  deleteWorld,
  listWorlds,
  TARGET_VARIABLE,
  worldAttribute,
  worldEntry,
} from "./worker-worlds.ts";

// ---------------------------------------------------------------------------
// The edge

/** The file worker the page started, as the edge needs it to store through it. */
export interface FileWorkerLink {
  /** The file block (protocol/file-block.ts). */
  readonly block: SharedArrayBuffer;
  /** Called once, when the file worker has stopped answering. */
  readonly onSilent: () => void;
}

/** What only the browser provides. */
export interface WorkerEdge {
  /** Posts a message to the page, handing over its large buffers. */
  post(message: EngineToPage): void;
  /** The packed bundle; a string says why there is none. */
  fetchBundle(): Promise<Uint8Array | string>;
  /**
   * One request for the server's settings for this client (`GET client`,
   * relative to the client's root), as it came back: the status and body, or
   * why there was none (a time limit included). Read by client-settings.ts.
   */
  fetchClient(): Promise<SettingsResponse>;
  /** Opens the store, through the file worker when there is one (`files`). */
  startStorage(
    options: StorageStartOptions,
    files: FileWorkerLink | null,
  ): Promise<StorageStartResult>;
  /** Loads a fresh VM module instance (engine/vm-host `loadVmHost`). */
  loadHost(options: VmHostOptions): Promise<VmHost>;
  /**
   * The wire's connector. `servedFrom` is the page's address; the wire's
   * addresses are relative to the client's root, which the edge knows.
   */
  connector(servedFrom: string): WireConnector;
  readonly clock: CoreClock;
  readonly loop: CoreEventLoop;
  /** `Atomics.wait`: sleeps while the value is unchanged, for at most `timeoutMs` when given. */
  wait(i32: Int32Array, index: number, value: number, timeoutMs?: number): void;
  /** The glyph source for miniwindow text in this scope. */
  glyphs(): GlyphSource | undefined;
  /** Replacement modules registered in every Lua state. */
  readonly modules?: ReplacementModules;
  /**
   * What a test hook asked to be degraded although the browser offers it
   * (`no-storage`: the store on memory). `ready` names them as forced.
   * Never set for a production page.
   */
  readonly forced?: readonly Degradation[];
}

// ---------------------------------------------------------------------------
// Small conversions

const V = PROTOCOL_VERSION;
const INSTALL = "C:\\MUSHclient\\";

/** Bytes to the engine's byte strings (one byte per character), and back. */
export const byteString = (b: Bytes): string => text(b);
export const byteArray = (s: string): Bytes => bytes(s);

/** A wire's ending as the page's status names it (the same cases). */
export function closeReason(close: WireClose): CloseReason {
  return close as CloseReason;
}

/** A world's name from its file: the `name` attribute of its `<world>` element. */
export function worldName(file: Uint8Array): string | null {
  return worldAttribute(file, "name");
}

export { listWorlds };

/** How long after one check of the store's level the next may be made, in ms. */
export const SPACE_CHECK_MS = 5000;

/** The store's level from the browser's figures (`full` too when a write has failed for room). */
export function storageLevel(used: number, quota: number | null, noSpace: boolean): StorageLevel {
  if (noSpace) return "full";
  if (quota === null || quota <= 0) return "ok";
  const share = used / quota;
  return share >= STORAGE_FULL_FRACTION ? "full" : share >= STORAGE_LOW_FRACTION ? "low" : "ok";
}

/** The items of one type an owner holds, as the page's lists name them. */
function itemNames(owner: OwnerModel, type: RequestTypes["listItems"]["params"]["type"]): string[] {
  switch (type) {
    case "trigger":
      return owner.triggers.ordered().map((t) => t.fields.name || t.internalName);
    case "alias":
      return owner.aliases.ordered().map((a) => a.fields.name || a.internalName);
    case "timer":
      return owner.timers.ordered().map((t) => t.fields.name || t.internalName);
    case "variable":
      return [...owner.variables.names()];
  }
}

// ---------------------------------------------------------------------------
// The engine's worker

type Reply = EngineToPage & { readonly kind: "reply" };

/** What the worker keeps of a world from before its engine exists until it closes. */
interface WorldExtras {
  /** The keys its scripts bound. */
  readonly accelerators: AcceleratorTable;
  /** Plugin files of the world that did not load, by path folded to lower case. */
  readonly notLoaded: Map<string, PluginLoadReport>;
  /** Every plugin file that has loaded in this world, folded to lower case. */
  readonly loadedFiles: Set<string>;
  /** Calls of missing world functions by the owner of the calling state. */
  readonly missing: Map<string, { owner: OwnerId; name: string; calls: Map<string, number> }>;
  /** The loader's report on the latest plugin load. */
  lastLoad: PluginLoadReport | null;
  /** The world's own plugins are loading (the start task has not ended). */
  opening: boolean;
  /** The warnings the world file itself gave as it opened, or null for none. */
  worldWarnings: PluginLoadReport | null;
  engine: WorldEngine | null;
  /** What the engine knows of the page's output view and input line. */
  readonly mirror: PageMirror;
  /** The ten sound buffers' states. */
  readonly sounds: SoundBuffers;
  /**
   * What `OnPluginDrawOutputWindow` was last given (with the line count when
   * the view showed the end), and whether a call is waiting its turn.
   */
  drawn: string;
  drawQueued: boolean;
  /** Its output font as the page draws it, and the font files sent for it (worker-fonts.ts). */
  readonly fonts: WorldFonts;
  /** Its input line's font (worker-input.ts). */
  readonly inputFont: WorldInputFont;
  /** What scripts added to the Shift+Tab menu (`ShiftTabCompleteItem`). */
  readonly menuItems: FunctionMenuItems;
  /** The facts of its main window and the changes plugins hear of (worker-facts.ts). */
  readonly facts: WorldFacts;
  /** The `llthreads2` threads its scripts started. */
  readonly threads: ThreadManager;
}

/** One open world and what was built for it. */
/** Why a file may not be deleted, or its default restored, now: each a sentence for a path. */
interface FileLock {
  readonly noDelete?: (path: ByteString) => string;
  readonly noRestore?: (path: ByteString) => string;
}

interface OpenWorld {
  readonly file: Bytes;
  readonly engine: WorldEngine;
  readonly miniwin: MiniwinSession | null;
  /** The world's open databases, closed with it. */
  readonly databases: DatabaseFunctions | null;
  readonly extras: WorldExtras;
}

/** MUSHclient's colours for script errors and the loader's report (stdafx.h). */
const ORANGE_RED = 0x0045ff;
const BURLYWOOD = 0x87b8de;
const BLACK = 0;

/** The raise a missing world function gives (engine/script binding.ts). */
const MISSING_SUFFIX = " is not implemented in WebMUSH yet";

/** `GetInfo` selectors of the text rectangle as `TextRectangle` set it. */
const TEXT_RECTANGLE_SELECTORS = [272, 273, 274, 275, 276, 277, 278, 279, 282];

/**
 * Whether a Lua error message is one the compiler gave: Lua 5.1's lexer and
 * parser end every message with the token they stopped at (`near 'x'`).
 * A run-time error saying the same words would be taken for one too.
 */
function isCompileError(message: string): boolean {
  return /:\d+: [^\n]* near '[^\n]*'$/.test(message) || / near '<eof>'$/.test(message);
}

export class EngineWorker {
  readonly edge: WorkerEdge;
  #started = false;
  #stopSignal: SharedArrayBuffer | null = null;
  #answerWindow: SharedArrayBuffer | null = null;
  #servedFrom = "";
  /** What each loading plugin asked the store for and did not get. */
  readonly #misses = new MissRecorder();
  /** The one MUD this client is for, or null when the player manages any number of worlds. */
  #client: ClientMode | null = null;
  /** The server's settings for a client for one MUD, as read, for `ready`. */
  #settings: SingleSettings | null = null;
  #page: PageState | null = null;
  /** MUSHclient's info bar: one for the whole engine, kept as worlds open and close. */
  readonly #infoBar = new InfoBar();
  /** The pop-up menu font's height (`utils.menufontsize`): the program's. */
  readonly #menuFont: MenuFont = { size: DEFAULT_MENU_FONT_SIZE };
  /** MUSHclient's notepad windows: one set for the whole engine, kept as worlds open and close. */
  readonly #notepads: NotepadStore = new NotepadStore({
    post: (m) => this.#post(m),
    later: (run) => this.edge.loop.post(run),
    storage: () => this.#storage,
    defaultPlace: () => ({
      left: 0,
      top: 0,
      width: Math.round(this.#page?.output.width ?? 0),
      height: Math.round(this.#page?.output.height ?? 0),
    }),
    log: (level, text) => this.log(level, text),
    openWorld: (): number | null =>
      this.#extras === null ? null : this.#notepads.worldOf(this.#extras),
  });
  #storage: Storage | null = null;
  /** The store itself, which answers threads' file calls. */
  #store: Storage | null = null;
  /**
   * The store when the browser would not let it hold all its files open:
   * open only to be copied out. Then `#storage` stays null, no VM is
   * loaded and no world opens for the whole session.
   */
  #exportOnly: ExportOnlyStorage | null = null;
  #persistent = false;
  /** Whether the browser agreed to keep the site's data; null when not known. */
  #evictionProtected: boolean | null = null;
  /** What is degraded for the whole session, as `ready` reported it and changed since. */
  #degraded: Degradation[] = [];
  /** The store's level as last told to the page. */
  #level: StorageLevel = "ok";
  /** Something was written since the last check of the level. */
  #wrote = false;
  /** A write failed for want of room since the level was last found below full. */
  #noSpace = false;
  #spaceCheck: Promise<void> | null = null;
  #lastSpaceCheck = -Infinity;
  /** The host loaded at start, handed to the first world; later worlds and restarts load their own. */
  #spareHost: VmHost | null = null;
  #asker: WindowAsker | null = null;
  #world: OpenWorld | null = null;
  /** What is kept of the world being opened or open, from the start of its opening. */
  #extras: WorldExtras | null = null;
  #worldStatus: WorldStatus = { state: "none" };
  #connection: ConnectionStatus = { state: "disconnected" };
  #wire: Wire | null = null;
  /** The core closed the wire itself; its own `closed` is not a disconnect task. */
  #closedByCore = false;
  #lastLineCount = -1;
  readonly #pending = new Map<number, RequestMessage>();
  /** Requests whose answer has begun (some finish later): never begun twice. */
  readonly #answering = new Set<number>();
  #restarting = false;
  /** Each VM loaded so far (the start-up one, each world's, each after a death). */
  readonly hosts: VmHost[] = [];
  /** Asks posted so far and how each ended (for tests and diagnostics). */
  readonly asks: { readonly ask: AskMessage; readonly answer: PageAnswer }[] = [];

  constructor(edge: WorkerEdge) {
    this.#unseen = new UnseenLinesTeller(
      (count) =>
        this.#post({ version: V, kind: "effect", effect: { effect: "unseenLines", count } }),
      edge.clock,
      edge.loop,
    );
    this.edge = edge;
  }

  // --- Sending ---------------------------------------------------------------

  #post(message: EngineToPage): void {
    this.edge.post(message);
  }

  log(level: "debug" | "info" | "warning" | "error", text: string): void {
    this.#post({ version: V, kind: "log", level, text });
  }

  /**
   * A request failed on a store error: when the browser's storage refused or
   * failed a call, the log gets what the browser said and what the store was
   * doing (the error's detail); the player's sentence stays plain.
   */
  #logStoreError(what: string, e: StorageError): string | undefined {
    if (!backendFailed(e)) return undefined;
    const line = `the browser's storage failed (${what}): ${e.detail}`;
    this.log("error", line);
    return line;
  }

  #status(): void {
    this.#notepads.worldChanged();
    const lines = this.#world?.engine.core.buffer.count() ?? 0;
    this.#lastLineCount = lines;
    this.#post({
      version: V,
      kind: "status",
      world: this.#worldStatus,
      connection: this.#connection,
      lines,
    });
    this.#postNoEcho();
  }

  /** What the page was last told: the MUD's echo off, and the player's No Command Echo. */
  #noEchoTold = { on: false, player: false };

  /**
   * Tells the page when either echo-off cause changes. The MUD's (`on`) is
   * told while a world is open, and while connected only once the core has
   * taken the connection as open and the wire is still up (the core clears
   * it when a connection closes or opens); it is also told as the decoder
   * reports it. The player's (`player`, Display > No Command Echo) is told
   * while a world is open, connected or not, and only when set.
   */
  #postNoEcho(): void {
    const w = this.#world;
    const phase = w?.engine.core.facts.connectPhase ?? 0;
    const settled = phase === 9 ? this.#connection.state === "connected" : phase === 0;
    const open = w !== null && this.#worldStatus.state === "open";
    const on = open && settled && w.engine.core.facts.noEcho;
    const player = open && w.engine.core.facts.playerNoEcho;
    const told = this.#noEchoTold;
    if (on === told.on && player === told.player) return;
    this.#noEchoTold = { on, player };
    this.#post({
      version: V,
      kind: "effect",
      effect: { effect: "noEcho", on, ...(player ? { player: true } : {}) },
    });
  }

  // --- Receiving -------------------------------------------------------------

  /** Anything the page sent. */
  receive(value: unknown): void {
    if (!isEnvelope(value)) {
      const version =
        typeof value === "object" && value !== null
          ? (value as Record<string, unknown>)["version"]
          : undefined;
      if (version !== undefined && version !== V) {
        this.#post({
          version: V,
          kind: "failed",
          reason: "version",
          message:
            `The page speaks protocol version ${String(version)} and the engine ${V}: ` +
            "one of the two files is a stale copy. Reload the page.",
        });
      } else {
        this.log("warning", `ignored a message that is not one: ${describe(value)}`);
      }
      return;
    }
    const handlers = this.#handlers as Handlers<PageToEngine, void>;
    if (!Object.hasOwn(handlers, value.kind)) {
      this.log("warning", `ignored an unknown message: ${describe(value)}`);
      return;
    }
    const handler = handlers[value.kind as PageToEngine["kind"]] as (m: PageToEngine) => void;
    try {
      handler(value as unknown as PageToEngine);
    } catch (e) {
      this.log("error", `the engine failed on ${value.kind}: ${errorText(e)}`);
    }
  }

  readonly #handlers = {
    start: (m) => void this.start(m),
    openWorld: (m) => void this.openWorld(m.file),
    closeWorld: () => this.closeWorld(),
    connect: () => this.#world?.engine.core.submit({ kind: "connect" }),
    disconnect: () => this.#world?.engine.core.submit({ kind: "disconnect" }),
    command: (m) => {
      const core = this.#world?.engine.core;
      core?.submit({
        kind: "command",
        text: byteString(m.text),
        origin: m.origin,
        ...(m.noteLine === true ? { noteLine: true } : {}),
        ...(m.secret === true && m.origin === "typed" ? { secret: true } : {}),
      });
      core?.submit({ kind: "page", run: () => this.#unpauseOnSend() });
    },
    pageState: (m) => this.#pageState(m.page),
    pointer: (m) => this.#world?.miniwin?.mouse.pointer(m),
    request: (m) => this.#request(m),
    persistenceResult: (m) => this.#persistenceResult(m.granted),
    threadFiles: () => this.#world?.extras.threads.serveFiles(),
    accelerator: (m) => this.#accelerator(m.key),
    commandLine: (m) => this.#commandLine(m),
    selection: (m) => this.#selection(m.selection),
    soundEnded: (m) => this.#world?.extras.sounds.ended(m.buffer),
    fontWanted: (m) => this.#fontWanted(m),
    notepadAction: (m) => this.#notepads.fromPage(m.action),
    sendToWorld: (m) => {
      const world = this.#world;
      this.#sender.act(
        m.action,
        world === null ? null : world.engine.core,
        (core) => this.#world?.engine.core === core,
      );
    },
    debugPackets: (m) => {
      const core = this.#world?.engine.core;
      core?.submit({ kind: "page", run: () => core.setDebugPackets(m.on) });
    },
    pageCommand: (m) => this.#pageCommand(m.command),
  } satisfies EngineHandlers;

  /**
   * A menu command the player chose on the page, or a script gave
   * `DoCommand`: one implementation for both (the page keeps no copy).
   * `InfoBar` shows the program's one info bar if hidden, hides it if shown;
   * `NotesWorkArea` makes a new, empty notepad in front: "Notepad: <world
   * name>" in the world's input font and colours (MUSHclient's world view),
   * or with no world open an untitled one in the default input font (its
   * main window). `WrapOutput` turns the world's `wrap` option over and
   * `NoCommandEcho` the echo-off state, as a task of the world's.
   */
  #pageCommand(command: PageCommand): void {
    switch (command) {
      case "WrapOutput": {
        const core = this.#world?.engine.core;
        core?.submit({ kind: "page", run: () => core.toggleWrap() });
        return;
      }
      case "NoCommandEcho": {
        const core = this.#world?.engine.core;
        core?.submit({ kind: "page", run: () => core.toggleNoEcho() });
        return;
      }
      case "InfoBar": {
        const bar = this.#infoBar;
        bar.visible = !bar.visible;
        this.#post({ version: V, kind: "effect", effect: bar.effect() });
        return;
      }
      case "NotesWorkArea": {
        const world = this.#world;
        if (world === null) {
          this.#notepads.create(NO_WORLD, "", "", "normal", programLook(), true);
          return;
        }
        const options = world.engine.core.model.options;
        this.#notepads.create(
          this.#notepads.worldOf(world.extras),
          `Notepad: ${options.getAlpha("name") ?? ""}`,
          "",
          "normal",
          worldLook(options),
          true,
        );
        return;
      }
    }
  }

  /** Text being sent to the world line by line (worker-sendtext.ts). */
  readonly #sender = new WorldSender({
    post: (effect) => this.#post({ version: V, kind: "effect", effect }),
    after: (ms, run) => this.edge.loop.after(ms, run),
  });

  /** The Lua names the Shift+Tab menu offers, listed from the first Lua state made. */
  readonly #luaNames = new LuaNames();

  // --- Start-up --------------------------------------------------------------

  async start(m: StartMessage): Promise<void> {
    if (this.#started) {
      this.log("warning", "a second start was ignored");
      return;
    }
    this.#started = true;
    // A stop signal smaller than the layout (a stale page) cannot carry the
    // detail: the session runs without the stop control rather than with a
    // wrong one.
    if (m.stopSignal !== null && m.stopSignal.byteLength < STOP_SIGNAL.BYTES) {
      this.log(
        "error",
        `the page's stop signal has ${m.stopSignal.byteLength} bytes, not ${STOP_SIGNAL.BYTES}: ` +
          "scripts cannot be stopped in this session",
      );
      this.#stopSignal = null;
    } else this.#stopSignal = m.stopSignal;
    this.#answerWindow = m.answerWindow;
    this.#servedFrom = m.servedFrom;
    this.#page = m.page;
    // The server's settings are read here, not taken from the page, and
    // nothing (the store, a world, a plugin, a connection) starts until
    // there is a definite answer.
    const settingsRead = this.#readSettings();
    this.log(
      "info",
      `start: cross-origin isolated ${m.found.crossOriginIsolated}, private file system ` +
        `${m.found.privateFileSystem}, shared memory ${m.answerWindow !== null}`,
    );

    let bundle: BundleEntry[] = [];
    const [fetched, settings] = await Promise.all([this.edge.fetchBundle(), settingsRead]);
    this.#holdTo(settings, m.client === undefined ? null : clientMode(m.client));
    if (typeof fetched === "string") {
      this.log("warning", `no bundle: ${fetched}`);
    } else {
      const entries = unpackBundle(fetched);
      if (Array.isArray(entries)) {
        bundle = entries;
        this.log("info", `bundle: ${entries.length} entries, ${fetched.length} bytes`);
      } else this.log("error", `the bundle is damaged: ${entries.message}`);
    }

    const forced = this.edge.forced ?? [];
    const forceMemory = forced.includes("no-storage");
    if (forceMemory) this.log("warning", "the store is kept in memory because a test hook asked");
    const files: FileWorkerLink | null =
      forceMemory || m.fileBlock === undefined || m.fileBlock === null
        ? null
        : {
            block: m.fileBlock,
            onSilent: () => {
              this.log(
                "error",
                "storage has stopped answering. Reload the page to start it again. " +
                  "Nothing already saved is lost.",
              );
              // the page says so where the player sees it
              this.#level = "stopped";
              this.#post({
                version: V,
                kind: "storageSpace",
                used: 0,
                quota: null,
                level: "stopped",
              });
            },
          };
    let started: StorageStartResult;
    try {
      started = await this.edge.startStorage(
        {
          backend: forceMemory ? "memory" : "browser",
          bundle,
          onNoSpace: () => {
            this.#noSpace = true;
            this.#checkSpace(true);
          },
          onWrite: () => {
            this.#wrote = true;
          },
          // The browser's limit on files open at once, met or learned, and
          // new files refused for the budget below it.
          onLimit: (line) => this.log("warning", `storage: ${line}`),
        },
        files,
      );
    } catch (e) {
      started = { kind: "failed", message: `The browser said: ${thrownText(e)}.` };
    }
    if (started.kind === "refused") {
      this.#post({ version: V, kind: "failed", reason: "elsewhere", message: started.message });
      return;
    }
    if (started.kind === "failed") {
      this.#post({ version: V, kind: "failed", reason: "storage", message: started.message });
      return;
    }
    if (started.kind === "exportOnly") {
      const eo = started.storage;
      this.#exportOnly = eo;
      const files = (await eo.list()).length;
      const folders = eo.folders();
      this.log(
        "warning",
        `storage: the browser refused a handle with ${eo.opened} held, of the store's ` +
          `${eo.backendFiles} backend files (${files} files and ${folders} folders of the ` +
          "player's): the store is open only to be copied out, nothing in it is written, and " +
          "no world opens in this session",
      );
      this.#post({ version: V, kind: "exportOnly", files, folders });
      return;
    }
    // Every user of the store from here on (the VM, the scripts, the
    // miniwindows) goes through the recorder, which notes what a loading
    // plugin asks for and does not get (worker-misses.ts).
    this.#store = started.storage;
    this.#storage = this.#misses.wrap(started.storage);
    this.#persistent = started.persistent;
    this.#evictionProtected = started.evictionProtected;
    if (started.notPersistentReason !== null) {
      this.log("warning", `the store is in memory: ${started.notPersistentReason}`);
    }
    for (const r of started.repairs) this.log("warning", `store repaired: ${r}`);

    let host: VmHost;
    try {
      host = await this.#loadHost();
    } catch (e) {
      this.#post({
        version: V,
        kind: "failed",
        reason: "module",
        message: `The browser said: ${thrownText(e)}.`,
      });
      return;
    }
    this.#spareHost = host;
    const l = host.limits;
    this.log(
      "info",
      `vm limits ${JSON.stringify({
        detected: l.detected,
        column: l.column,
        luaNesting: l.luaNesting,
        parserNesting: l.parserNesting,
        sqliteExpressionDepth: l.sqliteExpressionDepth,
        sqliteCallbackWeight: l.sqliteCallbackWeight,
        lpegCaptureNesting: l.lpegCaptureNesting,
        reentryWeight: l.reentryWeight,
        reentryCap: l.reentryCap,
      })}`,
    );

    if (this.#answerWindow !== null) {
      this.#asker = new WindowAsker({
        window: this.#answerWindow,
        post: (message) => this.#post(message),
        wait: (i32, index, value) => this.edge.wait(i32, index, value),
        beforeAsk: () => this.#world?.miniwin?.flush(),
        onEnd: (ask, answer) => this.asks.push({ ask, answer }),
      });
    }

    const degraded: Degradation[] = [];
    if (!started.persistent) degraded.push("no-storage");
    else if (started.evictionProtected === false) degraded.push("not-persistent");
    if (this.#answerWindow === null) degraded.push("no-dialogs");
    if (host.stopSignal === null || this.#stopSignal === null) degraded.push("no-stop");
    this.#degraded = degraded;
    const shown = forced.filter((d) => degraded.includes(d));
    const client =
      this.#client === null
        ? null
        : activeWorld(started.storage, this.#client, (why) => this.log("warning", why));
    if (client !== null && !client.exists) {
      this.log("warning", `the client's world file ${text(client.world)} is not in the store`);
    }
    this.#post({
      version: V,
      kind: "ready",
      worlds: listWorlds(started.storage),
      degraded,
      ...(shown.length === 0 ? {} : { forced: shown }),
      ...(client === null ? {} : { client }),
      ...(this.#settings === null ? {} : { settings: this.#settings }),
    });
    if (started.persistent && started.evictionProtected !== true) {
      this.log("info", "the browser has not agreed to keep the data: asking the page to ask it");
      this.#post({ version: V, kind: "requestPersistence" });
    }
  }

  /**
   * Asks the server for its settings until the answer is definite (an HTTP
   * 200 with settings that fit, or a 404 for a client with no settings),
   * waiting longer after each answer that is not. While there is none, the
   * log says so in plain words.
   */
  async #readSettings(): Promise<{ readonly status: number; readonly body: string }> {
    for (let attempt = 1; ; attempt++) {
      let response: SettingsResponse;
      try {
        response = await this.edge.fetchClient();
      } catch (e) {
        response = { error: thrownText(e) };
      }
      const answer = readSettings(response);
      if (answer.definite && "status" in response) return response;
      const wait = retryDelayMs(attempt);
      const reason = answer.definite ? "" : answer.reason;
      this.log(
        "warning",
        `the server's settings for this client could not be read: ${reason}. No world opens ` +
          `and nothing connects until they are; asking again in ${Math.round(wait / 1000)} s`,
      );
      await new Promise<void>((done) => this.edge.loop.after(wait, done));
    }
  }

  /** Holds to the server's settings; the page's own idea of them is only compared. */
  #holdTo(
    response: { readonly status: number; readonly body: string },
    page: ClientMode | null,
  ): void {
    const answer = readSettings(response);
    if (!answer.definite) return;
    const settings = answer.settings;
    this.#settings = settings.mode === "single" ? settings : null;
    this.#client = settings.mode === "single" ? modeFromSettings(settings) : null;
    if (settings.mode === "single") {
      this.log(
        "info",
        `a client for one MUD: target ${settings.target}, world ${settings.world}` +
          (settings.skipPlugins.length === 0
            ? ""
            : `, plugins left out: ${settings.skipPlugins.join(", ")}`),
      );
    }
    if (!sameMode(this.#client, page)) {
      this.log(
        "warning",
        "the page was told other settings for this client than the server gave the engine: " +
          "the engine holds to the server's, and the page is told them",
      );
    }
  }

  /** What is degraded now (for tests and diagnostics). */
  degraded(): readonly Degradation[] {
    return this.#degraded;
  }

  // --- The store's state -------------------------------------------------------

  #persistenceResult(granted: boolean): void {
    this.#evictionProtected = granted;
    this.log(
      granted ? "info" : "warning",
      granted
        ? "the browser agreed to keep the data"
        : "the browser did not agree to keep the data: it may clear it when space runs short",
    );
    if (!this.#persistent) return;
    const others = this.#degraded.filter((d) => d !== "not-persistent");
    this.#degraded = granted ? others : [...others, "not-persistent"];
  }

  /**
   * Checks the store's level when something was written (or `now`, after a
   * write failed for want of room): at most one check at a time, and none
   * within `SPACE_CHECK_MS` of the last unless `now`. Tells the page when
   * the level changes.
   */
  #checkSpace(now = false): void {
    const storage = this.#storage;
    if (storage === null || this.#spaceCheck !== null || this.#level === "stopped") return;
    if (!now && (!this.#wrote || this.edge.clock.now() - this.#lastSpaceCheck < SPACE_CHECK_MS)) {
      return;
    }
    this.#wrote = false;
    this.#lastSpaceCheck = this.edge.clock.now();
    this.#spaceCheck = storage
      .usage()
      .then(
        (u) => {
          // storage stopped while this check was under way: that is what the page shows
          if (this.#level === "stopped") return;
          const used = u.browserUsage ?? u.storedBytes;
          const quota = u.browserQuota;
          let level = storageLevel(used, quota, this.#noSpace);
          // A failed write says the store is full until the figures say there
          // is room below the full mark again.
          if (this.#noSpace && storageLevel(used, quota, false) !== "full" && quota !== null) {
            this.#noSpace = false;
            level = storageLevel(used, quota, false);
          }
          if (level !== this.#level) {
            this.#level = level;
            this.log(level === "ok" ? "info" : "warning", `the store's level is ${level}`);
            this.#post({ version: V, kind: "storageSpace", used, quota, level });
          }
        },
        (e) => this.log("warning", `the store's usage could not be read: ${errorText(e)}`),
      )
      .finally(() => {
        this.#spaceCheck = null;
      });
  }

  /** The last thread number given: unique for this engine worker, across worlds. */
  #threadId = 0;

  /** A world's thread manager. Threads need shared memory, which a cross-origin isolated page gave. */
  #makeThreads(): ThreadManager {
    return new ThreadManager({
      shared:
        typeof SharedArrayBuffer === "function" &&
        (this.#stopSignal !== null || this.#answerWindow !== null),
      nextId: () => ++this.#threadId,
      start: (m) => this.#post(m),
      end: (id) => this.#post({ version: V, kind: "threadEnd", id }),
      wait: (i32, index, value, timeoutMs) => this.edge.wait(i32, index, value, timeoutMs),
      now: () => performance.now(),
      ...(this.#store === null ? {} : { storage: this.#store }),
      fault: (e) => this.log("error", `a thread's file call failed: ${thrownText(e)}`),
    });
  }

  async #loadHost(): Promise<VmHost> {
    const storage = this.#storage;
    const host = await this.edge.loadHost({
      ...(storage === null ? {} : { storage }),
      ...(this.#stopSignal === null ? {} : { stopSignal: this.#stopSignal }),
      onOutput: (state, line) => this.#print(state, line),
      onDeath: (report) => this.#died(report),
      onHandlerError: (e) => this.log("error", `a print handler failed: ${errorText(e)}`),
    });
    this.hosts.push(host);
    return host;
  }

  /** Lua's `print`: the line, without its line ending, as a note. */
  #print(_state: VmState, line: Uint8Array): void {
    const core = this.#world?.engine.core;
    if (core === undefined) return;
    let n = line.length;
    if (n > 0 && line[n - 1] === 0x0a) n--;
    core.note(text(line.subarray(0, n)), core.facts.noteStyle);
  }

  #died(report: VmDeathReport): void {
    this.log(
      "error",
      `the VM module died: ${JSON.stringify(report, (_k, v: unknown) =>
        v instanceof Uint8Array ? text(v) : v,
      )}`,
    );
  }

  // --- The page's state ------------------------------------------------------

  #pageState(page: PageState): void {
    const before = this.#page;
    this.#page = page;
    const world = this.#world;
    if (world === null) return;
    if ((before?.aliasesUtf8 === true) !== (page.aliasesUtf8 === true)) {
      // The page's alias setting changed: the aliases are compiled again by
      // it between tasks, never under a running script.
      const core = world.engine.core;
      core.submit({ kind: "page", run: () => core.aliasesUtf8Changed() });
    }
    const mirror = world.extras.mirror;
    if (page.scroll !== undefined) {
      mirror.frozen = page.scroll.frozen;
      const was = before?.scroll;
      // The page has scrolled since a script's `SetScroll`: its report holds.
      if (
        was === undefined ||
        was.top !== page.scroll.top ||
        was.atEnd !== page.scroll.atEnd ||
        was.frozen !== page.scroll.frozen
      )
        mirror.scrollSet = null;
    }
    // Only the output area's size needs a task of its own; the rest (the
    // scroll position, focus, the fonts) is read from `#page` when asked. A
    // scroll is a repaint of the output, which plugins hear of.
    world.extras.facts.page(before, page);
    const o = page.output;
    const b = before?.output;
    if (
      b !== undefined &&
      b.width === o.width &&
      b.height === o.height &&
      b.columns === o.columns &&
      b.rows === o.rows
    ) {
      this.#outputDrawn(world.extras);
      return;
    }
    const m = world.miniwin;
    const core = world.engine.core;
    // The output area's size in characters: the rows are the height the
    // window-size answer to the MUD carries, the columns set the wrap column
    // when the world wraps at the window's width; a change of either while
    // connected is sent to the MUD at once if it asked for window sizes.
    core.submit({
      kind: "page",
      run: () => {
        core.setWindowSize(page.output.columns, page.output.rows);
        m?.setOutputArea({ ...page.output });
        // A new size draws the view again.
        world.extras.drawn = "";
      },
    });
    world.extras.facts.resized(before, page);
  }

  /**
   * After a line typed or a link clicked has been processed, while the view
   * is paused: with the world's `unpause_on_send` on (the default), the view
   * runs on to the end, as MUSHclient's command window and output view do at
   * the end of sending; with it off, the view stays where the player is
   * reading.
   */
  #unpauseOnSend(): void {
    const world = this.#world;
    if (world === null || !world.extras.mirror.frozen) return;
    if (world.engine.core.model.options.getNumber("unpause_on_send") !== 1) return;
    world.extras.mirror.frozen = false;
    world.extras.mirror.scrollSet = null;
    this.#post({
      version: V,
      kind: "effect",
      effect: { effect: "outputView", action: { op: "pause", paused: false } },
    });
  }

  /**
   * MUSHclient's view arithmetic for the open world: the page's latest
   * report, the text rectangle, the output buffer and `pixel_offset`.
   */
  #viewFacts(extras: WorldExtras): ViewFacts | null {
    const engine = extras.engine;
    if (engine === null) return null;
    const core = engine.core;
    const count = core.buffer.count();
    return {
      page: this.#page,
      textRectangle:
        this.#world?.extras === extras
          ? (this.#world.miniwin?.surfaces.textRectangle ?? NO_TEXT_RECTANGLE)
          : NO_TEXT_RECTANGLE,
      lines: count,
      lastLineLength: core.buffer.line(count)?.text.length ?? 0,
      pixelOffset: core.model.options.getNumber("pixel_offset") ?? 0,
      scrollSet: extras.mirror.scrollSet,
    };
  }

  /**
   * `OnPluginDrawOutputWindow`, as `CMUSHView::OnDraw` sends it on every
   * repaint of the output. Here the page draws, so the engine calls it when
   * what a repaint would pass has changed: after a page report (at most one
   * a frame while the output scrolls) or a task that changed the scroll
   * position, and whenever lines are added while the view shows the end (a
   * view following the output is drawn again for each). One call waits its
   * turn at a time; it reads the facts as they are when it runs. Repaints
   * with nothing changed, which MUSHclient also makes (a miniwindow drawn
   * over the text), pass a plugin the same two numbers it last had.
   */
  #outputDrawn(extras: WorldExtras): void {
    if (extras.drawQueued || this.#world?.extras !== extras) return;
    const key = this.#drawKey(extras);
    if (key === null || key === extras.drawn) return;
    const core = extras.engine?.core;
    if (core === undefined) return;
    extras.drawQueued = true;
    core.submit({
      kind: "page",
      run: () => {
        extras.drawQueued = false;
        const v = this.#viewFacts(extras);
        const args = v === null ? null : drawArguments(v);
        const now = this.#drawKey(extras);
        if (args === null || now === null) return;
        extras.drawn = now;
        core.outputDrawn(args[0], args[1]);
        extras.facts.drawn();
      },
    });
  }

  #drawKey(extras: WorldExtras): string | null {
    const v = this.#viewFacts(extras);
    if (v === null) return null;
    const args = drawArguments(v);
    if (args === null) return null;
    const end = v.page?.scroll?.atEnd === true ? `:${v.lines}` : "";
    return `${args[0]},${args[1]}${end}`;
  }

  // --- Opening and closing a world ------------------------------------------

  async openWorld(file: Bytes): Promise<void> {
    const storage = this.#storage;
    if (storage === null) {
      this.log("warning", "a world cannot open before the engine is ready");
      return;
    }
    if (this.#world !== null) {
      this.log("warning", "a world is open already: close it first");
      this.#status();
      return;
    }
    const mode = this.#client;
    if (mode !== null) {
      const active = text(activeWorld(storage, mode, (why) => this.log("warning", why)).world);
      if (!sameStoreFile(storage, active, byteString(file))) {
        const reason = SINGLE_MODE.otherWorld(active, byteString(file));
        this.log("warning", reason);
        this.#worldStatus = { state: "failed", file, reason };
        this.#status();
        return;
      }
    }
    const path = INSTALL + byteString(file);
    this.#worldStatus = { state: "opening", file, progress: "loading the world and its plugins" };
    this.#status();
    let miniwin: MiniwinSession | null = null;
    const fontFailed = (path: ByteString): void =>
      this.log("warning", `the font file "${optionText(path)}" could not be loaded`);
    let databases: DatabaseFunctions | null = null;
    let engine: WorldEngine;
    const extras: WorldExtras = {
      threads: this.#makeThreads(),
      accelerators: new AcceleratorTable(() => this.#postAccelerators(extras)),
      notLoaded: new Map(),
      loadedFiles: new Set(),
      missing: new Map(),
      lastLoad: null,
      opening: true,
      worldWarnings: null,
      engine: null,
      mirror: new PageMirror(),
      sounds: new SoundBuffers(),
      drawn: "",
      drawQueued: false,
      fonts: new WorldFonts(),
      inputFont: new WorldInputFont(),
      menuItems: new FunctionMenuItems(),
      facts: new WorldFacts({
        core: () => extras.engine?.core ?? null,
        miniwin: () => (this.#world?.extras === extras ? this.#world.miniwin : null),
      }),
    };
    this.#extras = extras;
    // The alias setting as the world's aliases begin to be compiled; one
    // changed while the world loads is caught up once it is open.
    const aliasRule = this.#page?.aliasesUtf8 === true;
    try {
      engine = await startWorldEngine({
        loadHost: async () => {
          const spare = this.#spareHost;
          this.#spareHost = null;
          const host = spare !== null ? spare : await this.#loadHost();
          return this.#countMissing(host, extras);
        },
        onPluginLoad: (p, result) => this.#pluginLoaded(extras, p, result),
        watch: this.#misses,
        ...(mode === null
          ? {}
          : {
              skipPlugin: (p: string) => skipsPlugin(mode, storage, p),
              onPluginSkipped: (p: string, askedBy: string) =>
                this.log(
                  "info",
                  `the plugin ${p} was not loaded: this client is set to leave it out ` +
                    `(${askedBy} asked for it)`,
                ),
            }),
        storage,
        worldPath: path,
        logWriter: createLogWriter(storage),
        aliasesUtf8: () => this.#page?.aliasesUtf8 === true,
        clock: this.edge.clock,
        loop: this.edge.loop,
        output: this.#coreOutput,
        asker: this.#asker,
        threads: extras.threads,
        modules: this.edge.modules ?? PRODUCTION_MODULES,
        afterState: (host, state) => this.#luaNames.afterState(host, state),
        sessionRegistries: (parts) => {
          const asker = this.#asker;
          const core = parts.session.core;
          const files: MiniwinFiles = {
            read: (p) => {
              const f = storage.readFile(p);
              return f instanceof Uint8Array ? f : null;
            },
            write: (p, data) => {
              const failed = storage.writeFile(p, data);
              if (failed === undefined) return MiniwinError.eOK;
              // One of these means the browser refused the bytes or had no room for them.
              return failed.errno === ENOSPC || failed.errno === EIO
                ? MiniwinError.eLogFileBadWrite
                : MiniwinError.eCouldNotOpenFile;
            },
            installFolder: storage.installFolder,
            fullPath: (p) => {
              const full = storage.fullPath(p);
              return typeof full === "string" ? full : null;
            },
          };
          const glyphs = this.edge.glyphs();
          const scripts = parts.miniwinScripts;
          miniwin = new MiniwinSession({
            page: {
              surface: (change) => this.#post({ version: V, kind: "surface", change }),
              effect: (effect) => this.#post({ version: V, kind: "effect", effect }),
            },
            tasks: parts.session.core as unknown as { onTaskEnd(l: () => void): () => void },
            // A hotspot's callback runs as MUSHclient's does, as a hotspot callback (GetInfo 239).
            scripts: {
              ...scripts,
              call: (id, name, args) =>
                (core as CoreImpl).withActionSource(ACTION_SOURCE.HOTSPOT_CALLBACK, () =>
                  scripts.call(id, name, args),
                ),
            },
            fonts: storeFonts(storage),
            fontFailed,
            worldFonts: () =>
              ["output_font_name", "input_font_name"].map(
                (name) => core.model.options.getAlpha(name) ?? "",
              ),
            fontMissing: (name, fallback) =>
              this.log(
                "info",
                `your files have no font "${optionText(name)}", so miniwindows use ` +
                  `the fallback font "${fallback}"`,
              ),
            ...(asker === null
              ? {}
              : {
                  asker: {
                    ask: (request, plugin): MiniwinAskResult => {
                      const p = plugin === "" ? undefined : core.model.plugin(plugin);
                      return asker.ask(request, {
                        plugin: p === undefined ? null : { id: p.id, name: bytes(p.header.name) },
                      });
                    },
                  },
                }),
            files,
            decodeImage: (image, swapAlpha) =>
              parts.session.scripts.host?.decodeImage(image, swapAlpha) ?? {
                ok: false,
                code: MiniwinError.eUnableToLoadImage,
              },
            blendScaled: (blend) => parts.session.scripts.host?.blendScaled(blend) ?? false,
            blendPixels: (...args) => parts.session.scripts.host?.blendPixels(...args) ?? false,
            ...(glyphs === undefined ? {} : { glyphs }),
            now: () => this.edge.clock.now(),
            random: parts.session.random,
            onTextRectangle: () => (core as CoreImpl).textRectangleChanged(),
          });
          const surfaces = (miniwin as MiniwinSession).surfaces;
          parts.provideInfo(TEXT_RECTANGLE_SELECTORS, (n) => {
            const t = surfaces.textRectangle;
            const v =
              n === 272
                ? t.left
                : n === 273
                  ? t.top
                  : n === 274
                    ? t.right
                    : n === 275
                      ? t.bottom
                      : n === 276
                        ? t.borderOffset
                        : n === 277
                          ? t.borderWidth
                          : n === 278
                            ? t.outsideFillColour
                            : n === 279
                              ? t.outsideFillStyle
                              : t.borderColour;
            return v;
          });
          parts.providePage(() => pageFacts(this.#page, this.#viewFacts(extras) ?? undefined));
          parts.provideInfo(INFO_BAR_SELECTORS, (n) => infoBarInfo(n, this.#page));
          parts.provideInfo(PAGE_INFO_SELECTORS, (n) =>
            pageInfo(n, {
              page: this.#page,
              mirror: extras.mirror,
              actionSource: (core as CoreImpl).actionSource,
              textRectangle: surfaces.textRectangle,
            }),
          );
          parts.provideInfo(FACT_INFO_SELECTORS, (n) =>
            factInfo(n, { page: this.#page, facts: extras.facts }),
          );
          this.#watchImages(parts.session, extras);
          databases = createDatabaseFunctions();
          return [
            watchAddFont(miniwin.registry, storage, (path) => extras.fonts.added(path), fontFailed),
            createStorageRegistry({ storage }),
            databases.registry,
            ...this.#pageRegistries(extras, miniwin.engine),
          ];
        },
        log: (entry) => {
          if (entry.kind === "missing") this.log("warning", `${entry.name} is not built yet`);
          else if (entry.kind === "stubbed") {
            this.log("info", `${entry.name} is a stub: ${entry.reason}`);
          } else this.log("error", `${entry.name} failed inside: ${errorText(entry.error)}`);
        },
      });
    } catch (e) {
      extras.threads.endAll();
      if (this.#extras === extras) this.#extras = null;
      this.#worldStatus = { state: "failed", file, reason: `${thrownText(e)}.` };
      this.#status();
      return;
    }
    extras.engine = engine;
    watchFontOptions(engine.core.model.options, (name) => {
      extras.fonts.optionSet(name);
      extras.inputFont.optionSet(name);
    });
    const world: OpenWorld = { file, engine, miniwin, databases, extras };
    this.#world = world;
    this.#postAccelerators(extras);
    const core = engine.core;
    this.#lastOutputFont = "";
    this.#postOutputFont(engine);
    this.#wrapTold = null;
    this.#unseen.reset();
    this.#lastInputFont = "";
    this.#postInputFont(extras, engine);
    core.onTaskEnd(() => {
      if (core.buffer.count() !== this.#lastLineCount) this.#status();
      this.#checkSpace();
      if (this.#world?.engine === engine) this.#postOutputFont(engine);
      if (this.#world?.engine === engine) this.#postInputFont(extras, engine);
      if (this.#world?.engine === engine) this.#postWrap(engine);
      // Reading the count reads the focus too: the page having the focus
      // again clears it, as the world's view becoming active does.
      if (this.#world?.engine === engine) this.#unseen.update(core.facts.unseenLines);
      this.#postNoEcho();
      this.#outputDrawn(extras);
    });
    const page = this.#page;
    if (page !== null) {
      const m = miniwin as MiniwinSession | null;
      core.submit({
        kind: "page",
        run: () => {
          core.setWindowSize(page.output.columns, page.output.rows);
          m?.setOutputArea({ ...page.output });
        },
      });
    }
    if ((this.#page?.aliasesUtf8 === true) !== aliasRule) {
      core.submit({ kind: "page", run: () => core.aliasesUtf8Changed() });
    }
    core.submit({ kind: "start" });
    core.submit({
      kind: "page",
      run: () => {
        extras.opening = false;
        // Every macro that sends something is saved, MUSHclient's defaults included.
        engine.loader.setMacros(
          macroDescriptions(macroTable(engine.loader.worldDescription.macros)),
        );
        // So is every keypad key, as MUSHclient writes all thirty.
        engine.loader.setKeypad(keypadTable(engine.loader.worldDescription.keypad));
        this.#worldFileWarnings(engine, path, extras);
        const name = core.model.options.getAlpha("name") ?? "";
        this.#worldStatus = {
          state: "open",
          file,
          name: byteArray(name),
          encoding: core.model.options.getNumber("utf_8") === 1 ? "utf-8" : "windows-1252",
        };
        this.#status();
        this.#postLog(core.logOpen, core.logName);
        this.#postWrap(engine);
      },
    });
  }

  /**
   * The world functions whose effect is the page's: `SetClipboard`, the
   * accelerators, the output view, the input line and sound.
   */
  #pageRegistries(extras: WorldExtras, miniwin: Miniwindows): WorldRegistry[] {
    const effect = (e: Effect): void => this.#post({ version: V, kind: "effect", effect: e });
    const windows = createWindowRegistry({
      facts: extras.facts,
      places: extras.facts.places,
      page: () => this.#page,
      post: effect,
    });
    const frameBackground = windows.functions["world.SetFrameBackgroundColour"];
    return [
      createClipboardRegistry((t) => effect({ effect: "clipboard", text: bytes(t) })),
      createOutputFontRegistry((font) => extras.fonts.setByScript(font)),
      createInputFontRegistry((font) => extras.inputFont.setByScript(font)),
      createFunctionMenuRegistry(extras.menuItems),
      createAcceleratorRegistry(extras.accelerators),
      createTitleRegistry({ titles: extras.facts.titles, post: effect }),
      windows,
      createPageViewRegistry({
        mirror: extras.mirror,
        post: effect,
        scroll: () => {
          const v = this.#viewFacts(extras);
          const highest = v === null ? null : highestScroll(v);
          return v === null || highest === null ? null : { position: scrollPosition(v), highest };
        },
      }),
      createCommandWindowRegistry({
        mirror: extras.mirror,
        post: effect,
        later: (command, session) => this.#menuCommand(command, session.core as CoreImpl, extras),
        frame: () => this.#page?.frame ?? null,
      }),
      createCommandWrapRegistry({
        mirror: extras.mirror,
        inputFont: () => this.#inputFontPixels(),
        boxWidth: () => this.#page?.inputWidth ?? null,
        miniwin,
      }),
      createInfoBarRegistry({
        bar: this.#infoBar,
        post: effect,
        later: (run) => this.edge.loop.post(run),
      }),
      createNotepadRegistry({
        book: this.#notepads,
        world: () => this.#notepads.worldOf(extras),
      }),
      createUtilsPageRegistry({
        book: this.#notepads,
        menuFont: this.#menuFont,
        post: effect,
        // utils.setbackgroundcolour is SetFrameBackgroundColour under another name.
        setFrameBackground:
          frameBackground !== undefined && frameBackground.status === "done"
            ? frameBackground.implementation
            : () => undefined,
      }),
      createSoundRegistry({
        buffers: extras.sounds,
        post: (sound) => this.#post({ version: V, kind: "sound", sound }),
      }),
    ];
  }

  /**
   * `DoCommand` with one of the engine's own commands: carried out after the
   * script's task, as MUSHclient posts the command to its frame.
   */
  #menuCommand(command: EngineMenuCommand, core: CoreImpl, extras: WorldExtras): void {
    core.submit({
      kind: "page",
      run: () => {
        switch (command) {
          case "Connect":
            core.connect();
            return;
          case "Disconnect":
            core.disconnect();
            return;
          case "ClearOutput":
            core.deleteOutput();
            return;
          case "Save":
            core.saveWorld();
            return;
          case "DiscardQueuedCommands":
            core.discardQueue();
            return;
          case "StopSoundPlaying":
            extras.sounds.releaseAll();
            this.#post({ version: V, kind: "sound", sound: { op: "cancel" } });
            return;
          case "InfoBar":
          case "NotesWorkArea":
          case "WrapOutput":
          case "NoCommandEcho":
            this.#pageCommand(command);
            return;
        }
      },
    });
  }

  /**
   * The output images the world's scripts set, sent to the page as they
   * change, both layers at once when the world opens.
   */
  #watchImages(session: WorldEngine["session"], extras: WorldExtras): void {
    let last: OutputImages | null = null;
    const send = (images: OutputImages): void => {
      if (this.#world !== null && this.#world.extras !== extras) return;
      for (const layer of changedLayers(last, images)) {
        this.#post({ version: V, kind: "effect", effect: outputImageEffect(layer, images[layer]) });
      }
      last = images;
    };
    watchOutputImages(session, send);
    send(outputImages(session));
  }

  // --- The input line and the output's selection, as the page reports them --------

  #commandLine(m: CommandLineMessage): void {
    const world = this.#world;
    const mirror = world?.extras.mirror;
    if (world === null || mirror === undefined) return;
    const text = mirror.commandText;
    const sel = mirror.commandSelection;
    mirror.commandFocused = m.focused === true;
    if (world.engine.core.facts.noEcho && m.shown !== true) {
      // Echo is off and the page hides the typing: the line holds a password,
      // which is kept nowhere. A line the player sees (`shown`) is read as
      // any line is, as MUSHclient's command window is.
      mirror.commandText = "";
      mirror.commandSelection = { start: 0, end: 0, backward: false };
    } else {
      mirror.commandText = byteString(m.text);
      mirror.commandSelection = {
        start: m.selectionStart,
        end: m.selectionEnd,
        backward: m.backward === true && m.selectionStart !== m.selectionEnd,
      };
    }
    if (m.history !== undefined) mirror.history = m.history.map(byteString);
    world.extras.facts.commandLine(mirror.commandText);
    // A key moved the caret or changed the selection and left the text as it
    // was, while a script's width is in force (`CSendView::WindowProc`).
    const now = mirror.commandSelection;
    if (
      m.keyed === true &&
      mirror.commandWidth > 0 &&
      mirror.commandText === text &&
      (now.start !== sel.start || now.end !== sel.end || caretOf(now) !== caretOf(sel))
    ) {
      world.extras.facts.commandSelectionChanged();
    }
  }

  /** The input line's font in whole pixels, as the page measured it. Null before it has. */
  #inputFontPixels(): { lineHeight: number; charWidth: number } | null {
    const f = this.#page?.inputFont;
    if (f === undefined) return null;
    return { lineHeight: Math.round(f.lineHeight), charWidth: Math.round(f.charWidth) };
  }

  #selection(selection: SelectionMessage["selection"]): void {
    const world = this.#world;
    if (world === null) return;
    const mirror = world.extras.mirror;
    world.extras.facts.selection(selection);
    if (selection === null) {
      mirror.selection = null;
      return;
    }
    const buffer = world.engine.core.buffer;
    const start = physicalPoint(buffer, selection.start);
    const end = physicalPoint(buffer, selection.end);
    mirror.selection =
      start === null || end === null
        ? null
        : {
            startLine: start.line,
            startColumn: start.column,
            endLine: end.line,
            endColumn: end.column,
          };
  }

  // --- Missing world functions, by whose script called them -------------------

  /**
   * Counts the calls of missing world functions by the owner of the calling
   * state. The binding counts them by name only; the worker sees every call
   * pass through the VM's dispatch (its own host, as loaded), and a missing
   * function is the one whose call ends in the binding's "not implemented"
   * error. Nothing else about the call changes.
   */
  #countMissing(host: VmHost, extras: WorldExtras): VmHost {
    const h = host as unknown as { attachWorld?: (spec: WorldBindingSpec) => unknown };
    const attach = h.attachWorld;
    if (typeof attach !== "function") return host;
    h.attachWorld = (spec: WorldBindingSpec) =>
      attach.call(host, {
        ...spec,
        dispatch: (index, state, args, count) => {
          const r = spec.dispatch(index, state, args, count);
          if (
            r !== null &&
            typeof r === "object" &&
            !(r instanceof Uint8Array) &&
            !Array.isArray(r) &&
            (r as { kind?: unknown }).kind === "raise"
          ) {
            const message = (r as { message: unknown }).message;
            const t = typeof message === "string" ? message : text(message as Uint8Array);
            if (t.endsWith(MISSING_SUFFIX)) {
              this.#missingCall(extras, state.owner, t.slice(0, -MISSING_SUFFIX.length));
            }
          }
          return r;
        },
      });
    return host;
  }

  #missingCall(extras: WorldExtras, label: string, fn: string): void {
    const owner = ownerOfLabel(label);
    const key = owner === null ? "" : owner.toLowerCase();
    let entry = extras.missing.get(key);
    if (entry === undefined) {
      const p = owner === null ? undefined : extras.engine?.core.model.plugin(owner);
      entry = { owner, name: p?.header.name ?? "", calls: new Map() };
      extras.missing.set(key, entry);
    } else if (entry.name === "" && owner !== null) {
      entry.name = extras.engine?.core.model.plugin(owner)?.header.name ?? "";
    }
    entry.calls.set(fn, (entry.calls.get(fn) ?? 0) + 1);
  }

  // --- Plugin loads -------------------------------------------------------------

  /**
   * Every plugin load the loader finishes: what MUSHclient writes in the
   * output about it, the report kept for the request that asked for the load,
   * and, for the world's own plugins, what did not load.
   *
   * MUSHclient writes, for each warning and then the failure,
   * `[WARNING] <file>` in orange-red and `Line <n>: <message> (<type>)` in
   * burlywood (`LoadError`, xml_load_world.cpp), always in the output. A
   * Lua error in the plugin's script is instead `LuaError`'s (lua_scripting.cpp):
   * "Compile error" or "Run-time error", "Plugin: <name> (called from
   * world: <world>)", "Immediate execution" and the message, in orange-red,
   * when the world sends script errors to the output, else its script-error
   * dialog (a `scriptError` notice here). Missing script routines are its
   * own dialog in MUSHclient; here they are in the report only. MUSHclient
   * writes each as it happens; here they follow the load.
   */
  #pluginLoaded(extras: WorldExtras, path: string, result: PluginLoadResult): void {
    const loaded = items.loadReport(path, result);
    // The files its script asked for and did not get, for a plugin that did not load.
    const missing = this.#misses.take(path);
    const report = missing === null || result.code === 0 ? loaded : { ...loaded, missing };
    if (report.missing !== undefined) {
      for (const line of missingLines(path, report.missing)) this.log("warning", line);
    }
    extras.lastLoad = report;
    const key = path.toLowerCase();
    if (result.code === 0) {
      extras.notLoaded.delete(key);
      extras.loadedFiles.add(key);
    } else if (extras.opening || extras.loadedFiles.has(key)) {
      // A file that failed once already as the world opened (a plugin's
      // script loading it again) keeps one entry and one notice.
      const told = extras.opening && extras.notLoaded.has(key);
      extras.notLoaded.set(key, report);
      if (extras.opening && !told) {
        this.#post({ version: V, kind: "notify", notice: { notice: "pluginNotLoaded", report } });
      }
    }
    const engine = extras.engine;
    if (engine === null) return;
    const core = engine.core;
    const style = (fore: number): NoteStyle => ({ fore, back: BLACK, flags: 0 });
    const loadError = (m: { file: string; line: number; type: string; message: string }) => {
      core.note(`[WARNING] ${m.file}`, style(ORANGE_RED));
      core.note(`Line ${String(m.line).padStart(4)}: ${m.message} (${m.type})`, style(BURLYWOOD));
    };
    for (const w of result.warnings) {
      if (w.code === "entry-point") continue;
      if (w.code === "script-error") this.#luaError(engine, path, w.message);
      else loadError(w);
    }
    const failure = result.failure;
    const listed =
      failure !== null &&
      result.warnings.some(
        (w) => w.file === failure.file && w.line === failure.line && w.message === failure.message,
      );
    if (result.code !== 0 && failure !== null && !listed) loadError(failure);
    if (result.code !== 0) {
      const f = result.failure;
      this.log(
        "warning",
        `the plugin ${path} did not load${
          f === null ? "" : `: ${f.file} line ${f.line}: ${f.message} (${f.type})`
        }`,
      );
    }
  }

  /**
   * The world file's own warnings as it opened (a trigger or alias skipped
   * because its pattern does not compile, an attribute or tag not used,
   * ...). The loader that opened the world keeps them to itself, so the file
   * is read again here, with the same pattern compiler and no scripts, and
   * the warnings that belong to its plugins are left out (they are reported
   * with each plugin's load). MUSHclient shows them in a message box as the
   * world opens: here a `worldWarnings` notice, and the plugins tab lists
   * them with the plugins that did not load.
   */
  #worldFileWarnings(engine: WorldEngine, path: string, extras: WorldExtras): void {
    const storage = engine.session.storage;
    const host = engine.host();
    if (storage === null || host === null) return;
    const regex = regexOf(host);
    const core = engine.core;
    const read = loadWorld(path, {
      readFile: (p) => {
        const f = storage.readFile(p);
        return f instanceof Uint8Array ? f : null;
      },
      dirs: engine.session.dirs,
      newWorldId: () => core.model.worldId,
      utf8: core.model.options.getNumber("utf_8") === 1,
      compilePattern: (pattern, options) => {
        const r = regex.compile(pattern, options);
        if (r.kind === "ok") {
          regex.free(r.regex);
          return { kind: "ok" };
        }
        return { kind: "error", message: r.message, offset: r.offset };
      },
    });
    const ofPlugins = new Set(
      read.pluginLoads.flatMap((l) => [
        ...l.result.warnings,
        ...(l.result.failure === null ? [] : [l.result.failure]),
      ]),
    );
    const own = read.warnings.filter((w) => !ofPlugins.has(w));
    if (own.length === 0) return;
    const report = items.loadReport(path, { code: 0, failure: null, warnings: own });
    extras.worldWarnings = report;
    this.log("warning", `the world file gave ${own.length} warning(s) as it opened`);
    this.#post({ version: V, kind: "notify", notice: { notice: "worldWarnings", report } });
  }

  /** `LuaError` for a plugin whose script failed as it loaded. */
  #luaError(engine: WorldEngine, path: string, message: string): void {
    const core = engine.core;
    const options = core.model.options;
    const world = options.getAlpha("name") ?? "";
    // The plugin is gone by now: its name and id are read from its file again.
    const read = readPluginFile(path, {
      readFile: (p) => {
        const f = engine.session.storage?.readFile(p);
        return f instanceof Uint8Array ? f : null;
      },
      worldId: core.model.worldId,
    });
    const header = read.plugin?.header;
    const name = header?.name ?? path;
    const event = isCompileError(message) ? "Compile error" : "Run-time error";
    const raisedBy = `Plugin: ${name} (called from world: ${world})`;
    if (options.getNumber("script_errors_to_output_window") === 1) {
      for (const line of [event, raisedBy, "Immediate execution", message]) {
        core.note(line, { fore: ORANGE_RED, back: BLACK, flags: 0 });
      }
      return;
    }
    this.#post({
      version: V,
      kind: "notify",
      notice: {
        notice: "scriptError",
        source: {
          plugin: header === undefined ? null : { id: header.id, name: bytes(header.name) },
          item: { type: "script", name: bytes(`Plugin: ${name}`) },
        },
        message: bytes(message),
        traceback: null,
      },
    });
  }

  // --- Accelerators ----------------------------------------------------------------

  /** The output font last told to the page, as a key; "" before the first. */
  #lastOutputFont = "";

  /**
   * Tells the page the world's output font and its offset from the left edge
   * when they differ from what it was last told: when the world opens, and
   * after any task in which a script changed one of the options.
   */
  #postOutputFont(engine: WorldEngine): void {
    const extras = this.#world?.engine === engine ? this.#world.extras : null;
    const effect = (extras?.fonts ?? new WorldFonts()).effect(engine.core.model.options);
    const key = JSON.stringify([
      byteString(effect.name),
      effect.points,
      effect.weight,
      effect.pixelOffset,
      effect.lineSpacing,
    ]);
    if (key === this.#lastOutputFont) return;
    this.#lastOutputFont = key;
    this.#post({ version: V, kind: "effect", effect });
  }

  /** The input font last told to the page, as a key; "" before the first. */
  #lastInputFont = "";

  /** Tells the page the input line's font when it differs from what it was last told. */
  #postInputFont(extras: WorldExtras, engine: WorldEngine): void {
    const effect = extras.inputFont.effect(engine.core.model.options);
    const key = inputFontKey(effect);
    if (key === this.#lastInputFont) return;
    this.#lastInputFont = key;
    this.#post({ version: V, kind: "effect", effect });
  }

  /**
   * The page lacks the world's output font, or its input font: the font
   * file the world has for it, or the file of the family a miniwindow gets
   * for that name, once per family and style (worker-fonts.ts). The page logs
   * which file it uses, or why none can be. The log says here when the file
   * is a fallback.
   */
  #fontWanted(m: FontWantedMessage): void {
    const world = this.#world;
    const storage = this.#storage;
    if (world === null || storage === null) return;
    const fonts = world.extras.fonts;
    const options = world.engine.core.model.options;
    const output = byteString(fonts.effect(options).name);
    const input = byteString(world.extras.inputFont.effect(options).name);
    const family = byteString(m.family);
    const current = family.trim().toLowerCase() === input.trim().toLowerCase() ? input : output;
    let fallback = "";
    const answer = fonts.answer(storage, current, family, m.bold, m.italic, (name) => {
      fallback = world.miniwin?.engine.fixedPitchFamily(name) ?? name;
      return fallback;
    });
    if (answer === null) return;
    if (fallback !== "" && answer.kind === "file") {
      this.log(
        "info",
        `your files have no font "${optionText(family)}", so the fallback font "${fallback}" ` +
          `is used from ${optionText(byteString(answer.path))}`,
      );
    }
    this.#post({
      version: V,
      kind: "fontFile",
      family: m.family,
      bold: m.bold,
      italic: m.italic,
      answer,
    });
  }

  #postAccelerators(extras: WorldExtras | null): void {
    if (extras !== null && this.#world !== null && this.#world.extras !== extras) return;
    const bound = extras?.accelerators.bound() ?? [];
    this.#post({
      version: V,
      kind: "effect",
      effect: {
        effect: "accelerators",
        accelerators: bound.map((b) => ({
          key: b.key,
          send: bytes(b.send),
          sendTo: b.sendTo,
          plugin: b.plugin,
        })),
      },
    });
  }

  /** The player pressed a bound key: what it is bound to, as a task. */
  #accelerator(key: string): void {
    const world = this.#world;
    if (world === null) return;
    const core = world.engine.core;
    core.submit({
      kind: "page",
      run: () => {
        const b = world.extras.accelerators.find(key);
        if (b === undefined) {
          this.log("info", `the key ${key} is not bound`);
          return;
        }
        core.withActionSource(ACTION_SOURCE.USER_ACCELERATOR, () =>
          this.#runBinding(world.engine, b),
        );
      },
    });
  }

  /**
   * `OnAcceleratorCommand` (sendvw.cpp): send-to execute is the command
   * typed, as MUSHclient sends it (not kept in the history). Anything else
   * is sent where the binding says with its plugin as the current plugin,
   * omitted from the output and the log; a binding whose plugin has gone
   * does nothing.
   */
  #runBinding(engine: WorldEngine, b: Binding): void {
    const core = engine.core;
    if (b.sendTo === SEND_TO_EXECUTE) {
      core.execute(b.send);
      return;
    }
    if (b.plugin !== null && core.model.plugin(b.plugin) === undefined) return;
    const text = b.send;
    core.runAs(b.plugin, () => {
      switch (b.sendTo) {
        case SEND_TO.WORLD:
          core.sendSpecial(text, false, false, false, false);
          break;
        case SEND_TO.COMMAND:
          this.#coreOutput.commandBox(text);
          break;
        case SEND_TO.OUTPUT:
          core.note(text, core.facts.noteStyle);
          break;
        case SEND_TO.STATUS: {
          const end = text.indexOf("\r\n");
          this.#coreOutput.statusLine(end < 0 ? text : text.slice(0, end));
          break;
        }
        case SEND_TO.NOTEPAD:
        case SEND_TO.APPEND_TO_NOTEPAD:
        case SEND_TO.REPLACE_NOTEPAD:
          this.#coreOutput.notepad(
            b.sendTo === SEND_TO.NOTEPAD
              ? "new"
              : b.sendTo === SEND_TO.APPEND_TO_NOTEPAD
                ? "append"
                : "replace",
            `Accelerator: ${b.key}`,
            text + "\r\n",
          );
          break;
        case SEND_TO.COMMAND_QUEUE:
          core.sendSpecial(text, false, true, false, false);
          break;
        case SEND_TO.LOG_FILE:
          core.writeLog(text);
          break;
        case SEND_TO.VARIABLE: // a variable with no name, as MUSHclient sets it
          core.model.owner(b.plugin)?.variables.set("", text);
          break;
        case SEND_TO.SPEEDWALK: {
          const walk = core.evaluateSpeedwalk(text);
          if (walk.startsWith("*")) {
            core.note(walk.slice(1), { fore: 0xffffff, back: 0x0000ff, flags: 0 });
          } else if (walk !== "") core.sendSpecial(walk, false, true, false, false);
          break;
        }
        case SEND_TO.SCRIPT:
        case SEND_TO.SCRIPT_AFTER_OMIT:
          this.#runScript(engine, b);
          break;
        case SEND_TO.IMMEDIATE:
          core.sendSpecial(text, false, false, false, false);
          break;
      }
    });
  }

  /** A binding's text run as script for its owner, its error told as a script's error is. */
  #runScript(engine: WorldEngine, b: Binding): void {
    const core = engine.core;
    const outcome = engine.scripts.run(b.plugin, b.send, `Accelerator: ${b.key}`);
    if (outcome.kind === "died") {
      // The core starts its recovery when a call finds the module dead.
      core.callFunction(b.plugin, "", []);
      return;
    }
    if (outcome.kind !== "error") return;
    const p = b.plugin === null ? undefined : core.model.plugin(b.plugin);
    this.#post({
      version: V,
      kind: "notify",
      notice: {
        notice: "scriptError",
        source: {
          plugin: p === undefined ? null : { id: p.id, name: bytes(p.header.name) },
          item: { type: "script", name: bytes(`Accelerator: ${b.key}`) },
        },
        message: bytes(outcome.message),
        traceback: outcome.traceback === null ? null : bytes(outcome.traceback),
      },
    });
    const options = core.model.options;
    if (options.getNumber("script_errors_to_output_window") === 1) {
      const world = options.getAlpha("name") ?? "";
      const raisedBy =
        p === undefined
          ? `World: ${world}`
          : `Plugin: ${p.header.name} (called from world: ${world})`;
      for (const line of ["Run-time error", raisedBy, "Immediate execution", outcome.message]) {
        core.note(line, { fore: ORANGE_RED, back: BLACK, flags: 0 });
      }
    }
  }

  closeWorld(): void {
    const world = this.#world;
    if (world === null) return;
    const core = world.engine.core;
    // A closed core runs no further task, so what follows the close is done
    // when the close task ends: the task just before it marks the place.
    let stage: "queued" | "marked" | "closing" = "queued";
    const off = core.onTaskEnd(() => {
      if (stage === "marked") {
        stage = "closing";
        return;
      }
      if (stage !== "closing") return;
      off();
      world.extras.threads.endAll();
      world.miniwin?.dispose();
      world.databases?.closeAll();
      if (this.#world === world) this.#world = null;
      if (this.#extras === world.extras) this.#extras = null;
      this.#postAccelerators(null);
      this.#unseen.clear();
      this.#worldStatus = { state: "none" };
      this.#status();
      // Requests that arrived after the close was asked for were queued
      // behind it and never ran: answer them without a world.
      for (const m of [...this.#pending.values()]) this.#answer(m, null);
    });
    core.submit({ kind: "page", run: () => void (stage = "marked") });
    core.submit({ kind: "close" });
  }

  // --- The core's output -----------------------------------------------------

  readonly #coreOutput: CoreOutput = {
    lines: (changes: readonly LineChange[]) => {
      if (changes.length > 0) this.#post({ version: V, kind: "lines", changes: [...changes] });
    },
    notify: (notice: Notice) => {
      this.#post({ version: V, kind: "notify", notice });
    },
    sendToMud: (data: Uint8Array) => {
      const wire = this.#wire;
      if (wire === null || wire.state !== "connected") return false;
      return wire.send(data);
    },
    connect: () => this.#connect(),
    disconnect: () => {
      const wire = this.#wire;
      if (wire === null) return;
      this.#closedByCore = true;
      wire.close();
    },
    commandBox: (t) => this.log("info", `command box: ${t}`),
    statusLine: (t) => {
      const mirror = this.#extras?.mirror;
      if (mirror !== undefined) mirror.statusText = t;
      this.#post({ version: V, kind: "effect", effect: { effect: "statusText", text: bytes(t) } });
    },
    // Send-to 4, 5 and 7 and packet debugging, into the open world's notepads.
    notepad: (mode, title, t) => {
      const extras = this.#extras;
      const options = extras?.engine?.core.model.options;
      if (extras === null || options === undefined) return;
      const world = this.#notepads.worldOf(extras);
      notepadFromCore(this.#notepads, world, worldLook(options), mode, title, t);
    },
    // A trigger's sound: played as `Sound` plays a file, outside the ten buffers.
    sound: (file) => {
      const extras = this.#extras;
      if (extras === null) return;
      const played = playSoundFile(
        {
          buffers: extras.sounds,
          post: (sound) => this.#post({ version: V, kind: "sound", sound }),
        },
        this.#storage,
        file,
      );
      if (!played) {
        this.log("warning", `the sound ${file} could not be played: there is no such file`);
      }
    },
    moduleDied: (running, description) => {
      this.#restarting = true;
      this.#post({ version: V, kind: "engineRestarting", running, description });
      for (const m of [...this.#pending.values()]) {
        this.#reply({
          version: V,
          kind: "reply",
          id: m.id,
          op: m.request.op,
          outcome: "restarted",
        });
      }
    },
    moduleRestored: (disabled, lastSaved) => {
      this.#restarting = false;
      this.#post({ version: V, kind: "engineRestarted", disabled, lastSaved });
    },
    forgetCommand: (text) => this.#forgetCommand(text),
    echoChanged: (off) => this.#echoChanged(off),
    logChanged: (open, name) => this.#postLog(open, name),
  };

  /**
   * The log file opened or closed: the page is told at once, with the file
   * in full as the store names it (as it was when the log opened, should a
   * script change folder since).
   */
  #postLog(open: boolean, name: ByteString): void {
    const kept = this.#logPath;
    let path = name;
    if (!open && kept !== null && kept.name === name) path = kept.full;
    else if (name !== "" && this.#storage !== null) {
      const full = this.#storage.fullPath(name);
      if (!isError(full)) path = full;
    }
    if (open) this.#logPath = { name, full: path };
    this.#post({
      version: V,
      kind: "effect",
      effect: { effect: "logFile", open, path: bytes(path) },
    });
  }

  /** The open log's name and the full path it was resolved to when it opened. */
  #logPath: { readonly name: ByteString; readonly full: ByteString } | null = null;

  /** The open world's unseen lines as the page is told them, at most four times a second. */
  readonly #unseen: UnseenLinesTeller;

  /** The world's `wrap` option as the page was last told it; null when a world has just opened. */
  #wrapTold: boolean | null = null;

  /** Tells the page the world's `wrap` option when it differs from what it was last told. */
  #postWrap(engine: WorldEngine): void {
    const on = engine.core.model.options.on("wrap");
    if (on === this.#wrapTold) return;
    this.#wrapTold = on;
    this.#post({ version: V, kind: "effect", effect: { effect: "wrapOutput", on } });
  }

  /**
   * The core took a typed line as secret that the page had not marked (the
   * MUD turned echo off before the page heard): the page is told at once to
   * forget its most recent typed line, without the text, and the engine's
   * copy of the page's history and input line drop it.
   */
  #forgetCommand(text: ByteString): void {
    const mirror = this.#extras?.mirror;
    if (mirror !== undefined) {
      mirror.history = mirror.history.filter((h) => h !== text);
      if (mirror.commandText === text) mirror.commandText = "";
    }
    this.#post({ version: V, kind: "effect", effect: { effect: "forgetCommand" } });
  }

  /**
   * The MUD turned echo off: the page is told now rather than when the task
   * ends, so that it masks its line as early as it can, and what the page
   * reported of its line before is dropped (it may be the start of the
   * password). Echo coming back on is told when the task ends, as before.
   */
  #echoChanged(off: boolean): void {
    if (!off) return;
    const mirror = this.#extras?.mirror;
    if (mirror !== undefined) {
      mirror.commandText = "";
      mirror.commandSelection = { start: 0, end: 0, backward: false };
    }
    this.#postNoEcho();
  }

  // --- The wire --------------------------------------------------------------

  #connect(): void {
    const world = this.#world;
    if (world === null) return;
    const core = world.engine.core;
    // A client for one MUD connects to it; otherwise a target chosen in
    // WebMUSH for the world, else its site.
    const chosen = core.model.owner(null)?.variables.get(TARGET_VARIABLE) ?? "";
    const target =
      this.#client !== null
        ? this.#client.target
        : chosen !== ""
          ? chosen
          : (core.model.options.getAlpha("site") ?? "");
    this.#closedByCore = false;
    let wire: Wire;
    try {
      wire = this.edge.connector(this.#servedFrom).open(target, {
        connected: (address) => {
          if (this.#wire !== wire) return;
          this.#connection = { state: "connected", since: this.edge.clock.now() };
          this.#status();
          core.submit({ kind: "connected", address });
        },
        data: (data) => {
          if (this.#wire === wire) core.submit({ kind: "data", bytes: data });
        },
        closed: (outcome) => {
          if (this.#wire !== wire) return;
          this.#wire = null;
          this.#connection = {
            state: "closed",
            reason: closeReason(outcome),
            at: this.edge.clock.now(),
          };
          this.#status();
          if (!this.#closedByCore) core.submit({ kind: "disconnected" });
          this.#closedByCore = false;
        },
      });
    } catch (e) {
      this.log("error", `the world's site "${target}" is not a target name: ${errorText(e)}`);
      this.#connection = {
        state: "closed",
        reason: { kind: "connection-lost", code: 0 },
        at: this.edge.clock.now(),
      };
      this.#status();
      core.submit({ kind: "disconnected" });
      return;
    }
    this.#wire = wire;
    this.#connection = { state: "connecting" };
    this.#status();
  }

  // --- Requests --------------------------------------------------------------

  #reply(reply: Reply): void {
    this.#answering.delete(reply.id);
    if (!this.#pending.delete(reply.id)) return;
    this.#post(reply);
  }

  #request(m: RequestMessage): void {
    this.#pending.set(m.id, m);
    const world = this.#world;
    if (world === null || this.#restarting) {
      // Without a world only the store and the counts can answer; while
      // restarting, the reply waits (and is "restarted" if the death
      // happened after it arrived).
      if (world === null) this.#answer(m, null);
      return;
    }
    world.engine.core.submit({ kind: "page", run: () => this.#answer(m, world.engine) });
  }

  #answer(m: RequestMessage, engine: WorldEngine | null): void {
    if (!this.#pending.has(m.id) || this.#answering.has(m.id)) return;
    this.#answering.add(m.id);
    const r = m.request;
    const ok = <K extends RequestOp>(op: K, result: RequestTypes[K]["result"]): void =>
      this.#reply({ version: V, kind: "reply", id: m.id, op, outcome: "ok", result } as Reply);
    const error = (code: RequestError["code"], message: string, detail?: string): void =>
      this.#reply({
        version: V,
        kind: "reply",
        id: m.id,
        op: r.op,
        outcome: "error",
        error: { code, message, ...(detail === undefined ? {} : { detail }) },
      });
    /** Replies with an answer from worker-requests.ts. */
    const give = <K extends RequestOp>(
      op: K,
      answer: items.Answer<RequestTypes[K]["result"]>,
    ): void => {
      if ("ok" in answer) return ok(op, answer.ok);
      // The whole error: a plugin's load report and a pattern's PCRE message travel with it.
      this.#reply({
        version: V,
        kind: "reply",
        id: m.id,
        op: r.op,
        outcome: "error",
        error: answer.error,
      });
    };
    /** Replies when a promise settles; a store error or a throw is `failed`. */
    const later = <K extends RequestOp, T>(
      op: K,
      work: Promise<T | StorageError>,
      done: (value: T) => RequestTypes[K]["result"],
    ): void => {
      work.then(
        (v) => {
          if (!isError(v)) return ok(op, done(v));
          error(storeCode(v), plainReason(v), this.#logStoreError(op, v));
        },
        (e) => error("failed", internalFailure(e)),
      );
    };

    // A store open only to be copied out answers three requests and no other.
    const exportOnly = this.#exportOnly;
    if (exportOnly !== null) {
      switch (r.op) {
        case "listFiles":
          return later("listFiles", listExportOnly(exportOnly), (files) => ({
            // nothing is known there of the client's files, so nothing is locked
            files: files.map((f) => ({
              path: byteArray(f.path),
              size: f.size,
              modifiedMs: f.modifiedMs,
              layer: f.layer,
              state: f.state,
            })),
          }));
        case "exportEverything":
          return later("exportEverything", exportEverything(exportOnly), (x) => {
            this.log(
              x.notExported.length === 0 ? "info" : "warning",
              `exported ${x.files} files of a store open only to be copied out` +
                (x.notExported.length === 0
                  ? ", none left out"
                  : `; ${x.notExported.length} left out: ` +
                    x.notExported.map((n) => `${n.path} (${n.reason})`).join("; ")),
            );
            if (x.notCarried.length > 0 || x.marks > 0) {
              this.log(
                "info",
                `not carried by the zip: ${x.marks} deletion marks over preloaded files` +
                  (x.notCarried.length === 0
                    ? ""
                    : `; ${x.notCarried.map((n) => `${n.path} (${n.reason})`).join("; ")}`),
              );
            }
            if (x.notLatest.length > 0) {
              this.log(
                "warning",
                `read without a handle, so perhaps not the latest: ` +
                  x.notLatest.map((n) => n.path).join("; "),
              );
            }
            const named = (n: { readonly path: string; readonly reason: string }) => ({
              path: byteArray(n.path),
              reason: n.reason,
            });
            return {
              zip: x.zip,
              files: x.files,
              notExported: x.notExported.map(named),
              notLatest: x.notLatest.map(named),
              notCarried: x.notCarried.map(named),
              marks: x.marks,
            };
          });
      }
      return error("failed", EXPORT_ONLY);
    }

    // Requests the store and the counts answer, with or without a world.
    const storage = this.#storage;
    switch (r.op) {
      case "storageUsage": {
        if (storage === null) return error("failed", NOT_OPEN);
        storage.usage().then(
          (u) =>
            ok("storageUsage", {
              used: u.browserUsage ?? u.storedBytes,
              quota: u.browserQuota,
              persistent: this.#persistent,
              evictionProtected: this.#evictionProtected,
              ownFiles: u.ownFiles,
              fileBudget: u.fileBudget,
              handleLimit: u.handleLimit,
            }),
          (e) => error("failed", internalFailure(e)),
        );
        return;
      }
      case "apiCoverage": {
        const calls = engine?.missingCalls() ?? new Map<string, number>();
        const extras = this.#world?.extras;
        return ok("apiCoverage", {
          missing: sortedCalls(calls),
          byOwner: [...(extras?.missing.values() ?? [])].map((o) => ({
            owner: o.owner,
            name: byteArray(o.name),
            missing: sortedCalls(o.calls),
          })),
        });
      }
    }
    if (storage === null) return error("failed", NOT_OPEN);
    switch (r.op) {
      case "exportEverything":
        return error("rejected", NOT_EXPORT_ONLY);
      case "listWorlds":
        return ok("listWorlds", { worlds: listWorlds(storage) });
      case "fontFamilies": {
        // The store's font folder and the install folder's font files, and
        // with a world open the files its scripts added.
        const fonts = this.#world?.extras.fonts ?? new WorldFonts();
        return ok("fontFamilies", { families: fontFamilies(fonts.sources(storage)) });
      }
      case "adjustColours": {
        // The module loaded last, which is there with or without a world.
        const host = this.hosts.at(-1);
        if (host === undefined || host.death !== null) return error("failed", NO_MODULE);
        return ok("adjustColours", { colours: adjustColours(host, r.colours, r.method) });
      }
      case "clientWorld":
      case "useWorld": {
        const mode = this.#client;
        if (mode === null) return error("rejected", SINGLE_MODE.notSingle);
        if (r.op === "clientWorld") {
          return ok(
            "clientWorld",
            activeWorld(storage, mode, (why) => this.log("warning", why)),
          );
        }
        const used = useWorld(storage, mode, byteString(r.file));
        if ("error" in used) return error(used.error.code, used.error.message);
        this.log("info", `the client opens ${text(used.ok.world)} from now on`);
        return ok("useWorld", used.ok);
      }
      case "createWorld": {
        if (this.#client !== null) return error("rejected", SINGLE_MODE.createWorld);
        const made = createWorld(storage, r, randomWorldId);
        if ("error" in made) return error(made.error.code, made.error.message);
        this.log("info", `made the world ${byteString(made.ok.file)}`);
        return ok("createWorld", { world: made.ok });
      }
      case "chooseTarget": {
        if (this.#client !== null) return error("rejected", SINGLE_MODE.chooseTarget);
        const file = byteString(r.file);
        const target = byteString(r.target);
        const open = this.#world;
        if (open !== null && byteString(open.file).toLowerCase() === file.toLowerCase()) {
          // The open world: through its model, so its next save keeps the choice.
          return this.#chooseForOpenWorld(open, file, target, ok, error);
        }
        const chosen = chooseTarget(storage, file, target);
        if ("error" in chosen) return error(chosen.error.code, chosen.error.message);
        this.log("info", `the world ${file} now connects to ${target}`);
        return ok("chooseTarget", { world: chosen.ok });
      }
      case "deleteWorld": {
        if (this.#client !== null) return error("rejected", SINGLE_MODE.deleteWorld);
        const open = this.#world === null ? null : byteString(this.#world.file);
        const gone = deleteWorld(storage, byteString(r.file), open);
        if ("error" in gone) return error(gone.error.code, gone.error.message);
        this.log("info", `deleted the world ${byteString(r.file)}`);
        return ok("deleteWorld", {});
      }
      case "readFile": {
        const path = byteString(r.path);
        const full = fromInstall(storage, path);
        const data = isError(full) ? full : storage.readFile(full);
        if (isError(data)) {
          return error(
            storeCode(data),
            plainReason(data, path),
            this.#logStoreError("readFile", data),
          );
        }
        return ok("readFile", { data });
      }
      case "exportFile": {
        // An open log is flushed first, so the file holds everything written to it.
        if (engine?.core.logOpen === true) engine.core.flushLog();
        const path = byteString(r.path);
        const f = exportFile(storage, path);
        if (isError(f)) {
          return error(storeCode(f), plainReason(f, path), this.#logStoreError("exportFile", f));
        }
        return ok("exportFile", { name: byteArray(f.name), data: f.data.slice() });
      }
      case "listFiles": {
        const folder = r.folder === undefined ? "" : byteString(r.folder);
        const files = listFiles(storage, folder, { deleted: r.deleted === true });
        if (isError(files)) {
          return error(
            storeCode(files),
            plainReason(files, folder),
            this.#logStoreError("listFiles", files),
          );
        }
        const locks = this.#fileLocks(storage, engine);
        const install = storage.installFolder;
        return ok("listFiles", {
          files: files.map((f) => {
            // A listed path is relative to the install folder unless it lies outside it.
            const full = /^[A-Za-z]:\\/.test(f.path) ? f.path : install + f.path;
            const lock = f.state === "deleted" ? undefined : locks.get(fold(full));
            const noRestore = f.state === "modified" ? lock?.noRestore?.(f.path) : undefined;
            const noDelete = lock?.noDelete?.(f.path);
            return {
              path: byteArray(f.path),
              size: f.size,
              modifiedMs: f.modifiedMs,
              layer: f.layer,
              state: f.state,
              ...(noDelete === undefined ? {} : { noDelete }),
              ...(noRestore === undefined ? {} : { noRestore }),
            };
          }),
        });
      }
      case "deleteFile": {
        const path = byteString(r.path);
        const gone = deleteFile(storage, path, this.#keptFor(storage, engine, path, "noDelete"));
        if (gone !== undefined) {
          return error(
            storeCode(gone),
            plainReason(gone, path),
            this.#logStoreError("deleteFile", gone),
          );
        }
        this.log("info", `deleted the file ${path}`);
        this.#checkSpace(true);
        return ok("deleteFile", {});
      }
      case "restoreDefault": {
        const path = byteString(r.path);
        const back = restoreDefault(
          storage,
          path,
          this.#keptFor(storage, engine, path, "noRestore"),
        );
        if (back !== undefined) {
          // No file of the client's at the path: there is nothing to restore, which is a refusal.
          return error(
            back.errno === ENOENT ? "rejected" : storeCode(back),
            plainReason(back, path),
            this.#logStoreError("restoreDefault", back),
          );
        }
        this.log("info", `restored the default of ${path}`);
        this.#checkSpace(true);
        return ok("restoreDefault", {});
      }
      case "exportZip": {
        const folder = r.folder.length === 0 ? storage.installFolder : byteString(r.folder);
        return later("exportZip", exportZip(storage, folder, { layers: r.layers }), (zip) => ({
          zip,
        }));
      }
      case "planImport": {
        const sites = new Map<string, Bytes>();
        return later(
          "planImport",
          planImport(storage, picked(r.files), {
            ...folderOption(r.folder),
            ...(r.dropTopFolder === true ? { dropTopFolder: true } : {}),
          }).then(async (plan) => {
            if (!isError(plan)) {
              for (const [source, site] of await worldSites(plan.files, r.files)) {
                sites.set(source, site);
              }
            }
            return plan;
          }),
          (plan) => ({
            files: plan.files.map((f) => {
              const site = sites.get(f.source);
              const refused = f.status === "refused" ? null : importRefused(storage, f.target);
              if (refused !== null) {
                return {
                  source: byteArray(f.source),
                  target: byteArray(f.target),
                  status: "refused" as const,
                  reason: refused,
                  size: f.size,
                };
              }
              return {
                source: byteArray(f.source),
                target: byteArray(f.target),
                status: f.status,
                reason: f.error === undefined ? null : plainReason(f.error),
                size: f.size,
                ...(site === undefined ? {} : { site }),
              };
            }),
            folders: plan.folders.map(byteArray),
            topFolders: plan.topFolders.map((t) => ({
              zip: byteArray(t.zip),
              folder: byteArray(t.folder),
              dropped: t.dropped,
            })),
          }),
        );
      }
      case "importFiles":
        return later(
          "importFiles",
          this.#import(r.files, r.folder, r.replace, r.dropTopFolder === true),
          importResult,
        );
      case "importZip":
        return later(
          "importZip",
          this.#import(
            [{ name: byteArray("import.zip"), data: r.zip }],
            r.folder,
            r.replace,
            r.dropTopFolder === true,
          ),
          importResult,
        );
    }

    if (engine === null) return error("failed", "No world is open.");
    const model = engine.core.model;
    /**
     * Replies to a change made on one of the world's settings pages. One
     * that took effect is then told to every enabled plugin in a task of its
     * own, after this task's end.
     */
    const applied = <K extends RequestOp>(
      op: K,
      answer: items.Answer<RequestTypes[K]["result"]>,
    ): void => {
      give(op, answer);
      if (!("ok" in answer)) return;
      const core = engine.core;
      core.submit({ kind: "page", run: () => core.pageEvent("worldSettingsChanged") });
    };
    /** `applied` for a change to an item of the world's own, `give` for a plugin's. */
    const forItem = (owner: string | null) => (owner === null ? applied : give);
    switch (r.op) {
      case "listItems": {
        const owner = model.owner(r.owner);
        if (owner === undefined) return error("not-found", `There is no plugin ${r.owner}.`);
        return ok("listItems", { names: itemNames(owner, r.type).map(byteArray) });
      }
      case "getItem": {
        const owner = model.owner(r.owner);
        if (owner === undefined) return error("not-found", `There is no plugin ${r.owner}.`);
        const name = byteString(r.name);
        if (r.type === "variable") {
          const v = owner.variables.get(name);
          if (v === undefined) return error("not-found", `There is no variable ${name}.`);
          return ok("getItem", { item: { name: byteArray(name), contents: byteArray(v) } });
        }
        const item = items.findItem(owner, r.type, name);
        if (item === undefined) return error("not-found", `There is no ${r.type} ${name}.`);
        return ok("getItem", { item: items.itemFields(item.fields) });
      }
      case "enableItem": {
        // As the engine disables an item after a death or a stop: found by
        // its internal name (the label lower-cased) or by its label as given.
        const owner = model.owner(r.owner);
        if (owner === undefined) return error("not-found", `There is no plugin ${r.owner}.`);
        return forItem(r.owner)(
          "enableItem",
          wrapItem(items.updateItem(owner, r.type, byteString(r.name), { enabled: r.enabled })),
        );
      }
      case "addItem": {
        const owner = items.ownerOf(engine, r.owner);
        if ("error" in owner) return give("addItem", owner);
        return forItem(r.owner)("addItem", wrapItem(items.addItem(owner.ok, r.type, r.fields)));
      }
      case "updateItem": {
        const owner = items.ownerOf(engine, r.owner);
        if ("error" in owner) return give("updateItem", owner);
        return forItem(r.owner)(
          "updateItem",
          wrapItem(items.updateItem(owner.ok, r.type, byteString(r.name), r.fields)),
        );
      }
      case "testPattern":
        return give("testPattern", items.testPattern(engine, r.type, r.fields, r.line));
      case "tabComplete":
        return ok("tabComplete", {
          completion: answerTabComplete(engine.core, r.line, r.caret),
        });
      case "functionMenu": {
        const extras = this.#world?.engine === engine ? this.#world.extras : null;
        if (extras === null) return error("failed", "No world is open.");
        const lua = engine.scripts.state(null) !== undefined;
        return ok("functionMenu", functionMenu(extras.menuItems, this.#luaNames.names, lua));
      }
      case "deleteItem": {
        const owner = items.ownerOf(engine, r.owner);
        if ("error" in owner) return give("deleteItem", owner);
        return forItem(r.owner)(
          "deleteItem",
          items.deleteItem(owner.ok, r.type, byteString(r.name)),
        );
      }
      case "getOptions":
        if (r.owner !== null) return error("rejected", ONLY_THE_WORLD);
        return ok("getOptions", { options: items.worldOptions(engine) });
      case "setOptions": {
        if (r.owner !== null) return error("rejected", ONLY_THE_WORLD);
        const set = items.setWorldOptions(engine, r.options);
        return applied("setOptions", "ok" in set ? { ok: { options: set.ok } } : set);
      }
      case "listPlugins":
        return ok("listPlugins", {
          plugins: model.plugins.map((p) => ({
            id: p.id,
            name: byteArray(p.header.name),
            enabled: p.enabled,
            language: byteArray(engine.session.plugins?.record(p.id)?.language ?? ""),
          })),
          notLoaded: [...(this.#world?.extras.notLoaded.values() ?? [])],
          worldWarnings: this.#world?.extras.worldWarnings ?? null,
        });
      case "getPlugin": {
        const p = model.plugin(r.id);
        if (p === undefined) return error("not-found", `There is no plugin ${r.id}.`);
        return ok("getPlugin", { plugin: items.pluginInfo(engine, p) });
      }
      case "installPlugin": {
        const full = fromInstall(storage, byteString(r.file));
        if (isError(full)) return error(storeCode(full), plainReason(full, byteString(r.file)));
        const extras = this.#world?.extras;
        if (extras !== undefined) extras.lastLoad = null;
        return give(
          "installPlugin",
          items.installPlugin(
            engine,
            full,
            () => extras?.lastLoad ?? null,
            (path) => this.#client !== null && skipsPlugin(this.#client, storage, path),
          ),
        );
      }
      case "removePlugin":
        return give("removePlugin", items.removePlugin(engine, r.id));
      case "enablePlugin":
        return give("enablePlugin", wrapPlugin(items.enablePlugin(engine, r.id, r.enabled)));
      case "reloadPlugin": {
        const extras = this.#world?.extras;
        if (extras !== undefined) extras.lastLoad = null;
        return give(
          "reloadPlugin",
          items.reloadPlugin(engine, r.id, () => extras?.lastLoad ?? null),
        );
      }
      case "getLine":
        return ok("getLine", { line: items.lineRecord(engine, r.id) });
      case "saveWorld":
        return give("saveWorld", items.saveWorld(engine, this.edge.clock.now()));
      case "logSession": {
        const start = engine.core.logSessionStart(globalOption("AppendToLogFiles") === 1);
        return ok("logSession", {
          ...start,
          preamble: byteArray(start.preamble),
          name: byteArray(start.name),
        });
      }
      case "openLog": {
        const core = engine.core;
        if (core.logOpen) return error("rejected", "A log file is already open.");
        const name = withDefaultExtension(byteString(r.name));
        const full = name === "" ? name : storage.fullPath(name);
        const path = isError(full) ? name : full;
        // The save dialog asks before a file already there is emptied.
        if (!r.append && !r.replace && path !== "") {
          const st = storage.stat(path);
          if (!isError(st) && st.kind === "file") {
            return ok("openLog", { opened: false, path: byteArray(path) });
          }
        }
        const code = core.logSession({
          name,
          append: r.append,
          lines: r.lines,
          linesThen: r.linesThen,
          worldName: r.worldName,
          preamble: byteString(r.preamble),
          output: r.output,
          commands: r.commands,
          notes: r.notes,
        });
        if (code === 30015) return error("rejected", "A log file is already open.");
        if (code !== 0) return error("failed", `Unable to open log file "${name}"`);
        return ok("openLog", { opened: true, path: byteArray(path) });
      }
      case "closeLog":
        engine.core.closeLog();
        return ok("closeLog", {});
      case "worldInfo":
        return ok("worldInfo", worldInfo(engine.core));
      case "worldColours":
        return ok("worldColours", { colours: worldColours(engine.core) });
      case "setColours": {
        const set = setColours(engine.core, r.colours, r.names);
        return applied("setColours", "ok" in set ? { ok: { colours: set.ok } } : set);
      }
      case "saveColours": {
        const saved = saveColoursFile(
          engine.core,
          storage,
          byteString(r.name),
          r.replace,
          this.edge.clock.now(),
        );
        return give(
          "saveColours",
          "ok" in saved ? { ok: { saved: saved.ok.saved, path: byteArray(saved.ok.path) } } : saved,
        );
      }
      case "loadColours": {
        const loaded = loadColoursFile(
          engine.core,
          storage,
          byteString(r.name),
          engine.session.dirs,
        );
        return applied("loadColours", "ok" in loaded ? { ok: { colours: loaded.ok } } : loaded);
      }
    }
  }

  /**
   * The files the page may not delete, or whose default it may not restore,
   * now, by full store path folded, each with the sentence that says why
   * for the path as the page names it. Worked out once per request: a
   * client for one MUD keeps the world file it plays and the choice of it;
   * the open world's file is neither deleted nor restored; a loaded
   * plugin's file is not deleted (removing the plugin leaves its file, so
   * the lock goes with it); and the store's record of the files that came
   * with the client is never deleted. Where two hold, the first named here
   * gives the sentence.
   */
  #fileLocks(storage: Storage, engine: WorldEngine | null): Map<string, FileLock> {
    const locks = new Map<string, FileLock>();
    const add = (path: ByteString, lock: FileLock): void => {
      const full = fromInstall(storage, path);
      if (isError(full)) return;
      const key = fold(full);
      const had = locks.get(key);
      const noDelete = had?.noDelete ?? lock.noDelete;
      const noRestore = had?.noRestore ?? lock.noRestore;
      locks.set(key, {
        ...(noDelete === undefined ? {} : { noDelete }),
        ...(noRestore === undefined ? {} : { noRestore }),
      });
    };
    if (this.#client !== null) {
      for (const k of keptFiles(storage, this.#client)) add(k.path, { noDelete: () => k.reason });
    }
    if (this.#world !== null) {
      add(byteString(this.#world.file), {
        noDelete: (p) => `${p} is the open world's file: close the world to delete it.`,
        noRestore: (p) => `${p} is the open world's file: close the world to restore its default.`,
      });
    }
    for (const plugin of engine?.core.model.plugins ?? []) {
      const name = plugin.header.name;
      if (plugin.header.source === "") continue;
      add(plugin.header.source, {
        noDelete: (p) =>
          `${p} is the file of a loaded plugin (${name}): remove the plugin before deleting its ` +
          "file. A replaced file is used once the plugin is reinstalled.",
      });
    }
    add(DEFAULTS_RECORD, {
      noDelete: (p) =>
        `${p} is WebMUSH's own record of the files that came with the client; it is not deleted ` +
        "or replaced.",
    });
    return locks;
  }

  /** The files a delete or a restore of `path` refuses now, with the sentence for `path`. */
  #keptFor(
    storage: Storage,
    engine: WorldEngine | null,
    path: ByteString,
    which: keyof FileLock,
  ): KeptFile[] {
    const out: KeptFile[] = [];
    for (const [key, lock] of this.#fileLocks(storage, engine)) {
      const reason = lock[which]?.(path);
      if (reason !== undefined) out.push({ path: key, reason });
    }
    return out;
  }

  /** The open world's target chosen: its world variable set, then the world saved. */
  #chooseForOpenWorld(
    world: OpenWorld,
    file: string,
    target: string,
    ok: (op: "chooseTarget", result: RequestTypes["chooseTarget"]["result"]) => void,
    error: (code: RequestError["code"], message: string) => void,
  ): void {
    const storage = this.#storage;
    if (storage === null) return error("failed", NOT_OPEN);
    const refused = chooseTarget(storage, file, target);
    // Checked (and written) the same way as a closed world first, so the
    // file has the choice even if the save below fails.
    if ("error" in refused) return error(refused.error.code, refused.error.message);
    world.engine.core.model.owner(null)?.variables.set(TARGET_VARIABLE, target);
    const saved = items.saveWorld(world.engine, this.edge.clock.now());
    if ("error" in saved) return error(saved.error.code, saved.error.message);
    const data = storage.readFile(INSTALL + file);
    this.log("info", `the open world ${file} now connects to ${target}`);
    return ok("chooseTarget", {
      world: worldEntry(file, data instanceof Uint8Array ? data : null),
    });
  }

  /** Imports the picked files, planning again first, replacing only what the player chose. */
  async #import(
    files: readonly ImportFile[],
    folder: Bytes | undefined,
    replace: ImportReplace,
    dropTopFolder: boolean,
  ) {
    const storage = this.#storage;
    if (storage === null) throw new Error("the store is not open");
    // The file holding the choice of world file is never written by an
    // import, whatever the files or a zip hold.
    const outcome = await runImport(importGuard(storage), picked(files), {
      ...folderOption(folder),
      ...(dropTopFolder ? { dropTopFolder: true } : {}),
      replace: replace === "all" ? "all" : replace.map(byteString),
    });
    if (!isError(outcome)) {
      const broken = outcome.failed.filter((f) => backendFailed(f.error));
      for (const f of broken.slice(0, STORE_ERRORS_LOGGED)) {
        this.#logStoreError(`importing ${f.source}`, f.error);
      }
      if (broken.length > STORE_ERRORS_LOGGED) {
        this.log(
          "error",
          `the browser's storage refused ${broken.length - STORE_ERRORS_LOGGED} more files of ` +
            "this import",
        );
      }
      this.log("info", `imported ${outcome.written.length} files`);
      this.#checkSpace(true);
    }
    return outcome;
  }
}

/** A new world id: 24 hex digits, as MUSHclient makes one. */
function randomWorldId(): string {
  const b = new Uint8Array(12);
  globalThis.crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * The `site` of each world file an import plan places (a target ending
 * `.mcl`), by the plan's source name, read from the picked file or from the
 * zip it came from. A file the world loader does not take as a world gets none.
 */
async function worldSites(
  planned: readonly { readonly source: string; readonly target: string }[],
  files: readonly ImportFile[],
): Promise<Map<string, Bytes>> {
  const out = new Map<string, Bytes>();
  const zips = new Map<string, Awaited<ReturnType<typeof unzipEntries>>>();
  for (const f of planned) {
    if (!/\.mcl$/i.test(f.target)) continue;
    let data: Uint8Array | null = null;
    const whole = files.find((x) => pickedSource(x) === f.source);
    if (whole !== undefined) data = whole.data;
    else {
      const slash = f.source.indexOf("/");
      if (slash < 0) continue;
      const zipName = f.source.slice(0, slash);
      const inner = f.source
        .slice(slash + 1)
        .replace(/\//g, "\\")
        .toLowerCase();
      const zip = files.find((x) => x.folder === undefined && byteString(x.name) === zipName);
      if (zip === undefined) continue;
      let entries = zips.get(zipName);
      if (entries === undefined) {
        entries = await unzipEntries(zip.data);
        zips.set(zipName, entries);
      }
      if (isError(entries)) continue;
      // The plan names a file inside the MUSHclient folder a zip holds,
      // which may sit under one more folder in the zip itself.
      const e = entries.find((x) => {
        const p = x.path.toLowerCase();
        return x.kind === "file" && (p === inner || p.endsWith("\\" + inner));
      });
      data = e?.data ?? null;
    }
    if (data === null) continue;
    const site = worldSite(data);
    if (site !== null) out.set(f.source, site);
  }
  return out;
}

/** The import's files as the store's import takes them, each with the folder it sat in. */
function picked(files: readonly ImportFile[]): PickedFile[] {
  return files.map((f) => ({
    name: byteString(f.name),
    data: f.data,
    ...(f.folder === undefined ? {} : { folder: byteString(f.folder) }),
  }));
}

/**
 * A picked file as the plan names it in `source`: its name, or for a file
 * from a folder, `folder\name` with the folder's separators as `\`.
 */
function pickedSource(f: ImportFile): string {
  const folder = f.folder === undefined ? "" : byteString(f.folder).replace(/\//g, "\\");
  return folder === "" ? byteString(f.name) : `${folder}\\${byteString(f.name)}`;
}

/** Calls by name, most first, then by name. */
function sortedCalls(calls: ReadonlyMap<string, number>): MissingCalls[] {
  return [...calls]
    .map(([name, n]) => ({ name, calls: n }))
    .sort((a, b) => b.calls - a.calls || (a.name < b.name ? -1 : 1));
}

function folderOption(folder: Bytes | undefined): { folder?: string } {
  return folder === undefined ? {} : { folder: byteString(folder) };
}

function importResult(o: {
  readonly written: readonly string[];
  readonly kept: readonly string[];
  readonly failed: readonly { readonly source: string; readonly error: StorageError }[];
}): RequestTypes["importFiles"]["result"] {
  return {
    written: o.written.map(byteArray),
    kept: o.kept.map(byteArray),
    failed: o.failed.map((f) => ({ source: byteArray(f.source), reason: plainReason(f.error) })),
  };
}

const wrapItem = (
  a: items.Answer<Record<string, Bytes | number | boolean>>,
): items.Answer<{ readonly item: Record<string, Bytes | number | boolean> }> =>
  "ok" in a ? { ok: { item: a.ok } } : a;

const wrapPlugin = (
  a: items.Answer<RequestTypes["getPlugin"]["result"]["plugin"]>,
): items.Answer<RequestTypes["getPlugin"]["result"]> => ("ok" in a ? { ok: { plugin: a.ok } } : a);

/**
 * A store error as a request error's code: a missing file is `not-found`; a
 * name Windows refuses, a name already taken, a file in use or a folder
 * where a file was meant is `rejected`; anything else `failed`.
 */
function storeCode(e: StorageError): RequestError["code"] {
  if (e.errno === 2) return "not-found";
  return e.errno === 22 || e.errno === 17 || e.errno === 13 || e.errno === 21
    ? "rejected"
    : "failed";
}

const NOT_OPEN = "The store is not open yet.";
const NO_MODULE = "The script module is not running.";
const EXPORT_ONLY =
  "WebMUSH has opened your files only to copy them out in this session, so " +
  "nothing else can be done with them here.";
const NOT_EXPORT_ONLY =
  "That is only for files WebMUSH could open only to copy out; your files " + "are open normally.";
const ONLY_THE_WORLD = "Only the world has options; a plugin has none.";

/** The store's errors logged one by one for one import; the rest are counted. */
const STORE_ERRORS_LOGGED = 20;

/**
 * Whether a store error came from the browser's storage itself (a call it
 * refused or failed): those are the ones whose detail the log needs, since
 * the player's sentence cannot say what the browser said.
 */
function backendFailed(e: StorageError): boolean {
  return e.errno === 5 || e.errno === 28;
}

/** For logs: an exception with its name. */
function errorText(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

/** For the player: an exception's own words, without its name or a full stop. */
function thrownText(e: unknown): string {
  const t = e instanceof Error ? e.message : String(e);
  return t.replace(/[.\s]+$/, "");
}

/** A request the engine could not finish because something inside it threw. */
function internalFailure(e: unknown): string {
  return `Something went wrong inside the engine: ${thrownText(e)}.`;
}

function describe(value: unknown): string {
  try {
    const s = JSON.stringify(value);
    return s === undefined ? String(value) : s.length > 200 ? `${s.slice(0, 200)}…` : s;
  } catch {
    return String(value);
  }
}
