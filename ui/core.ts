// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's logic, without the DOM: it takes the engine's messages, keeps a
// view model, and sends the page's messages. The DOM edge (app.ts) gives it a
// `PageEnv`, renders the parts of `PageView` it is told have changed, and
// calls its methods when the player acts. Node tests drive it the same way
// with a scripted engine.
//
// Rules it keeps: the page never waits for the engine (every call returns at
// once; requests settle later); stopping goes through the shared stop signal
// before any message; text from the world stays bytes until shown; a message
// with another protocol version is reported, an unknown one ignored and logged.

import { encodeAnswer } from "../protocol/answer.ts";
import { webAnswer, type WebResult } from "../protocol/web.ts";
import type { AskMessage } from "../protocol/ask.ts";
import type { Encoding } from "../protocol/envelope.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageCommand } from "../protocol/pagecommands.ts";
import type { PageHandlers } from "../protocol/handlers.ts";
import type { EngineToPage, PageToEngine } from "../protocol/messages.ts";
import type {
  AcceleratorBinding,
  CommandWindowAction,
  ConnectionStatus,
  Effect,
  EngineRestartedMessage,
  EngineRestartingMessage,
  OutputImageFile,
  OutputPoint,
  OutputViewAction,
  PageMenuCommand,
  SoundCommand,
  WindowAction,
  WorldStatus,
} from "../protocol/session.ts";
import type {
  ClientWorld,
  Degradation,
  PageFindings,
  PageState,
  WorldEntry,
} from "../protocol/startup.ts";
import type { ClientConfig } from "./client.ts";
import { clientSetup, MANY } from "./client.ts";
import { sameSettings, type SingleSettings } from "../protocol/client-settings.ts";
import { requestStop, STOP_SIGNAL } from "../protocol/stop.ts";
import { transferables } from "../protocol/transfer.ts";
import { AnswerWriter } from "./answer.ts";
import { NO_WEB_HERE, WebRequester, type WebRequesterOptions } from "./web.ts";
import type { DialogResult } from "./dialogs.ts";
import type { Outcome } from "./history.ts";
import { CommandHistory, commandOptionsFrom } from "./history.ts";
import { promptLink, type PromptStep } from "./linkprompt.ts";
import { LogDownloads } from "./logsession.ts";
import { OutputFontFiles } from "./outputfontfile.ts";
import { InputTools } from "./inputtools.ts";
import type { KeyPress } from "./keys.ts";
import { acceleratorName } from "./keys.ts";
import { Notepads } from "./notepads.ts";
import type { FontFileMessage } from "../protocol/fonts.ts";
import type { FindQuery, Found } from "./find.ts";
import { findIn, findPattern } from "./find.ts";
import type { ItemFields } from "../protocol/requests.ts";
import type { WorldItem } from "./worlds.ts";
import { sameFile } from "./worlds.ts";
import type { FileCounts, Persistence, SpaceState } from "./space.ts";
import { fileCounts } from "./space.ts";
import type { OutputFont } from "./outputfont.ts";
import { outputFontFrom } from "./outputfont.ts";
import type { OutputSink, SegmentLink } from "./output.ts";
import { DEFAULT_FRAME_MS, DEFAULT_LINES_PER_FRAME, OutputModel } from "./output.ts";
import type { PanelModel } from "./panel.ts";
import { loadPanel } from "./panel.ts";
import { receive } from "./receive.ts";
import { replyDetail, replyProblem, RequestClient } from "./requests.ts";
import type { SharedBlocks } from "./startup.ts";
import { samePageState } from "./startup.ts";
import { Stats } from "./stats.ts";
import type { PageThreads } from "./threads.ts";
import type { Hover, Keys, PointerHover, SurfaceSink } from "./surfaces.ts";
import { cursorFor, PointerTracker, SurfaceModel } from "./surfaces.ts";
import { bytesToChars, charsToBytes, editSelection, openable, pasted } from "./scripted.ts";
import { asciiBytes, decodeBytes, encodeText } from "./text.ts";
import type { NoticeInput, ShownNotice } from "./notices.ts";
import { NoticeBoard, noticeFromEngine } from "./notices.ts";
import { RunWatch } from "./runwatch.ts";
import type { SessionWarning } from "./words.ts";
import {
  describeConnection,
  describeFailure,
  describeRestarted,
  describeRestarting,
  describeWorld,
  engineNotLoaded,
  sessionWarnings,
  VERSION_MISMATCH,
} from "./words.ts";

/** The parts of the view the DOM edge re-renders when told. */
export type ViewPart =
  | "startup"
  | "warnings"
  | "status"
  | "dialog"
  | "paused"
  | "notices"
  | "runaway"
  | "log"
  | "effects"
  | "input"
  | "worlds"
  | "space"
  | "font"
  | "echo"
  | "options"
  | "clipboard"
  | "accelerators"
  | "links"
  | "inputTools"
  | "toggles"
  | "logDownload"
  | "unseen";

/**
 * Plays sounds: buffers 1 to 10 for `PlaySound`, 0 for `Sound`'s one sound.
 * Volume and pan are DirectSound's decibels.
 */
export interface SoundSink {
  play(buffer: number, data: Uint8Array, loop: boolean, volume: number, pan: number): void;
  adjust(buffer: number, volume: number, pan: number, loop: boolean): void;
  /** One buffer, or 0 for all ten. */
  stop(buffer: number): void;
  /** Every sound, the ten buffers and `Sound`'s. */
  cancel(): void;
}

/** A place in the output: a line by its id and a character offset into what it shows. */
export interface ShownPoint {
  readonly line: number;
  readonly offset: number;
}

/**
 * What scripts change on the page that the DOM edge carries out. Text is
 * already decoded; positions count characters as shown.
 */
export interface PageControls {
  /** `SetCursor`: this CSS cursor over the output, until the pointer next moves with no button held. */
  cursor(css: string): void;
  /** `OpenBrowser`: opens the address in a new tab if the browser allows it now; false if not. */
  openUrl(url: string): boolean;
  /** Draws an output image layer as MUSHclient's mode says, or removes it. */
  outputImage(
    layer: "background" | "foreground",
    mode: number,
    image: OutputImageFile | null,
  ): void;
  /** The input line's text and selection. */
  commandLine(): { readonly text: string; readonly start: number; readonly end: number };
  setCommandLine(text: string, start: number, end: number): void;
  /**
   * The input line held a password the page did not know was one: empty it
   * so that nothing (not the browser's undo either) brings the text back.
   * Absent: `setCommandLine` with an empty line.
   */
  forgetCommandLine?(): void;
  /** `SetScroll`: a pixel row to show at the top (-1 the end, -2 unchanged), and the scroll bar. */
  scrollOutput(position: number, visible: boolean): void;
  /** `Pause`: stop following new lines, or follow them again. */
  pauseOutput(paused: boolean): void;
  /** `SetSelection`: select from one place to another (the end exclusive). */
  selectOutput(start: ShownPoint, end: ShownPoint): void;
  /** A `DoCommand` command the edge carries out (focus, caret, scrolling, find). */
  menuCommand(command: PageMenuCommand): void;
  /**
   * `SetCommandWindowHeight`: the input line `height` CSS pixels tall, 0
   * hiding it; the output takes the rest. The edge reports the new sizes in
   * its next page state.
   */
  commandHeight(height: number): void;
  /**
   * `SetCommandWindowWidth`: the input line wraps at `width` CSS pixels, 0 at
   * its own width. Absent: the page does not wrap the line.
   */
  commandWidth?(width: number): void;
  /**
   * Where each wrapped line of the input line starts at the width in force
   * (character offsets, the first 0), as a multi-line edit control wraps it.
   * Absent: the page does not wrap the line.
   */
  commandWrap?(): readonly number[];
  /**
   * What a script did to MUSHclient's windows (`SetBackgroundColour`,
   * `SetFrameBackgroundColour`, `FlashIcon`, `ActivateClient`, `Activate`,
   * `SetToolBarPosition`). Absent: the page shows none of it.
   */
  window?(action: WindowAction): void;
}

/** Everything the logic needs from the browser. */
export interface PageEnv {
  /** Posts to the worker, handing over the listed buffers. */
  post(message: PageToEngine, transfer: ArrayBuffer[]): void;
  /** Runs a callback before the next drawn frame. */
  frame(callback: () => void): void;
  /** Milliseconds, for the frame budget. */
  now(): number;
  /** Runs a callback once, after about `ms` milliseconds (`setTimeout`). */
  later(run: () => void, ms: number): void;
  changed(part: ViewPart): void;
  readonly output: OutputSink;
  readonly surfaces: SurfaceSink;
  readonly sound: SoundSink;
  /** Opens a web address from a link, in a new tab. */
  openUrl(url: string): void;
  /** What scripts change on the page. */
  readonly controls: PageControls;
  /** What is under a pointer that did not move, after the surfaces changed. */
  hover(at: PointerHover): void;
  /** The browser's console, for the debug view's twin. */
  debug(level: string, text: string): void;
  /**
   * Writes text to the system clipboard; true when the browser took it.
   * Browsers refuse without a recent click or key press on the page
   * (Firefox and Safari), or without the focus (Chromium).
   */
  writeClipboard(text: string): Promise<boolean>;
  /** The workers that run `llthreads2` threads; absent where the page makes none. */
  readonly threads?: PageThreads;
  /** What scripts' web requests go through; absent where the page makes none. */
  readonly web?: Pick<WebRequesterOptions, "fetch" | "timer" | "ownHost">;
}

export interface LogEntry {
  readonly level: "debug" | "info" | "warning" | "error";
  readonly text: string;
}

/** What the page shows, apart from the lines and surfaces (which have their own sinks). */
export interface PageView {
  /**
   * `exportOnly`: the engine opened the player's files only to copy them
   * out (`exportOnly` below); no world opens in this session.
   */
  phase: "idle" | "starting" | "ready" | "failed" | "exportOnly";
  failure: string | null;
  /** Why start-up or the session failed; `engine` when the worker itself stopped. */
  failureReason: "version" | "elsewhere" | "module" | "storage" | "engine" | null;
  /** What the engine said works less well this session. */
  degraded: readonly Degradation[];
  warnings: readonly SessionWarning[];
  worlds: readonly WorldItem[];
  world: WorldStatus;
  worldText: string;
  connection: ConnectionStatus;
  connectionText: string;
  /** Lines in the engine's buffer. */
  lineCount: number;
  encoding: Encoding;
  /** The ask whose dialog is showing. */
  dialog: AskMessage | null;
  /** The ask the engine sleeps in (from `paused` to `resumed`). */
  paused: number | null;
  /** A script has kept the engine busy for over a second: the stop bar shows. */
  runaway: boolean;
  /** The notices showing, oldest first (see notices.ts for which stay and which go). */
  notices: readonly ShownNotice[];
  /** The last few notices that went by themselves, oldest first. */
  pastNotices: readonly ShownNotice[];
  log: readonly LogEntry[];
  title: string;
  mainTitle: string;
  statusText: string;
  infoBar: Extract<Effect, { effect: "infoBar" }> | null;
  textRectangle: Extract<Effect, { effect: "textRectangle" }> | null;
  /** The open world's output font (outputfont.ts); null for the page's own. */
  outputFont: OutputFont | null;
  /** The height in pixels script menus are drawn in (`utils.menufontsize`); null for the page's own. */
  menuFontSize: number | null;
  /**
   * The MUD has turned echo off (a password is being asked for): the input
   * line is masked, and what is sent is kept out of the history and cleared.
   */
  noEcho: boolean;
  /**
   * The player turned the command echo off (Display > No Command Echo) while
   * the MUD had not: nothing about the input line changes but that a line
   * sent is kept out of the history (unless the world always records it)
   * and auto-repeat does not keep it. The menu item is ticked while this or
   * `noEcho` holds.
   */
  playerNoEcho: boolean;
  /**
   * The world's log file as the engine last said: open or not, and its full
   * path (kept after it closes; empty when none was opened).
   */
  logFile: { readonly open: boolean; readonly path: Uint8Array };
  /** The world's `wrap` option as the engine last said. */
  wrap: boolean;
  /**
   * The open world's lines the player has not seen, as the engine last said
   * (`GetInfo (202)`); 0 with no world open.
   */
  unseenLines: number;
  /**
   * The log file to download now, as its full path: a connection closed
   * during which a log was open, and the player chose to download logs.
   * The DOM edge takes it (sets it back to null) and asks for the file.
   */
  logToDownload: Uint8Array | null;
  /** Set while the engine reloads after its module died. */
  restarting: string | null;
  /** What the last restart lost, until the player dismisses it. */
  restarted: string | null;
  /** A world to open as soon as the engine reports the open one closed. */
  opening: Uint8Array | null;
  /** What a clicked `prompt` link asks of the input line or the player (linkprompt.ts), for the DOM edge to take. */
  inputFill: PromptStep | null;
  /** The store's level as last reported (null until a level other than ok is). */
  space: SpaceState | null;
  /**
   * The store's figures for a browser that limits open files, as last read
   * (`checkFiles`); null until read, or from an engine that does not give them.
   */
  files: FileCounts | null;
  /**
   * In the `exportOnly` phase: how many files and folders of the player's
   * own WebMUSH holds; null otherwise.
   */
  exportOnly: { readonly files: number; readonly folders: number } | null;
  /** Where asking the browser to keep the data stands; null when the engine has not asked. */
  persistence: Persistence | null;
  /** The open world's options as the engine last gave them, or null. */
  worldOptions: ItemFields | null;
  /**
   * Text a script put on the clipboard (`SetClipboard`) that the browser
   * would not take without a click: the page offers a Copy button.
   */
  clipboardPending: string | null;
  /** The keys the open world's scripts bound (`Accelerator`, `AcceleratorTo`). */
  accelerators: readonly AcceleratorBinding[];
  /**
   * Addresses a script asked to open (`OpenBrowser`) when the browser would
   * not open a tab without a recent click: the page shows each as a link.
   */
  links: readonly string[];
  /** How the server set this client up: for any number of worlds, or for one MUD. */
  client: ClientConfig;
  /** For a client for one MUD: the world file it opens, as the engine last said; else null. */
  clientWorld: ClientWorld | null;
}

const MAX_LOG = 500;

/** The handler for each message the engine sends. A missing one is a type error. */
const handlers = {
  ready: (m, c) => c.onReady(m.worlds, m.degraded, m.client, m.settings),
  failed: (m, c) => c.fail(describeFailure(m.reason, m.message), m.reason),
  exportOnly: (m, c) => c.onExportOnly(m.files, m.folders),
  lines: (m, c) => c.onLines(m.changes),
  status: (m, c) => c.onStatus(m.world, m.connection, m.lines),
  ask: (m, c) => c.onAsk(m),
  paused: (m, c) => c.onPaused(m.ask),
  resumed: (m, c) => c.onResumed(m.ask),
  askAck: (m, c) => c.onAskAck(m.ask, m.received),
  surface: (m, c) => c.onSurface(m.change),
  sound: (m, c) => c.onSound(m.sound),
  notify: (m, c) => c.addNotice(noticeFromEngine(m.notice, c.view.encoding)),
  engineRestarting: (m, c) => c.onRestarting(m),
  engineRestarted: (m, c) => c.onRestarted(m),
  effect: (m, c) => c.onEffect(m.effect),
  reply: (m, c) => c.requests.receive(m),
  log: (m, c) => c.addLog(m.level, m.text),
  storageSpace: (m, c) => c.onStorageSpace({ level: m.level, used: m.used, quota: m.quota }),
  requestPersistence: (_m, c) => c.onRequestPersistence(),
  fontFile: (m, c) => c.onFontFile(m),
  notepad: (m, c) => c.notepads.receive(m.changes),
  threadStart: (m, c) => c.env.threads?.start(m),
  threadEnd: (m, c) => c.env.threads?.end(m.id),
} satisfies PageHandlers<PageCore>;

/** The handler table, for the tests that check it covers exactly the engine's messages. */
export const PAGE_HANDLERS = handlers;

export class PageCore {
  readonly env: PageEnv;
  readonly view: PageView;
  readonly output: OutputModel;
  readonly surfaces = new SurfaceModel();
  readonly pointer: PointerTracker;
  readonly requests: RequestClient;
  readonly history = new CommandHistory();
  /** Font files for the output that the browser lacks (outputfontfile.ts). */
  readonly fontFiles = new OutputFontFiles();
  /** MUSHclient's notepad windows: the page's copy (notepads.ts). */
  readonly notepads: Notepads;
  /** The input font, sending text to the world, packet debugging (inputtools.ts). */
  readonly inputTools: InputTools;
  /** Timings of applying lines and drawing frames. */
  readonly stats = new Stats();
  /** When a closing connection brings a download of the log file (logsession.ts). */
  readonly logDownloads = new LogDownloads();
  /** The player's choice to download the log file when the connection closes. */
  downloadLog = false;
  #found: PageFindings | null = null;
  #stopSignal: Int32Array | null = null;
  #answers: AnswerWriter | null = null;
  #web: WebRequester | null = null;
  /** The engine's web request now waiting, by its ask. */
  #webAsk: number | null = null;
  /** The worker died: what the shared memory holds is left from it. */
  #engineDead = false;
  #pageState: PageState | null = null;
  #frameScheduled = false;

  /** The page fixed the scrollback itself, so the world's `max_output_lines` does not change it. */
  readonly #fixedScrollback: boolean;

  constructor(env: PageEnv, options: { readonly scrollback?: number } = {}) {
    this.env = env;
    this.output = new OutputModel(options.scrollback);
    this.#fixedScrollback = options.scrollback !== undefined;
    this.view = {
      phase: "idle",
      failure: null,
      failureReason: null,
      degraded: [],
      warnings: [],
      worlds: [],
      world: { state: "none" },
      worldText: describeWorld({ state: "none" }),
      connection: { state: "disconnected" },
      connectionText: describeConnection({ state: "disconnected" }),
      lineCount: 0,
      encoding: "windows-1252",
      dialog: null,
      paused: null,
      runaway: false,
      notices: [],
      pastNotices: [],
      log: [],
      title: "",
      mainTitle: "",
      statusText: "",
      infoBar: null,
      textRectangle: null,
      outputFont: null,
      menuFontSize: null,
      noEcho: false,
      playerNoEcho: false,
      logFile: { open: false, path: new Uint8Array(0) },
      wrap: true,
      unseenLines: 0,
      logToDownload: null,
      restarting: null,
      restarted: null,
      opening: null,
      inputFill: null,
      space: null,
      files: null,
      exportOnly: null,
      persistence: null,
      worldOptions: null,
      clipboardPending: null,
      accelerators: [],
      links: [],
      client: MANY,
      clientWorld: null,
    };
    this.pointer = new PointerTracker(this.surfaces, (m) => this.#post(m));
    this.requests = new RequestClient(
      (m) => this.#post(m),
      (t) => this.addLog("warning", t),
    );
    this.notepads = new Notepads({
      post: (m) => this.#post(m),
      encoding: () => this.view.encoding,
      frame: (run) => env.frame(run),
    });
    this.inputTools = new InputTools((m) => this.#post(m));
  }

  #post(message: PageToEngine): void {
    // Typing in a notepad goes first, so the engine sees things in the order the player did them.
    if (message.kind !== "notepadAction") this.notepads?.sendTyping();
    this.env.post(message, transferables(message));
  }

  /** A thread has a file call waiting: the engine is told to look. */
  threadFiles(id: number): void {
    if (!this.#engineDead) this.#post({ version: PROTOCOL_VERSION, kind: "threadFiles", id });
  }

  // --- Start-up --------------------------------------------------------------

  /**
   * Sends `start` with what the page found, its shared memory and its state,
   * and, for a client for one MUD, its MUD, world file and plugins left out.
   */
  start(
    found: PageFindings,
    shared: SharedBlocks,
    page: PageState,
    servedFrom: string,
    client: ClientConfig = MANY,
  ): void {
    this.view.client = client;
    const setup = clientSetup(client);
    this.#found = found;
    this.#engineDead = false;
    this.env.threads?.endAll();
    // A stale answer a restarted engine never took must not be written for this one.
    this.#answers?.gone();
    this.#web?.abortAll();
    this.#webAsk = null;
    this.#web =
      this.env.web === undefined
        ? null
        : new WebRequester({ ...this.env.web, allowed: client.webAccess });
    this.#stopSignal = shared.stopSignal === null ? null : new Int32Array(shared.stopSignal);
    this.#answers =
      shared.answerWindow === null
        ? null
        : new AnswerWriter(shared.answerWindow, (run, ms) => this.env.later(run, ms));
    this.#pageState = page;
    this.view.phase = "starting";
    this.view.warnings = sessionWarnings(found, []);
    this.env.changed("startup");
    this.env.changed("warnings");
    this.#post({
      version: PROTOCOL_VERSION,
      kind: "start",
      stopSignal: shared.stopSignal,
      answerWindow: shared.answerWindow,
      servedFrom,
      found,
      page,
      ...(setup === undefined ? {} : { client: setup }),
    });
  }

  /** Anything posted by the worker. */
  receive(value: unknown): void {
    receive<EngineToPage, PageCore>(handlers, value, this, {
      mismatch: (_v, version) => {
        this.addLog("error", `a message for protocol version ${String(version)} arrived`);
        this.fail(VERSION_MISMATCH, "version");
      },
      unknown: (v) => {
        const kind =
          typeof v === "object" && v !== null
            ? String((v as Record<string, unknown>)["kind"])
            : typeof v;
        this.addLog("warning", `ignored an unknown message from the engine: ${kind}`);
      },
      failed: (kind, error) => {
        this.addLog("error", `the page could not handle a ${kind} message: ${String(error)}`);
      },
    });
  }

  /** Start-up failed, or the session cannot go on: shown to the player. */
  fail(text: string, reason: PageView["failureReason"] = null): void {
    this.view.phase = "failed";
    this.view.failure = text;
    this.view.failureReason = reason;
    this.env.changed("startup");
    this.env.changed("worlds");
  }

  /** The engine opened the player's files only to copy them out: no world opens. */
  onExportOnly(files: number, folders: number): void {
    this.view.phase = "exportOnly";
    this.view.exportOnly = { files, folders };
    this.addLog(
      "warning",
      `WebMUSH could not open all of its files just now: your ${files} files in ${folders} ` +
        "folders are open only to copy them out",
    );
    this.env.changed("startup");
    this.env.changed("worlds");
  }

  /** The worker died after it had started: nothing more will come from it. */
  workerFailed(text: string): void {
    this.#engineGone(`The script engine stopped working: ${text}`);
  }

  /**
   * The worker's file never ran (missing, refused, or failed as it was
   * evaluated): says so plainly, with the address the page tried.
   */
  workerNotLoaded(address: string, detail = ""): void {
    this.#engineGone(engineNotLoaded(address, detail));
  }

  /**
   * The worker is dead: nothing it was doing goes on. Its last run's id
   * stays in the stop signal's running cell, which nothing will write
   * again, so the page stops reading the cell: no stop bar, no dialog, not
   * paused, and nothing left to write into the answer window.
   */
  #engineGone(text: string): void {
    this.#engineDead = true;
    this.env.threads?.endAll();
    this.#web?.abortAll();
    this.#webAsk = null;
    this.fail(text, "engine");
    this.requests.engineGone();
    this.#answers?.gone();
    this.#runWatch = new RunWatch();
    if (this.view.runaway) {
      this.view.runaway = false;
      this.env.changed("runaway");
    }
    if (this.view.dialog !== null || this.view.paused !== null) {
      this.view.dialog = null;
      this.view.paused = null;
      this.env.changed("dialog");
      this.env.changed("paused");
    }
  }

  onReady(
    worlds: readonly WorldEntry[],
    degraded: readonly Degradation[],
    client?: ClientWorld,
    settings?: SingleSettings,
  ): void {
    this.view.phase = "ready";
    this.view.degraded = degraded;
    // The engine read the server's settings itself and holds to them: where
    // the page was told otherwise, the page takes the engine's and draws
    // itself again. (An engine that names a world but no settings is
    // trusted to agree with the page.)
    const engine: ClientConfig =
      settings !== undefined ? settings : client !== undefined ? this.view.client : MANY;
    if (!sameSettings(engine, this.view.client)) {
      this.addLog(
        "warning",
        "the engine read other settings for this client than the page was told; the page " +
          "now shows the engine's",
      );
      this.view.client = engine;
      this.env.changed("worlds");
    }
    this.view.clientWorld = this.view.client.mode === "single" ? (client ?? null) : null;
    this.#setWarnings();
    this.setWorlds(worlds);
    this.env.changed("startup");
    this.#openClientWorld();
  }

  /**
   * A client for one MUD opens its world file by itself, and connects once
   * it is open, as MUSHclient connects a world it opens; nothing happens
   * when the file is not in the store (the page offers to import it).
   */
  #openClientWorld(): void {
    const w = this.view.clientWorld;
    if (w === null || !w.exists) return;
    const state = this.view.world.state;
    if (state !== "none" && state !== "failed") return;
    this.#connectWhenOpen = true;
    this.view.opening = null;
    this.openWorld(w.world);
  }

  /** The client's own world is opening: connect when it is open. */
  #connectWhenOpen = false;

  /**
   * A client for one MUD: opens `file` from now on in place of its
   * configured world file, then opens it now (closing the open world first).
   * Returns null when done, or why not.
   */
  async useWorld(file: Uint8Array): Promise<{ problem: string; detail: string | null } | null> {
    const reply = await this.requests.request<"useWorld">({ op: "useWorld", file });
    if (reply.outcome !== "ok") {
      return { problem: replyProblem(reply) ?? "", detail: replyDetail(reply) };
    }
    this.view.clientWorld = reply.result;
    this.env.changed("worlds");
    return null;
  }

  /** A client for one MUD: asks the engine which world file it opens now (after an import). */
  async refreshClientWorld(): Promise<void> {
    if (this.view.client.mode !== "single") return;
    const reply = await this.requests.request<"clientWorld">({ op: "clientWorld" });
    if (reply.outcome !== "ok") return;
    this.view.clientWorld = reply.result;
    this.env.changed("worlds");
  }

  /**
   * Opens the client's world file now: at once when no world is open,
   * otherwise once the open one has closed; connects once it is open.
   */
  openClientWorld(): void {
    const w = this.view.clientWorld;
    if (w === null || !w.exists) return;
    this.#connectWhenOpen = true;
    this.chooseWorld(w.world);
  }

  /** The session's warnings; the question about keeping the data stands in for its warning. */
  #setWarnings(): void {
    if (this.#found === null) return;
    const degraded =
      this.view.persistence === null
        ? this.view.degraded
        : this.view.degraded.filter((d) => d !== "not-persistent");
    this.view.warnings = sessionWarnings(this.#found, degraded).filter(
      (w) => !this.#closedWarnings.has(w.id),
    );
    this.env.changed("warnings");
  }

  /** Session warnings the player closed: they stay closed for the session. */
  readonly #closedWarnings = new Set<SessionWarning["id"]>();

  /** The player closed a session warning. */
  dismissWarning(id: SessionWarning["id"]): void {
    this.#closedWarnings.add(id);
    this.#setWarnings();
  }

  /**
   * The worlds list, as the engine gave it. World names and targets are
   * shown as Windows-1252 bytes, as world files hold them by default; a
   * missing target (an older entry) is shown as none.
   */
  setWorlds(worlds: readonly WorldEntry[]): void {
    this.view.worlds = worlds.map((w) => ({
      file: w.file,
      name: decodeBytes(w.name, "windows-1252"),
      target:
        (w as { target?: Uint8Array }).target === undefined
          ? ""
          : decodeBytes(w.target, "windows-1252"),
      ...(w.site === undefined
        ? {}
        : {
            site: decodeBytes(w.site, "windows-1252"),
            ...(w.port === undefined ? {} : { port: w.port }),
          }),
    }));
    this.env.changed("worlds");
  }

  /** Asks the engine for the worlds again. Returns why it could not, or null. */
  async refreshWorlds(): Promise<string | null> {
    const reply = await this.requests.request<"listWorlds">({ op: "listWorlds" });
    if (reply.outcome !== "ok") return replyProblem(reply);
    this.setWorlds(reply.result.worlds);
    return null;
  }

  /**
   * Makes a world for one of the proxy's targets and refreshes the list.
   * Returns null when made, or why not (the engine's reason).
   */
  async makeWorld(name: string, target: string): Promise<string | null> {
    const reply = await this.requests.request<"createWorld">({
      op: "createWorld",
      name: encodeText(name, "windows-1252"),
      target: encodeText(target, "windows-1252"),
    });
    if (reply.outcome !== "ok") return replyProblem(reply);
    const listed = await this.refreshWorlds();
    if (listed !== null) {
      // Made, but the list could not be read: show the new one anyway.
      this.setWorlds([
        ...this.view.worlds.map((w) => ({
          file: w.file,
          name: encodeText(w.name, "windows-1252"),
          target: encodeText(w.target, "windows-1252"),
        })),
        reply.result.world,
      ]);
    }
    return null;
  }

  /**
   * Chooses which of the server's MUDs a world connects to, and refreshes
   * the list. Returns null when chosen, or why not (the engine's reason).
   */
  async chooseTarget(file: Uint8Array, target: string): Promise<string | null> {
    const reply = await this.requests.request<"chooseTarget">({
      op: "chooseTarget",
      file,
      target: encodeText(target, "windows-1252"),
    });
    if (reply.outcome !== "ok") return replyProblem(reply);
    await this.refreshWorlds();
    return null;
  }

  /** Deletes a world's file and refreshes the list. Returns null when deleted, or why not. */
  async deleteWorld(file: Uint8Array): Promise<string | null> {
    const reply = await this.requests.request<"deleteWorld">({ op: "deleteWorld", file });
    if (reply.outcome !== "ok") return replyProblem(reply);
    const listed = await this.refreshWorlds();
    if (listed !== null) {
      this.setWorlds(
        this.view.worlds
          .filter((w) => !sameFile(w.file, file))
          .map((w) => ({
            file: w.file,
            name: encodeText(w.name, "windows-1252"),
            target: encodeText(w.target, "windows-1252"),
          })),
      );
    }
    return null;
  }

  // --- Keeping the data, and the store's level ------------------------------------

  /**
   * Reads the store's file figures (how many of the player's files, the
   * budget, any that could not be opened in this session) into the view.
   * The page asks once the engine is ready, and again after it deletes a
   * file. Returns why it could not, or null.
   */
  async checkFiles(): Promise<string | null> {
    const reply = await this.requests.request<"storageUsage">({ op: "storageUsage" });
    if (reply.outcome !== "ok") return replyProblem(reply);
    this.view.files = fileCounts(reply.result);
    this.env.changed("space");
    return null;
  }

  onStorageSpace(space: SpaceState): void {
    this.view.space = space.level === "ok" ? null : space;
    this.env.changed("space");
  }

  /** The engine asks the page to ask the browser to keep the data; once a session. */
  onRequestPersistence(): void {
    if (this.#persistenceAsked) return;
    this.#persistenceAsked = true;
    this.view.persistence = { state: "ask" };
    this.#setWarnings();
    this.env.changed("space");
  }

  #persistenceAsked = false;

  /**
   * The player pressed the button: asks the browser (`persist`, or null when
   * this browser has no way to ask) and tells the engine what it answered.
   */
  async askPersistence(persist: (() => Promise<boolean>) | null): Promise<void> {
    let granted = false;
    if (persist === null) this.view.persistence = { state: "unavailable" };
    else {
      this.view.persistence = { state: "asking" };
      this.env.changed("space");
      try {
        granted = await persist();
        // Most browsers return false without asking the player, so show nothing.
        this.view.persistence = granted ? { state: "granted" } : null;
        if (!granted) this.#closedWarnings.add("not-persistent");
      } catch (e) {
        this.view.persistence = {
          state: "failed",
          detail: e instanceof Error ? e.message : String(e),
        };
      }
    }
    this.#post({ version: PROTOCOL_VERSION, kind: "persistenceResult", granted });
    this.view.degraded = granted
      ? this.view.degraded.filter((d) => d !== "not-persistent")
      : this.view.degraded;
    this.#setWarnings();
    this.env.changed("space");
  }

  /** The player closed the notice about keeping the data. */
  dismissPersistence(): void {
    const p = this.view.persistence;
    if (p === null) return;
    // Closed after the browser answered: the player has read what it means, and
    // the same warning does not come back as a session warning. Closed without
    // asking ("Not now"): the browser's state stays unknown, and the session
    // warning returns, closable in its turn.
    this.view.persistence = null;
    if (p.state !== "ask" && p.state !== "asking") this.#closedWarnings.add("not-persistent");
    if (p.state === "granted") {
      this.view.degraded = this.view.degraded.filter((d) => d !== "not-persistent");
    }
    this.#setWarnings();
    this.env.changed("space");
  }

  // --- The world and the connection --------------------------------------------

  openWorld(file: Uint8Array): void {
    this.#worldOpening = true;
    this.#post({ version: PROTOCOL_VERSION, kind: "openWorld", file });
  }

  /**
   * From the page's request to open a world until the engine says it is
   * open, failed or closed: plugins are loading, and the stop bar waits
   * longer (runwatch.ts).
   */
  #worldOpening = false;

  /**
   * Opens a world from the list: at once if none is open, otherwise after
   * closing the open one (the engine holds one world at a time, and refuses
   * to open another until the first has closed).
   */
  chooseWorld(file: Uint8Array): void {
    const w = this.view.world;
    if (w.state === "none" || w.state === "failed") {
      this.view.opening = null;
      this.openWorld(file);
    } else {
      this.view.opening = file;
      this.closeWorld();
    }
    this.env.changed("worlds");
  }

  closeWorld(): void {
    this.#post({ version: PROTOCOL_VERSION, kind: "closeWorld" });
  }

  connect(): void {
    this.#post({ version: PROTOCOL_VERSION, kind: "connect" });
  }

  disconnect(): void {
    this.#post({ version: PROTOCOL_VERSION, kind: "disconnect" });
  }

  /**
   * One of MUSHclient's menu commands on what the engine owns (the info bar,
   * a new notepad), carried out by the engine as `DoCommand` would; the page
   * shows what the engine then sends.
   */
  pageCommand(command: PageCommand): void {
    this.#post({ version: PROTOCOL_VERSION, kind: "pageCommand", command });
  }

  onStatus(world: WorldStatus, connection: ConnectionStatus, lines: number): void {
    const was = this.view.world.state;
    this.view.world = world;
    this.#worldOpening =
      world.state === "opening" || (this.#worldOpening && world.state === "none" && was === "none");
    this.view.worldText = describeWorld(world);
    this.view.connection = connection;
    this.view.connectionText = describeConnection(connection);
    const download = this.logDownloads.connection(connection);
    if (download !== null && this.downloadLog) {
      this.view.logToDownload = download;
      this.env.changed("logDownload");
    }
    if (world.state !== "open" && was === "open") {
      this.view.logFile = { open: false, path: new Uint8Array(0) };
      this.view.wrap = true;
      this.env.changed("toggles");
    }
    this.view.lineCount = lines;
    if (world.state === "open" && world.encoding !== this.view.encoding) {
      this.view.encoding = world.encoding;
    }
    if (world.state !== "open" && this.view.worldOptions !== null) {
      this.view.worldOptions = null;
      this.env.changed("options");
    }
    // What a world's scripts put on the page goes with the world.
    if (world.state === "none" && was !== "none") this.#clearScripted();
    // Another world's output is not this one's: a different world opening
    // starts with an empty output (a restart reopens the same world and keeps it).
    if (world.state === "opening") {
      if (was !== "opening") {
        this.#notices.worldOpening();
        this.#noticesChanged();
      }
      if (this.#lastWorld !== null && !sameFile(this.#lastWorld, world.file)) {
        this.output.apply([{ op: "clear" }]);
        this.#schedule();
      }
      this.#lastWorld = world.file;
    }
    const pending = this.view.opening;
    if (world.state === "none" && pending !== null) {
      this.view.opening = null;
      this.openWorld(pending);
    }
    if (world.state === "failed") this.#connectWhenOpen = false;
    if (world.state === "open" && this.#connectWhenOpen) {
      this.#connectWhenOpen = false;
      if (connection.state === "disconnected" || connection.state === "closed") this.connect();
    }
    this.env.changed("status");
    this.env.changed("worlds");
  }

  #lastWorld: Uint8Array | null = null;

  /**
   * The world's options the input line follows, asked of the engine (the
   * DOM edge asks when a world has opened); MUSHclient's defaults stay when
   * the engine cannot answer.
   */
  async loadWorldOptions(): Promise<void> {
    const reply = await this.requests.request<"getOptions">({ op: "getOptions", owner: null });
    if (reply.outcome === "ok") {
      this.#applyWorldOptions(reply.result.options);
    } else {
      this.addLog("info", `the input line keeps MUSHclient's defaults: ${replyProblem(reply)}`);
    }
  }

  /** The input line, the keypad and the scrollback follow the world's options. */
  #applyWorldOptions(options: ItemFields): void {
    this.view.worldOptions = options;
    this.history.options = commandOptionsFrom(options, this.view.encoding);
    const max = options["max_output_lines"];
    if (!this.#fixedScrollback && typeof max === "number" && Number.isFinite(max) && max > 0) {
      this.output.setLimit(max);
      this.#schedule();
    }
    this.env.changed("options");
  }

  /**
   * Changes some of the open world's options, then saves the world so the
   * change outlives the page. `problem` says why nothing changed; a save that
   * fails is also said in the notices (the change itself stands).
   */
  async changeOptions(
    changes: ItemFields,
  ): Promise<{ readonly problem: string | null; readonly saved: boolean }> {
    const reply = await this.requests.request<"setOptions">({
      op: "setOptions",
      owner: null,
      options: changes,
    });
    if (reply.outcome !== "ok") return { problem: replyProblem(reply), saved: false };
    this.#applyWorldOptions(reply.result.options);
    return { problem: null, saved: await this.saveWorld() };
  }

  /**
   * Saves the open world after the page changed it through a request. A
   * failure is said in the notices: the change holds until the world closes
   * (which saves again) but would be lost if the page went away first.
   */
  async saveWorld(): Promise<boolean> {
    const reply = await this.requests.request<"saveWorld">({ op: "saveWorld" });
    if (reply.outcome === "ok") return true;
    this.addNotice({
      kind: "saveFailed",
      text:
        `Your change was made, but the world could not be saved: ${replyProblem(reply)}. ` +
        "It will be saved again when the world closes.",
      detail: null,
      key: "saveFailed",
      lasting: true,
    });
    return false;
  }

  // --- Lines and input -----------------------------------------------------------

  onLines(changes: Parameters<OutputModel["apply"]>[0]): void {
    const began = this.env.now();
    this.output.apply(changes);
    this.stats.note("apply", this.env.now() - began, changes.length);
    this.#schedule();
  }

  /**
   * The player sent a line from the input box, exactly as typed (the engine
   * splits stacked commands). Returns what the input line holds next.
   */
  sendCommand(text: string): Outcome {
    // With echo off (a password) the line is marked secret and goes nowhere
    // but to the engine.
    const secret = this.view.noEcho;
    this.#post({
      version: PROTOCOL_VERSION,
      kind: "command",
      text: encodeText(text, this.view.encoding),
      origin: "typed",
      ...(secret ? { secret: true } : {}),
    });
    if (secret) return this.history.secretSent();
    const outcome = this.history.sent(text);
    this.#unmarked(text, this.history.recording);
    return outcome;
  }

  /**
   * The typed lines most recently sent without the secret mark, newest
   * last, and whether each went into the history: the engine may yet take
   * one as secret (the MUD turned echo off before the page heard) and say
   * `forgetCommand`. Those it takes are always the newest, so the newest
   * is forgotten first.
   */
  #unmarkedLines: { readonly text: string; readonly inHistory: boolean }[] = [];

  #unmarked(text: string, inHistory: boolean): void {
    this.#unmarkedLines.push({ text, inHistory });
    if (this.#unmarkedLines.length > 20) this.#unmarkedLines.shift();
  }

  /** The engine took the newest unmarked typed line as secret: it is kept and shown nowhere. */
  #forgetCommand(): void {
    const line = this.#unmarkedLines.pop();
    if (line === undefined) return;
    if (line.inHistory) this.history.forget(line.text);
    const c = this.env.controls;
    if (c.commandLine().text === line.text) {
      if (c.forgetCommandLine !== undefined) c.forgetCommandLine();
      else c.setCommandLine("", 0, 0);
    }
    this.commandLineChanged();
  }

  /**
   * A "send now" macro (macros.ts): sent as typed but without auto-say, the
   * typed line left alone, into the history unless `history` is false.
   * Never while the line is masked (macros.ts never asks then).
   */
  sendMacro(text: string, history: boolean): void {
    if (this.view.noEcho) return;
    this.#post({
      version: PROTOCOL_VERSION,
      kind: "command",
      text: encodeText(text, this.view.encoding),
      origin: "macro",
    });
    this.#unmarked(text, history && this.history.recording);
    this.history.macroSent(text, history);
    this.commandLineChanged();
  }

  /** A keypad key's command: sent as typed, kept out of the history, the typed line left alone. */
  sendKeypad(text: string): void {
    const secret = this.view.noEcho;
    this.#post({
      version: PROTOCOL_VERSION,
      kind: "command",
      text: encodeText(text, this.view.encoding),
      origin: "typed",
      ...(secret ? { secret: true } : {}),
    });
    if (!secret) this.#unmarked(text, false);
    this.history.keypadSent();
  }

  // --- Find in the scrollback --------------------------------------------------------

  #lastMatch: Found | null = null;
  #findKey = "";

  /**
   * Finds the next match in the output the page holds. A changed query starts
   * again from the end (or, searching down, the start); the same query
   * continues from the last match. Returns the match, or a sentence for the player.
   */
  find(q: FindQuery): Found | string {
    const pattern = findPattern(q);
    if (typeof pattern === "string") return pattern;
    const key = JSON.stringify([q.text, q.matchCase, q.regex]);
    if (key !== this.#findKey) {
      this.#findKey = key;
      this.#lastMatch = null;
    }
    const found = findIn(this.output.texts(this.view.encoding), pattern, q.up, this.#lastMatch);
    if (found === null) {
      const was = this.#lastMatch;
      this.#lastMatch = null;
      return was === null
        ? `“${q.text}” is not in the output.`
        : `No more matches ${q.up ? "above" : "below"}; the next search starts again from the ${
            q.up ? "newest" : "oldest"
          } line.`;
    }
    this.#lastMatch = found;
    return found;
  }

  /** The player clicked a link in the output. */
  clickLink(link: SegmentLink): void {
    switch (link.type) {
      case "send":
        // The action's own bytes, unchanged: they came from the world.
        this.#post({
          version: PROTOCOL_VERSION,
          kind: "command",
          text: link.action,
          origin: "link",
          ...(link.noteLine ? { noteLine: true } : {}),
        });
        break;
      case "url":
        if (openable(link.text)) this.env.openUrl(link.text);
        else this.addLog("warning", `refused to open a link that is not http, https or mailto`);
        break;
      case "prompt": {
        const world = this.view.world;
        const step = promptLink(
          link.text,
          {
            connection: this.view.connection,
            worldName: world.state === "open" ? decodeBytes(world.name, this.view.encoding) : "",
            masked: this.view.noEcho,
            current: this.env.controls.commandLine().text,
          },
          this.history,
        );
        if (step.kind === "none") {
          if (step.why !== null) this.addLog("info", step.why);
          break;
        }
        this.view.inputFill = step;
        this.env.changed("input");
        break;
      }
    }
  }

  // --- Asks, and stopping -----------------------------------------------------------

  onAsk(ask: AskMessage): void {
    if (this.#answers === null) {
      this.addLog("error", `the engine asked (${ask.request.type}) but there is no answer window`);
      return;
    }
    if (ask.request.type === "web") {
      this.#webAsk = ask.id;
      const answer = (r: WebResult): void => {
        this.#answers?.answer(ask.id, "answered", encodeAnswer(webAnswer(r)));
      };
      if (this.#web === null) answer({ ok: false, message: asciiBytes(NO_WEB_HERE) });
      else this.#web.request("engine", ask.id, ask.request, answer);
      return;
    }
    this.view.dialog = ask;
    this.env.changed("dialog");
  }

  onPaused(ask: number): void {
    this.view.paused = ask;
    this.env.changed("paused");
  }

  onResumed(ask: number): void {
    this.#answers?.resumed(ask);
    if (this.#webAsk === ask) {
      this.#web?.abort("engine", ask);
      this.#webAsk = null;
    }
    if (this.view.paused === ask) this.view.paused = null;
    if (this.view.dialog?.id === ask) this.view.dialog = null;
    this.env.changed("paused");
    this.env.changed("dialog");
  }

  onAskAck(ask: number, received: number): void {
    this.#answers?.acknowledged(ask, received);
  }

  /** The player answered or dismissed the open dialog. */
  answerDialog(result: DialogResult): void {
    const ask = this.view.dialog;
    if (ask === null || this.#answers === null) return;
    const bytes = result.status === "answered" ? encodeAnswer(result.value) : undefined;
    // The window can still hold a stale "stopped" left for another ask, which
    // the worker throws away when it wakes; the answer is then written as
    // soon as it has, and the dialog is closed now all the same.
    if (!this.#answers.answer(ask.id, result.status, bytes)) {
      this.addLog(
        "debug",
        `the answer to ask ${ask.id} waits until the engine has taken an earlier ask's piece`,
      );
    }
    this.view.dialog = null;
    this.env.changed("dialog");
  }

  /** What makes scripts' web requests in this session, threads' included. */
  get webRequester(): WebRequester | null {
    return this.#web;
  }

  /** Whether the stop control can work in this session. */
  get canStop(): boolean {
    return this.#stopSignal !== null;
  }

  #runWatch = new RunWatch();

  /**
   * Looks at the stop signal for a script that keeps the engine busy; the DOM
   * edge calls this a few times a second. Reads shared memory only, so it
   * works while the worker is too busy to answer messages.
   */
  watchRun(): void {
    if (this.#stopSignal === null || this.#engineDead) return;
    const run = Atomics.load(this.#stopSignal, STOP_SIGNAL.RUNNING);
    // a web request is not waiting for the player: the stop bar shows for a slow one
    const waiting =
      this.view.dialog !== null ||
      (this.view.paused !== null && this.view.paused !== this.#webAsk) ||
      (this.#answers?.answering ?? null) !== null;
    const busy = this.#runWatch.sample(run, waiting, this.env.now(), this.#worldOpening);
    if (busy === this.view.runaway) return;
    this.view.runaway = busy;
    this.env.changed("runaway");
  }

  /**
   * The stop control: sets the stop signal, with what else to do (stop
   * only, or stop and disable what started the run) written into it first,
   * because a busy worker reads no messages; then ends a waiting dialog with
   * "stopped".
   */
  stop(disable: boolean): void {
    if (this.#stopSignal === null) {
      this.addNotice({
        kind: "cannotStop",
        text: "Scripts cannot be stopped in this session: there is no shared memory.",
        detail: null,
        key: "cannotStop",
        lasting: false,
      });
      return;
    }
    // A dead worker's last run id is still in the running cell; no script runs.
    const run = this.#engineDead ? 0 : requestStop(this.#stopSignal, disable);
    const waiting = this.view.dialog?.id ?? this.view.paused ?? this.#answers?.answering ?? null;
    if (waiting !== null) {
      this.#answers?.stop(waiting);
      this.#web?.abort("engine", waiting);
    }
    if (this.view.dialog !== null) {
      this.view.dialog = null;
      this.env.changed("dialog");
    }
    if (run === 0 && waiting === null) {
      this.addNotice({
        kind: "noScript",
        text: "No script is running.",
        detail: null,
        key: "noScript",
        lasting: false,
      });
    }
  }

  // --- Surfaces and the pointer --------------------------------------------------------

  onSurface(change: Parameters<SurfaceModel["apply"]>[0]): void {
    this.surfaces.apply(change, this.env.surfaces);
    if (this.surfaces.pending) this.#schedule();
    const at = this.pointer.refresh(this.view.encoding);
    if (at !== null) this.env.hover(at);
  }

  pointerMove(x: number, y: number, keys: Keys): Hover {
    const hover = this.pointer.move(x, y, keys, this.view.encoding);
    if (this.pointer.pending) this.#schedule();
    return hover;
  }

  // --- The page's state ---------------------------------------------------------------

  /** Sends the page state if it differs from what the engine holds. */
  updatePageState(page: PageState): void {
    if (this.#pageState !== null && samePageState(this.#pageState, page)) return;
    this.#pageState = page;
    if (this.view.phase === "idle") return;
    this.#post({ version: PROTOCOL_VERSION, kind: "pageState", page });
  }

  // --- Notices, restarts, effects, sound, log -------------------------------------------

  readonly #notices = new NoticeBoard();

  /**
   * Shows a notice (a repeat is counted on the one already showing) and
   * writes it to the debug log, where it stays after it is dismissed or goes.
   */
  addNotice(notice: NoticeInput): void {
    const detail = notice.detail === null ? "" : `\n${notice.detail}`;
    this.addLog(notice.lasting ? "warning" : "info", `${notice.text}${detail}`);
    if (this.#notices.add(notice, this.env.now())) this.#noticesChanged();
  }

  /** The player dismissed a notice; a dismissed script error stays quiet when it comes again. */
  dismissNotice(id: number): void {
    this.#notices.dismiss(id);
    this.#noticesChanged();
  }

  /** The player cleared every notice. */
  dismissAllNotices(): void {
    this.#notices.dismissAll();
    this.#noticesChanged();
  }

  /** Notices that go by themselves and are due go; the DOM edge calls this at `nextNoticeExpiry`. */
  expireNotices(): void {
    if (this.#notices.expire(this.env.now())) this.#noticesChanged();
  }

  /** When the next notice goes by itself (the page's clock), or null. */
  get nextNoticeExpiry(): number | null {
    return this.#notices.nextExpiry();
  }

  #noticesChanged(): void {
    this.view.notices = this.#notices.shown;
    this.view.pastNotices = this.#notices.past;
    this.env.changed("notices");
  }

  addLog(level: LogEntry["level"], text: string): void {
    this.view.log = [...this.view.log, { level, text }].slice(-MAX_LOG);
    this.env.debug(level, text);
    this.env.changed("log");
  }

  onRestarting(m: EngineRestartingMessage): void {
    this.view.restarting = describeRestarting(m, this.view.encoding);
    this.view.restarted = null;
    this.addLog("error", `engine restarting: ${m.description}`);
    this.env.changed("status");
    this.env.changed("worlds");
  }

  onRestarted(m: EngineRestartedMessage): void {
    this.view.restarting = null;
    const text = describeRestarted(m, this.view.encoding);
    this.view.restarted = text;
    // Shown in the worlds notice until dismissed; the debug log keeps it.
    this.addLog("warning", text);
    this.env.changed("status");
    this.env.changed("worlds");
  }

  /** The player has read the restart's notice. */
  dismissRestarted(): void {
    this.view.restarted = null;
    this.env.changed("worlds");
  }

  onEffect(effect: Effect): void {
    const enc = this.view.encoding;
    switch (effect.effect) {
      case "title":
        this.view.title = decodeBytes(effect.title, enc);
        break;
      case "mainTitle":
        this.view.mainTitle = decodeBytes(effect.title, enc);
        break;
      case "statusText":
        this.view.statusText = decodeBytes(effect.text, enc);
        break;
      case "infoBar":
        this.view.infoBar = effect;
        break;
      case "textRectangle":
        this.view.textRectangle = effect;
        break;
      case "clipboard":
        this.#toClipboard(decodeBytes(effect.text, enc));
        return;
      case "accelerators":
        this.view.accelerators = effect.accelerators;
        this.env.changed("accelerators");
        return;
      case "cursor":
        this.env.controls.cursor(cursorFor(effect.cursor));
        return;
      case "openUrl":
        this.#openUrl(decodeBytes(effect.url, enc));
        return;
      case "outputImage":
        this.env.controls.outputImage(effect.layer, effect.mode, effect.image);
        return;
      case "commandWindow":
        this.#commandWindow(effect.action);
        return;
      case "outputView":
        this.#outputView(effect.action);
        return;
      case "menuCommand":
        this.#menuCommand(effect.command);
        return;
      case "outputFont":
        this.view.outputFont = outputFontFrom(effect);
        this.env.changed("font");
        return;
      case "noEcho": {
        const player = effect.player === true;
        if (effect.on === this.view.noEcho && player === this.view.playerNoEcho) return;
        this.view.noEcho = effect.on;
        this.view.playerNoEcho = player;
        this.history.masked = effect.on;
        this.history.noEcho = player;
        this.env.changed("echo");
        return;
      }
      case "menuFont":
        this.view.menuFontSize = effect.size;
        break;
      case "logFile":
        this.view.logFile = { open: effect.open, path: effect.path };
        this.logDownloads.log(effect.open, effect.path);
        this.env.changed("toggles");
        return;
      case "wrapOutput":
        this.view.wrap = effect.on;
        // The Output page shows the same option: what the World panel holds follows it.
        if (
          this.view.worldOptions !== null &&
          this.view.worldOptions["wrap"] !== (effect.on ? 1 : 0)
        ) {
          this.view.worldOptions = { ...this.view.worldOptions, wrap: effect.on ? 1 : 0 };
          this.env.changed("options");
        }
        this.env.changed("toggles");
        return;
      case "unseenLines":
        if (effect.count === this.view.unseenLines) return;
        this.view.unseenLines = effect.count;
        this.env.changed("unseen");
        return;
      case "forgetCommand":
        this.#forgetCommand();
        return;
      case "inputFont":
      case "sendProgress":
        this.inputTools.onEffect(effect);
        this.env.changed("inputTools");
        return;
      case "window":
        this.env.controls.window?.(effect.action);
        return;
    }
    this.env.changed("effects");
  }

  // --- What scripts change on the page ------------------------------------------------

  /**
   * `OpenBrowser`'s address: opened at once if the browser still counts the
   * player's last click or key press; otherwise kept for the player to click.
   * The engine checked the address; it is checked again here, so the page
   * never opens anything but a web or mail address.
   */
  #openUrl(url: string): void {
    if (!openable(url)) {
      this.addLog("warning", "refused to open an address that is not http, https or mailto");
      return;
    }
    if (this.env.controls.openUrl(url)) return;
    this.view.links = [...this.view.links.filter((u) => u !== url), url].slice(-5);
    this.env.changed("links");
  }

  /** The player opened or dismissed an address a script asked for. */
  dismissLink(url: string): void {
    this.view.links = this.view.links.filter((u) => u !== url);
    this.env.changed("links");
  }

  #commandWindow(action: CommandWindowAction): void {
    const c = this.env.controls;
    const enc = this.view.encoding;
    const now = c.commandLine();
    switch (action.op) {
      case "set": {
        const text = decodeBytes(action.text, enc);
        c.setCommandLine(text, text.length, text.length);
        break;
      }
      case "replaceSelection": {
        const after = pasted(now.text, now.start, now.end, decodeBytes(action.text, enc));
        c.setCommandLine(after.text, after.caret, after.caret);
        break;
      }
      case "select": {
        const sel = editSelection(action.start, action.end, now.text.length, now.end);
        c.setCommandLine(now.text, sel.start, sel.end);
        break;
      }
      case "push":
        this.history.pushed(decodeBytes(action.text, enc));
        c.setCommandLine("", 0, 0);
        break;
      case "clearHistory":
        this.history.clear();
        break;
      case "height":
        c.commandHeight(action.height);
        return;
      case "width":
        c.commandWidth?.(action.width);
        // The line wraps afresh: the engine hears of the new wrap points.
        this.#wrapSent = "";
        break;
    }
    this.commandLineChanged();
  }

  #outputView(action: OutputViewAction): void {
    const c = this.env.controls;
    switch (action.op) {
      case "scroll":
        c.scrollOutput(action.position, action.visible);
        return;
      case "pause":
        c.pauseOutput(action.paused);
        return;
      case "select": {
        const shown = (p: OutputPoint): ShownPoint | null => {
          const line = this.output.byId(p.line);
          if (line === undefined) return null;
          return { line: p.line, offset: bytesToChars(line.text, p.offset, this.view.encoding) };
        };
        const start = shown(action.start);
        const end = shown(action.end);
        if (start !== null && end !== null) c.selectOutput(start, end);
        return;
      }
    }
  }

  #menuCommand(command: PageMenuCommand): void {
    switch (command) {
      case "ClearCommandHistory":
        this.clearCommandHistory();
        return;
      case "RepeatLastCommand":
        this.repeatLastCommand();
        return;
      default:
        this.env.controls.menuCommand(command);
    }
  }

  /** Input > Clear Command History: the history emptied, and the engine told. */
  clearCommandHistory(): void {
    this.history.clear();
    this.commandLineChanged();
  }

  /**
   * Input > Repeat Last Command (`OnRepeatLastCommand`): the newest command
   * in the history sent again; not while the MUD has echo off, where it would
   * go as the password.
   */
  repeatLastCommand(): void {
    if (this.view.noEcho) return;
    const last = this.history.entries[this.history.entries.length - 1];
    if (last !== undefined) this.sendCommand(last);
  }

  /** A world's images, cursor and links go when it closes. */
  #clearScripted(): void {
    const c = this.env.controls;
    c.outputImage("background", 0, null);
    c.outputImage("foreground", 0, null);
    c.cursor("");
    // `SetBackgroundColour`'s colour was the world's; the frame's is the program's and stays.
    c.window?.({ op: "outputBackground", colour: null });
    this.fontFiles.reset();
    this.#fontQueue = [];
    this.#fontAsking = false;
    this.inputTools.worldChanged();
    this.env.changed("inputTools");
    if (this.view.outputFont !== null) {
      this.view.outputFont = null;
      this.env.changed("font");
    }
    if (this.view.links.length > 0) {
      this.view.links = [];
      this.env.changed("links");
    }
    // The titles a script set (`SetTitle`, `SetMainTitle`) were the world's.
    if (this.view.title !== "" || this.view.mainTitle !== "") {
      this.view.title = "";
      this.view.mainTitle = "";
      this.env.changed("effects");
    }
  }

  /**
   * Display > No Command Echo's tick: echo is off for either cause, the
   * MUD's or the player's, as MUSHclient's one flag ticks it.
   */
  get commandEchoOff(): boolean {
    return this.view.noEcho || this.view.playerNoEcho;
  }

  // --- The input line and the output's selection, reported to the engine ------------

  #lineQueued = false;
  #lineSent: { text: string; start: number; end: number; revision: number } | null = null;

  /**
   * The player's setting, or until the player chooses the client's default:
   * dots in the input line while the MUD has echo off. Off (as MUSHclient,
   * whose command window shows what is typed), the line is reported as any
   * line is; on, the engine is told of an empty line. What is sent while echo
   * is off is a secret line in either setting.
   */
  hideTyping = false;

  /** The input line is hidden from scripts now: echo off with the dots setting on. */
  get #lineHidden(): boolean {
    return this.view.noEcho && this.hideTyping;
  }

  /**
   * The input line's text, selection or history may have changed: the
   * engine is told at the next frame, if anything did, with the history only
   * when it changed.
   */
  commandLineChanged(): void {
    if (this.#lineQueued) return;
    this.#lineQueued = true;
    this.env.frame(() => {
      this.#lineQueued = false;
      this.#sendCommandLine();
    });
  }

  #sendCommandLine(): void {
    if (this.view.phase === "idle") return;
    // While the MUD has echo off and the line shows dots, it holds a password
    // the player has chosen to hide: the engine is told of an empty line,
    // never of what is typed or its length. With the typing shown, the line
    // is reported as it stands and marked so (`shown`), as MUSHclient's
    // command window is read by scripts whatever echo is.
    const { text, start, end } = this.#lineHidden
      ? { text: "", start: 0, end: 0 }
      : this.env.controls.commandLine();
    const revision = this.history.revision;
    const last = this.#lineSent;
    const enc = this.view.encoding;
    const wrap = this.#commandWrap(text, end, enc);
    const shown = this.view.noEcho && !this.hideTyping;
    // Whether the line is marked shown is reported again when it changes.
    const wrapKey = JSON.stringify([wrap ?? null, shown]);
    if (
      last !== null &&
      last.text === text &&
      last.start === start &&
      last.end === end &&
      last.revision === revision &&
      wrapKey === this.#wrapSent
    )
      return;
    this.#lineSent = { text, start, end, revision };
    this.#wrapSent = wrapKey;
    this.#post({
      version: PROTOCOL_VERSION,
      kind: "commandLine",
      text: encodeText(text, enc),
      selectionStart: start,
      selectionEnd: end,
      ...(last !== null && last.revision === revision
        ? {}
        : { history: this.history.entries.map((h) => encodeText(h, enc)) }),
      ...(wrap === undefined ? {} : { wrap }),
      ...(shown ? { shown: true } : {}),
    });
  }

  #wrapSent = "";

  /**
   * The input line's wrap for the engine, in bytes of the world's text: where
   * each wrapped line starts, the caret, and the line the caret is on. While
   * echo is off the line is reported empty, so this describes the empty line.
   */
  #commandWrap(
    text: string,
    caret: number,
    enc: Encoding,
  ): { starts: number[]; caret: number; caretLine: number } | undefined {
    const c = this.env.controls;
    if (c.commandWrap === undefined) return undefined;
    const chars = this.#lineHidden ? [0] : c.commandWrap();
    const starts = chars.map((n) => charsToBytes(text, n, enc));
    let line = 0;
    for (let i = 0; i < chars.length; i++) if ((chars[i] as number) <= caret) line = i;
    return { starts, caret: charsToBytes(text, caret, enc), caretLine: line };
  }

  #selectionSent = "";

  /**
   * What is selected in the output, as the edge found it (character offsets
   * into each line as shown), or null: the engine is told when it changes,
   * in byte offsets of the world's text.
   */
  selectionChanged(selection: { start: ShownPoint; end: ShownPoint } | null): void {
    const enc = this.view.encoding;
    const toBytes = (p: ShownPoint): OutputPoint | null => {
      const line = this.output.byId(p.line);
      if (line === undefined) return null;
      const shown = decodeBytes(line.text, enc);
      return { line: p.line, offset: charsToBytes(shown, p.offset, enc) };
    };
    let made: { start: OutputPoint; end: OutputPoint } | null = null;
    if (selection !== null) {
      const start = toBytes(selection.start);
      const end = toBytes(selection.end);
      if (start !== null && end !== null) made = { start, end };
    }
    const key = JSON.stringify(made);
    if (key === this.#selectionSent) return;
    this.#selectionSent = key;
    this.#post({ version: PROTOCOL_VERSION, kind: "selection", selection: made });
  }

  /** Styles still to ask the engine for, and whether a question is waiting for its answer. */
  #fontQueue: { family: string; bold: boolean; italic: boolean }[] = [];
  #fontAsking = false;

  /**
   * Measuring showed whether the browser has the world's output font: when
   * it does not, the engine is asked for the world's font file for each
   * style needed, once each and one question at a time (outputfontfile.ts).
   */
  outputFontMeasured(available: boolean): void {
    if (this.view.phase === "idle") return;
    const font = this.view.outputFont;
    if (font === null) return;
    for (const style of this.fontFiles.wants(font, available)) {
      this.#fontQueue.push({ family: font.name, ...style });
    }
    this.#askFont();
  }

  /**
   * Measuring showed whether the browser has the input font: when it does
   * not, the engine is asked for its file (inputfont.ts), unless it is the
   * output font too, whose file serves both.
   */
  inputFontMeasured(available: boolean): void {
    if (this.view.phase === "idle") return;
    const font = this.inputTools.inputFont;
    if (font === null) return;
    const output = this.view.outputFont;
    if (output !== null && output.name.toLowerCase() === font.name.toLowerCase()) return;
    for (const style of this.inputTools.fontFiles.wants(font, available)) {
      this.#fontQueue.push({ family: font.name, ...style });
    }
    this.#askFont();
  }

  #askFont(): void {
    if (this.#fontAsking) return;
    const next = this.#fontQueue.shift();
    if (next === undefined) return;
    this.#fontAsking = true;
    this.#post({
      version: PROTOCOL_VERSION,
      kind: "fontWanted",
      family: encodeText(next.family, "windows-1252"),
      bold: next.bold,
      italic: next.italic,
    });
  }

  /** The engine's answer about a font file: logged, and a file kept for the DOM edge to register. */
  onFontFile(m: FontFileMessage): void {
    this.#fontAsking = false;
    const step = this.fontFiles.received(m, this.view.outputFont);
    if (step.log !== null) this.addLog(step.register === null ? "warning" : "info", step.log);
    if (step.register !== null) this.env.changed("font");
    const input = this.inputTools.fontFiles.received(m, this.inputTools.inputFont);
    if (input.log !== null) this.addLog(input.register === null ? "warning" : "info", input.log);
    if (input.register !== null) this.env.changed("inputTools");
    this.#askFont();
  }

  /** A sound in a buffer (1 to 10) stopped by itself. */
  soundEnded(buffer: number): void {
    this.#post({ version: PROTOCOL_VERSION, kind: "soundEnded", buffer });
  }

  /**
   * `SetClipboard`'s text: written at once if the browser lets the page
   * (it may, with the page focused and a recent key press or click); else
   * kept for the player to copy with a click, which is the gesture every
   * browser accepts. The script was not waiting and learns nothing.
   */
  #toClipboard(text: string): void {
    void this.env.writeClipboard(text).then((ok) => {
      if (ok) {
        if (this.view.clipboardPending !== null) {
          this.view.clipboardPending = null;
          this.env.changed("clipboard");
        }
        return;
      }
      this.view.clipboardPending = text;
      this.env.changed("clipboard");
    });
  }

  /** The player pressed Copy for the text a script asked to put on the clipboard. */
  async copyPending(): Promise<boolean> {
    const text = this.view.clipboardPending;
    if (text === null) return true;
    const ok = await this.env.writeClipboard(text);
    if (ok) {
      this.view.clipboardPending = null;
      this.env.changed("clipboard");
    }
    return ok;
  }

  /** The player dismissed the offer to copy a script's text. */
  dismissClipboard(): void {
    this.view.clipboardPending = null;
    this.env.changed("clipboard");
  }

  /**
   * A key the page caught, named as MUSHclient names it: sent to the engine
   * if a script bound it. Returns whether it was bound (the page then keeps
   * the key from doing anything else).
   */
  pressAccelerator(key: string): boolean {
    if (!this.view.accelerators.some((a) => a.key === key)) return false;
    this.#post({ version: PROTOCOL_VERSION, kind: "accelerator", key });
    return true;
  }

  /**
   * A key press, for the keys scripts bound: on every platform, so Option
   * with a letter or a digit on a Mac runs what a script bound to it
   * (`pressAccelerator`). Returns whether it was bound.
   */
  pressKey(press: KeyPress): boolean {
    const name = acceleratorName(press);
    return name !== null && this.pressAccelerator(name);
  }

  onSound(sound: SoundCommand): void {
    switch (sound.op) {
      case "play":
        this.env.sound.play(sound.buffer, sound.data, sound.loop, sound.volume, sound.pan);
        break;
      case "adjust":
        this.env.sound.adjust(sound.buffer, sound.volume, sound.pan, sound.loop);
        break;
      case "stop":
        this.env.sound.stop(sound.buffer);
        break;
      case "cancel":
        this.env.sound.cancel();
        break;
    }
  }

  /** The panel's lists and storage usage, through requests. */
  loadPanel(): Promise<PanelModel> {
    return loadPanel(this.requests, this.view.encoding);
  }

  // --- Frames ---------------------------------------------------------------------------

  #schedule(): void {
    if (this.#frameScheduled) return;
    this.#frameScheduled = true;
    this.env.frame(() => this.#frame());
  }

  /**
   * One drawn frame's work: lines within the budget (at most
   * DEFAULT_LINES_PER_FRAME lines and DEFAULT_FRAME_MS milliseconds), the
   * latest pixels of each changed surface, and the latest pointer move.
   */
  #frame(): void {
    this.#frameScheduled = false;
    const began = this.env.now();
    const more = this.output.flush(this.env.output, this.view.encoding, {
      lines: DEFAULT_LINES_PER_FRAME,
      expired: () => this.env.now() - began >= DEFAULT_FRAME_MS,
    });
    this.stats.note("frame", this.env.now() - began, this.output.lastDrawn);
    this.surfaces.flush(this.env.surfaces);
    this.pointer.frame();
    if (more) this.#schedule();
  }
}
