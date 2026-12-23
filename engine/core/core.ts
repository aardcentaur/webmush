// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The engine's core: one task at a time, and inside a task the order in
// which MUSHclient 5.07 processes a line (doc.cpp `DisplayMsg`,
// `StartNewLine`, `AddToLine`; ProcessPreviousLine.cpp), runs triggers
// (`ProcessOneTriggerSequence`, evaluate.cpp `EvaluateTrigger`), handles a
// command (`Execute`, `EvaluateCommand`, `ProcessOneAliasSequence`, `SendMsg`,
// `DoSendMsg`, `SendTo`), fires timers (timers.cpp `CheckTimers`,
// `CheckTimerList`) and calls plugin callbacks (plugins.cpp). Each function
// below names the MUSHclient function it follows; where MUSHclient's
// behaviour comes from Windows rather than its own code, the choice made here
// is stated.

import type { LuaTable, LuaValue } from "../api/vm.ts";
import type {
  ByteString,
  OwnerId,
  PluginHeader,
  PluginModel,
  ResultCode,
  SendTo,
} from "../api/model.ts";
import type {
  Core,
  CoreCancel,
  CoreClock,
  CoreEventLoop,
  CoreFacts,
  CoreOutput,
  CoreTask,
  LogSessionRequest,
  LogSessionStart,
  NoteColours,
  NoteStyle,
  OutputBufferView,
  PageEvent,
  StateSaver,
  WorldLoader,
} from "../api/core.ts";
import type { LogWriter } from "../api/log.ts";
import type { RegexEngine } from "../api/regex.ts";
import type { ScriptHost, ScriptOutcome } from "../api/script.ts";
import type { ScriptSource } from "../../protocol/session.ts";
import type { Link } from "../../protocol/lines.ts";
import type {
  ColourTables,
  CreateDecoder,
  DecodedLine,
  Decoder,
  DecoderEvents,
  DecoderSettings,
  LineEnd,
  TelnetRequest,
} from "../api/net.ts";
import { LINE, OutputBuffer, sameStyle, STYLE_BIT } from "./buffer.ts";
import { type LogFolders, withDefaultExtension, WorldLog } from "./logging.ts";
import type { PhysLine, Style } from "./buffer.ts";
import { PLUGIN_CALLBACKS, WORLD_HANDLERS } from "./callbacks.ts";
import { packetDebugTitle, packetDump, secretPacketHeading } from "./packet-debug.ts";
import { Mapper } from "./mapper.ts";
import { ColourMap } from "./colour-map.ts";
import {
  addOneDay,
  compileItemPattern,
  type OwnerImpl,
  PluginImpl,
  resetTimer,
  spanMs,
  WorldModelImpl,
} from "./model.ts";
import type { AliasItem, ModelContext, TimerItem, TriggerItem } from "./model.ts";
import { JUMP_SIZE, MAX_EXECUTION_DEPTH, MAX_RECENT_LINES, RESULT, SEND_TO } from "./results.ts";
import {
  cString,
  cTrim,
  evaluateSpeedwalk,
  fixSendText,
  fixupEscapeSequences,
  fromBytes,
  matchState,
  SendTextError,
  toBytes,
  wildcardByNumber,
} from "./text.ts";
import type { MatchState } from "./text.ts";

/** Everything the core is made with. */
export interface CoreDeps {
  readonly clock: CoreClock;
  readonly loop: CoreEventLoop;
  readonly scripts: ScriptHost;
  readonly regex: RegexEngine;
  /** Makes the decoder for each connection (engine/net `createDecoder`), and one for each `Simulate`. */
  readonly createDecoder: CreateDecoder;
  /**
   * The decoder's settings apart from the world options the core fills in
   * itself (colour tables, window rows, TLS): engine/net's defaults.
   */
  readonly decoderSettings: DecoderSettings;
  readonly output: CoreOutput;
  readonly saver: StateSaver;
  readonly loader: WorldLoader;
  /** The world's id, from its file (never invented). */
  readonly worldId: string;
  /** MUSHclient's global `TimerInterval` in seconds; 0 (the default) means a check every 0.1 s. */
  readonly timerIntervalSeconds?: number;
  /** MUD lines processed per slice before waiting tasks get a turn. Default 100. */
  readonly sliceLines?: number;
  /** How often saving plugins' state is written besides MUSHclient's own save points. Default five minutes. */
  readonly stateSaveIntervalMs?: number;
  /**
   * Writes the log file. Default: a writer that can open nothing, so
   * `OpenLog` answers that the file could not be opened.
   */
  readonly logWriter?: LogWriter;
  /**
   * The program's folder and the default world and log folders, absolute,
   * each ending in a backslash, for the log's `%E`, `%F` and `%L`. Default:
   * MUSHclient's under `C:\MUSHclient\`.
   */
  readonly folders?: LogFolders;
  /**
   * Whether this world's output or input has the focus (MUSHclient's active
   * view), read when a line starts and when unseen lines are asked for.
   * Default: always.
   */
  readonly focused?: () => boolean;
  /** A high-resolution clock in milliseconds, for time spent matching. Default `performance.now`. */
  readonly highResolutionMs?: () => number;
  /**
   * Whether alias patterns compile as UTF-8 text in a UTF-8 world (a setting
   * of the player's browser, not of the world), read whenever an alias is
   * compiled. Default: never, as in MUSHclient, whose aliases match the
   * command's bytes.
   */
  readonly aliasesUtf8?: () => boolean;
}

/** A writer that can open no file. */
const NO_LOG_WRITER: LogWriter = {
  open: () => null,
  write: () => false,
  flush: () => {},
  close: () => {},
};

/** The world options that are decoder settings, by option name. */
const DECODER_OPTIONS: Readonly<Record<string, keyof DecoderSettings>> = {
  convert_ga_to_newline: "convertGaToNewline",
  carriage_return_clears_line: "carriageReturnClearsLine",
  utf_8: "utf8",
  naws: "naws",
  no_echo_off: "noEchoOff",
  disable_compression: "disableCompression",
  terminal_identification: "terminalIdentification",
  wrap_column: "wrapColumn",
  alternative_inverse: "alternativeInverse",
  custom_16_is_default_colour: "custom16IsDefaultColour",
};

/** `SAMECOLOUR`: `note_text_colour` naming no custom colour. */
const SAMECOLOUR = 65535;

/** Thrown to abandon the task in progress when the module dies. */
class TaskAbandoned extends Error {}

/** Trigger matching state (`m_iStopTriggerEvaluation`). */
const KEEP_EVALUATING = 0;
const STOP_THIS_OWNER = 1;
const STOP_ALL = 2;

/** `iMatch` bits of a trigger's `match_style` (OtherTypes.h). */
const TRIGGER_MATCH = {
  TEXT: 0x0080,
  BACK: 0x0800,
  HILITE: 0x1000,
  UNDERLINE: 0x2000,
  BLINK: 0x4000,
  INVERSE: 0x8000,
} as const;

/** A style's colour-type bits (where its colour came from) and two of their values. */
const COLOUR_TYPE = 0x0300;
const COLOUR_CUSTOM = 0x0100;
const COLOUR_RGB = 0x0200;

/** Script error note colours (stdafx.h): orange-red on black. */
const ERROR_FORE = 0x0045ff;
const RED = 0x0000ff;
const WHITE = 0xffffff;
/** The plugin id MUSHclient's debug summary puts in its links (`!!<id>:triggerlist()`). */
const DEBUG_SUMMARY_ID = "138a692642ab4f9e7a1af63b";
const BLACK = 0x000000;
/** How many times in a row `OnPluginListChanged` may be called again because a plugin changed the list while handling it. */
const MAX_LIST_CHANGED_REPEATS = 20;
const DARK_BLUE = 0x8b0000;

/** One entry of a trigger's styles table (`CPaneStyle`). */
interface StyledRun {
  text: ByteString;
  fore: number;
  back: number;
  style: number;
}

/**
 * A link's `!!<plugin id>:<routine>(<argument>)` (`CMUSHView::OnLButtonUp`):
 * at least 29 characters, starting "!!", ending ")", with a "(" in it; 24
 * hexadecimal digits, then ":", then a routine name (letters, digits, "_"
 * and ".", at least one) up to its "(". The argument is everything between
 * the first "(" and the last ")".
 */
function pluginCallOf(
  action: ByteString,
): { id: string; routine: string; argument: ByteString } | null {
  if (
    action.length < 29 ||
    !action.startsWith("!!") ||
    !action.endsWith(")") ||
    !action.includes("(") ||
    action[26] !== ":"
  )
    return null;
  const id = action.slice(2, 26);
  if (!/^[0-9A-Fa-f]{24}$/.test(id)) return null;
  const rest = action.slice(27);
  const open = rest.indexOf("(");
  const routine = rest.slice(0, open === -1 ? rest.length : open);
  if (!/^[A-Za-z0-9_.]+$/.test(routine)) return null;
  return { id, routine: routine.trimEnd(), argument: rest.slice(open + 1, -1) };
}

/**
 * `CPaneLine::AddStyle`: a run in the same colours and style as the one before
 * it joins that one; any other starts a new run, even one with no text (a
 * colour change just before the line ended), so the first run is always there.
 */
function addStyledRun(styled: StyledRun[], run: StyledRun): void {
  const last = styled[styled.length - 1];
  if (
    last !== undefined &&
    last.fore === run.fore &&
    last.back === run.back &&
    last.style === run.style
  ) {
    last.text += run.text;
  } else {
    styled.push(run);
  }
}

/** A note held back until the current line is done (`m_OutstandingLines`). */
interface OutstandingNote {
  readonly text: ByteString;
  readonly fore: number;
  readonly back: number;
  readonly style: number;
}

/** A queued command (`m_QueuedCommandsList`): echo and log flags with the text. */
interface QueuedCommand {
  readonly text: ByteString;
  readonly echo: boolean;
  readonly log: boolean;
  /** Queued on purpose (a speedwalk), as opposed to waiting behind one. */
  readonly queued: boolean;
  /** Queued while the MUD had echo off: kept nowhere once sent, and not listed. */
  readonly secret: boolean;
}

/** A trigger's script that runs after the line is omitted, with the owner it was found in. */
interface PendingScript {
  readonly owner: OwnerImpl;
  readonly text: ByteString;
  readonly chunkName: ByteString;
  readonly target: DeathTarget;
}

/** A one-shot trigger or alias that matched, with the owner it was found in. */
interface OneShot<T extends TriggerItem | AliasItem> {
  readonly owner: OwnerImpl;
  readonly item: T;
}

/** What to disable after the module died. */
interface DeathTarget {
  readonly owner: OwnerId;
  readonly type: "trigger" | "alias" | "timer" | "callback" | "script";
  readonly name: ByteString;
  /** What error text and the page's notices call it, when that is not `name`. */
  readonly description?: ByteString;
  /** The line a trigger matched, for its error text. */
  readonly line?: ByteString;
}

/** A data task in progress: the bytes from the wire and how far the decoder has had them. */
interface DataWork {
  readonly kind: "data";
  readonly bytes: Uint8Array;
  offset: number;
  started: boolean;
}

/**
 * What the core keeps about one decoder's open line: how many of its bytes
 * are already in the buffer (the decoder reports the whole open line each
 * time), and whether `DisplayMsg`'s kind check is still to be made for the
 * piece being fed.
 */
interface DecoderSink {
  consumed: number;
  needBegin: boolean;
}

/**
 * What started a script (MUSHclient's `eUnknownActionSource` to
 * `eHotspotCallback`, doc.h), as `GetInfo (239)` reports it.
 */
export const ACTION_SOURCE = {
  UNKNOWN: 0,
  USER_TYPING: 1,
  USER_MACRO: 2,
  USER_KEYPAD: 3,
  USER_ACCELERATOR: 4,
  USER_MENU_ACTION: 5,
  TRIGGER_FIRED: 6,
  TIMER_FIRED: 7,
  INPUT_FROM_SERVER: 8,
  WORLD_ACTION: 9,
  LUA_SANDBOX: 10,
  HOTSPOT_CALLBACK: 11,
} as const;

type Work =
  | DataWork
  | Exclude<CoreTask, { readonly kind: "data" }>
  | { readonly kind: "timerCheck" }
  | { readonly kind: "restore"; readonly lastSaved: number | null };

/** A double to a C `int` as the Windows compiler converts it (out of range: the lowest int). */
function cInt(x: number): number {
  const t = Math.trunc(x);
  return t >= -2147483648 && t <= 2147483647 ? t : -2147483648;
}

function asciiLowerTrim(text: ByteString): ByteString {
  return cTrim(text).replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** A Lua return value as MUSHclient's callbacks read it (lua_scripting.cpp). */
function luaTruth(values: readonly LuaValue[]): boolean {
  if (values.length === 0) return true;
  const first = values[0] ?? null;
  if (typeof first === "boolean") return first;
  return luaToNumber(first) !== 0;
}

function luaToNumber(value: LuaValue): number {
  if (typeof value === "number") return Number.isNaN(value) ? 0 : value;
  if (value instanceof Uint8Array) {
    const n = Number(cTrim(fromBytes(value)));
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/** A Lua return value as a string, if Lua's `lua_isstring` says it is one. */
function luaString(values: readonly LuaValue[]): ByteString | null {
  const first = values[0];
  if (first instanceof Uint8Array) return fromBytes(first);
  if (typeof first === "number") return String(first);
  return null;
}

function bytesValue(text: ByteString): Uint8Array {
  return toBytes(text);
}

/** Valid UTF-8 (for `utf_8` worlds: a line with bad UTF-8 is not matched). Returns the bad offset or -1. */
function badUtf8(text: ByteString): number {
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    let need = 0;
    if (c < 0x80) {
      i++;
      continue;
    } else if (c >= 0xc2 && c <= 0xdf) need = 1;
    else if (c >= 0xe0 && c <= 0xef) need = 2;
    else if (c >= 0xf0 && c <= 0xf4) need = 3;
    else return i;
    for (let k = 1; k <= need; k++) {
      const d = text.charCodeAt(i + k);
      if (Number.isNaN(d) || (d & 0xc0) !== 0x80) return i;
    }
    i += need + 1;
  }
  return -1;
}

/**
 * The width of a line of a UTF-8 world as MUSHclient counts it: the length
 * of the text converted to UTF-16 (`MultiByteToWideChar`). So a character
 * outside the Basic Multilingual Plane (four bytes: most emoji) counts two,
 * and every other character one, whatever its width on screen.
 */
function utf8Width(text: ByteString): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c & 0xc0) === 0x80) continue;
    n += c >= 0xf0 ? 2 : 1;
  }
  return n;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** `%A, %B %d, %Y, %#I:%M %p` as MUSHclient formats its connect notes. */
function formatConnectTime(ms: number): string {
  const d = new Date(ms);
  const hour = d.getHours() % 12 === 0 ? 12 : d.getHours() % 12;
  return (
    `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, "0")}, ` +
    `${d.getFullYear()}, ${hour}:${String(d.getMinutes()).padStart(2, "0")} ${
      d.getHours() < 12 ? "AM" : "PM"
    }`
  );
}

function plural(n: number, word: string, suffix = "s"): string {
  return `${n} ${word}${n === 1 ? "" : suffix}`;
}

export class CoreImpl implements Core {
  #model: WorldModelImpl;
  readonly #buffer = new OutputBuffer();
  readonly #deps: CoreDeps;
  readonly #modelContext: ModelContext;
  readonly #intervalMs: number;
  readonly #sliceLines: number;
  readonly #stateSaveIntervalMs: number;

  // Tasks.
  readonly #queue: Work[] = [];
  /** Incoming text left over after a slice: it goes on after any task that arrived meanwhile. */
  #continuation: DataWork | null = null;
  #running = false;
  #posted = false;

  // The connection's decoder, and what the core keeps about its open line.
  #decoder: Decoder | null = null;
  /** The output area's height in lines, from the page; null until it says (the decoder's default). */
  #windowRows: number | null = null;
  /** The output area's width in characters, from the page; null until it says. */
  #windowColumns: number | null = null;
  /** The wrap column is being set by a resize, which sends the window size itself. */
  #resizing = false;
  readonly #mainSink: DecoderSink = { consumed: 0, needBegin: true };
  #linesThisSlice = 0;
  #regex: RegexEngine;

  // MUSHclient's document state.
  #current: OwnerId = null;
  #connectPhase: "closed" | "connecting" | "connected" | "disconnecting" = "closed";
  /** The world was closed: no task runs any more. */
  #worldClosed = false;
  #connectTime = 0;
  /** The address the proxy told for the latest connection (`mudAddress`). */
  #mudAddress: string | null = null;
  #simulating = false;
  #noteColours: NoteColours = { inRgb: false, fore: WHITE, back: BLACK, style: 0 };
  readonly #taskEndListeners: (() => void)[] = [];
  #inTaskEnd = false;
  #recent: ByteString[] = [];
  #outstanding: OutstandingNote[] = [];
  #notesNotWanted = false;
  #loading = false;
  #inSendToScript = true;
  #stopEvaluation = KEEP_EVALUATING;
  #lineOmitted = false;
  #executionDepth = 0;
  /** What started the script now running (`m_iCurrentActionSource`); see `ACTION_SOURCE`. */
  #actionSource: number = ACTION_SOURCE.UNKNOWN;
  /** The callbacks in progress that are not called again from inside themselves (`#notInside`). */
  readonly #inProgress = new Set<string>();
  #inListChanged = false;
  /** The plugin list changed while `OnPluginListChanged` was being called. The plugins are owed one more call. */
  #listChangedPending = false;
  /** How many times in a row the plugins have been called again for that reason. */
  #listChangedRepeats = 0;
  /**
   * The MUD has turned echo off (telnet's WILL ECHO): what is typed is a
   * password, and WebMUSH's rules for a secret line apply.
   */
  #noEcho = false;
  /**
   * The player turned the command echo off with Display > No Command Echo
   * while the MUD had not: commands are handled as usual but not echoed, and
   * typed ones are kept out of the history unless the world always records
   * it. MUSHclient keeps both causes in one flag (`m_bNoEcho`); WebMUSH keeps
   * them apart so that only the MUD's cause makes a line secret.
   */
  #playerNoEcho = false;
  /** A secret line (typed while echo was off) is being handled: everything it sends is secret. */
  #secretLine = 0;
  #history: ByteString[] = [];
  #omitFromHistory = false;
  #queued: QueuedCommand[] = [];
  #queueTimer: CoreCancel | null = null;
  #mudStyle: { fore: number; back: number; flags: number; link: Link | null } = {
    fore: 0xc0c0c0,
    back: 0,
    flags: 0,
    link: null,
  };
  #noteStyle: NoteStyle | null = null;
  #utf8Errors = 0;
  #lastCommandSent = "";
  #lastCommandCount = 0;
  #unique = 0;
  #timerSequence = 0;
  readonly #failedWorldHandlers = new Set<string>();

  // Counters: per connection (reset when one is made) and for the session.
  #linesReceived = 0;
  #newlinesReceived = 0;
  #linesSent = 0;
  #triggersMatched = 0;
  #aliasesMatched = 0;
  #timersFired = 0;
  #triggersMatchedTotal = 0;
  #aliasesMatchedTotal = 0;
  #timersFiredTotal = 0;
  #triggersEvaluated = 0;
  #aliasesEvaluated = 0;
  #bytesIn = 0;
  #bytesOut = 0;
  /** Compression counts of the connections' decoders before the present one. */
  #compressedBefore = 0;
  #inflatedBefore = 0;
  #inflateMsBefore = 0;
  /** Whole seconds connected in past connections (`m_tsConnectDuration`). */
  #connectedBefore = 0;
  #mccpVersion = 0;
  /** Packets received and sent since a connection was last asked for (`m_iInputPacketCount`, `m_iOutputPacketCount`). */
  #packetsIn = 0;
  #packetsOut = 0;
  /** The data of the last subnegotiation since connecting (`m_IAC_subnegotiation_data`). */
  #lastSubnegotiation: ByteString = "";
  /** The line count when IAC GA or IAC EOR last arrived (`m_last_line_with_IAC_GA`). */
  #lastGoAheadLine = 0;
  /** No reconnect is wanted: true until a connection is asked for, and after one is closed or fails (`m_bDisconnectOK`). */
  #disconnectOk = true;
  /** Packet debugging (`m_bDebugIncomingPackets`). */
  #debugPackets = false;
  /** Lines started while the world had no focus, since it last had it (`m_new_lines`). */
  #unseenLines = 0;
  #wasFocused = true;

  // Timers and saving.
  #lastTimerCheck: number;
  #lastTick: number;
  #lastStateSave: number;
  #clockHandle: CoreCancel | null = null;

  /** The log file (`m_logfile` and the code around it). */
  readonly #log: WorldLog;
  /** `m_bTrace`. */
  #tracing = false;
  /** `m_CustomEntityMap`. */
  readonly #entities = new Map<ByteString, ByteString>();

  // The module's death.
  #dead: { target: DeathTarget | null } | null = null;
  #lastSaved: number | null = null;
  readonly #mapper = new Mapper();
  readonly #colourMap = new ColourMap();

  constructor(deps: CoreDeps) {
    const self = this;
    this.#deps = deps;
    const interval = deps.timerIntervalSeconds ?? 0;
    this.#intervalMs = interval === 0 ? 100 : interval * 1000;
    this.#sliceLines = deps.sliceLines ?? 100;
    this.#stateSaveIntervalMs = deps.stateSaveIntervalMs ?? 5 * 60 * 1000;
    this.#regex = deps.regex;
    this.#modelContext = {
      get regex(): RegexEngine {
        return self.#regex;
      },
      utf8: () => this.#model.options.on("utf_8"),
      aliasesUtf8: () => this.#deps.aliasesUtf8?.() ?? false,
      now: () => this.#deps.clock.now(),
      unique: () => ++this.#unique,
      nextTimerSequence: () => this.#timerSequence++,
    };
    this.#model = this.#newModel();
    this.#log = new WorldLog({
      writer: deps.logWriter ?? NO_LOG_WRITER,
      now: () => this.#deps.clock.now(),
      on: (name) => this.#model.options.on(name),
      text: (name) => this.#model.options.text(name),
      echoColour: () => {
        const i = this.#model.options.num("echo_colour");
        return i === 0 ? null : (this.#model.customText[i - 1] ?? null);
      },
      folders: deps.folders ?? {
        program: "C:\\MUSHclient\\",
        worlds: "C:\\MUSHclient\\worlds\\",
        logs: "C:\\MUSHclient\\logs\\",
      },
      warn: (message) => this.#colourNote(message, WHITE, RED),
      changed: () => this.#deps.output.logChanged?.(this.#log.isOpen, this.#log.name),
    });
    const now = deps.clock.now();
    this.#lastTimerCheck = now;
    this.#lastTick = now;
    this.#lastStateSave = now;
    this.#startNewLine(true, 0);
  }

  /** A fresh world model whose option changes the core hears of. */
  #newModel(): WorldModelImpl {
    const model = new WorldModelImpl(this.#deps.worldId, this.#modelContext);
    model.options.onChange = (name) => this.#optionChanged(name);
    return model;
  }

  // ================================================================ faces

  get model(): WorldModelImpl {
    return this.#model;
  }

  get buffer(): OutputBufferView {
    return this.#buffer;
  }

  get mapper(): Mapper {
    return this.#mapper;
  }

  get colourMap(): ColourMap {
    return this.#colourMap;
  }

  /** Whether a trigger's or an alias's pattern compiles with PCRE's UTF-8 option now. */
  patternsUtf8(type: "trigger" | "alias"): boolean {
    const utf8 = this.#model.options.on("utf_8");
    return type === "trigger" ? utf8 : utf8 && (this.#deps.aliasesUtf8?.() ?? false);
  }

  /**
   * The rule for alias patterns in a UTF-8 world changed: in a UTF-8 world
   * every alias of the world and of each plugin is compiled again by the new
   * rule, and the player is told of any that no longer compiles. In a world
   * that is not UTF-8 the rule makes no difference, and nothing is compiled.
   */
  aliasesUtf8Changed(): void {
    if (!this.#model.options.on("utf_8")) return;
    for (const owner of [this.#model, ...this.#model.plugins]) {
      for (const { item, failure } of owner.aliases.recompile()) {
        const where = owner.id === null ? "" : ` (plugin ${owner.id})`;
        this.#colourNote(
          `The alias ${this.#itemLabel(item)}${where} no longer compiles and will match nothing: ` +
            `${failure.message} at offset ${failure.offset}.`,
          WHITE,
          RED,
        );
      }
    }
  }

  /** `Reset`: ANSI code 0 for the MUD text that follows (WebMUSH has no MXP to switch off). */
  resetStyle(): void {
    this.#decoder?.resetStyle?.();
  }

  get currentOwner(): OwnerId {
    return this.#current;
  }

  get connected(): boolean {
    return this.#connectPhase === "connected";
  }

  get facts(): CoreFacts {
    const core = this;
    const stats = () => this.#decoder?.stats;
    return {
      get logFileName() {
        return core.#log.name;
      },
      get lastLogFlush() {
        return core.#log.lastFlush;
      },
      get connectPhase() {
        // MUSHclient's `m_iConnectPhase`: 0 not connected, 3 connecting to
        // the MUD, 9 connected, 10 disconnecting.
        switch (core.#connectPhase) {
          case "connecting":
            return 3;
          case "connected":
            return 9;
          case "disconnecting":
            return 10;
          default:
            return 0;
        }
      },
      get linesReceived() {
        return core.#linesReceived;
      },
      get newlinesReceived() {
        return core.#newlinesReceived;
      },
      get linesSent() {
        return core.#linesSent;
      },
      get bytesReceived() {
        return core.#bytesIn;
      },
      get bytesSent() {
        return core.#bytesOut;
      },
      get compressedBytes() {
        return core.#compressedBefore + (stats()?.compressedBytes ?? 0);
      },
      get uncompressedBytes() {
        return core.#inflatedBefore + (stats()?.inflatedBytes ?? 0);
      },
      get compressionMs() {
        return core.#inflateMsBefore + (stats()?.inflateMs ?? 0);
      },
      get mccpVersion() {
        const now = stats()?.mccpVersion ?? 0;
        return now !== 0 ? now : core.#mccpVersion;
      },
      get compressing() {
        return core.#decoder?.compressing ?? false;
      },
      get queue() {
        // A line queued while echo was off (a password) is not shown.
        return core.#queued.filter((q) => !q.secret).map((q) => q.text);
      },
      get executionDepth() {
        return core.#executionDepth;
      },
      get recentLines() {
        return [...core.#recent];
      },
      get connectTime() {
        return core.#connectTime;
      },
      get mudAddress() {
        return core.#mudAddress;
      },
      get connectedBefore() {
        return core.#connectedBefore;
      },
      get connectDuration() {
        if (core.#connectPhase !== "connected") return 0;
        return Math.floor((core.#deps.clock.now() - core.#connectTime) / 1000);
      },
      get connecting() {
        return core.#connectPhase === "connecting";
      },
      get lastCommandSent() {
        return core.#lastCommandSent;
      },
      get noEcho() {
        return core.#noEcho;
      },
      get playerNoEcho() {
        return core.#playerNoEcho;
      },
      get simulating() {
        return core.#simulating;
      },
      get lineOmitted() {
        return core.#lineOmitted;
      },
      get utf8Errors() {
        return core.#utf8Errors;
      },
      get triggersEvaluated() {
        return core.#triggersEvaluated;
      },
      get triggersMatched() {
        return core.#triggersMatchedTotal;
      },
      get aliasesEvaluated() {
        return core.#aliasesEvaluated;
      },
      get aliasesMatched() {
        return core.#aliasesMatchedTotal;
      },
      get timersFired() {
        return core.#timersFiredTotal;
      },
      get triggersMatchedThisConnection() {
        return core.#triggersMatched;
      },
      get aliasesMatchedThisConnection() {
        return core.#aliasesMatched;
      },
      get timersFiredThisConnection() {
        return core.#timersFired;
      },
      get noteColours() {
        return { ...core.#noteColours };
      },
      get noteStyle() {
        return core.#currentNoteStyle();
      },
      get packetsReceived() {
        return core.#packetsIn;
      },
      get packetsSent() {
        return core.#packetsOut;
      },
      get lastSubnegotiation() {
        return core.#lastSubnegotiation;
      },
      get lastGoAheadLine() {
        return core.#lastGoAheadLine;
      },
      get disconnectOk() {
        return core.#disconnectOk;
      },
      get debugPackets() {
        return core.#debugPackets;
      },
      get logPosition() {
        return core.#log.position;
      },
      get unseenLines() {
        core.#observeFocus();
        return core.#unseenLines;
      },
    };
  }

  /**
   * Reads the focus; a change to focused is the view being activated, which
   * clears the unseen lines (`CMUSHView::OnActivateView`). Returns the focus.
   */
  #observeFocus(): boolean {
    const focused = this.#deps.focused?.() ?? true;
    if (focused && !this.#wasFocused) this.#unseenLines = 0;
    this.#wasFocused = focused;
    return focused;
  }

  /**
   * `PlaySoundFile`: the first plugin with `OnPluginPlaySound` plays it
   * instead (whatever it returns); while that runs, a sound it asks for is
   * not offered to plugins again. True when a plugin took it.
   */
  playSoundByPlugin(file: ByteString): boolean {
    return this.#notInside("OnPluginPlaySound", false, () =>
      this.#firstCallback("OnPluginPlaySound", [bytesValue(file)]),
    );
  }

  /** A sound the world plays itself (a trigger's, the bell's, new activity): a plugin's, or the page's. */
  #playSound(file: ByteString): void {
    if (!this.playSoundByPlugin(file)) this.#deps.output.sound(file);
  }

  /** `SetVariable` was called: noted until the world is saved. */
  variableSet(): void {
    this.#model.variablesChanged = true;
  }

  /** The Edit menu's "Debug Packets" (`OnEditDebugincomingpackets`). */
  setDebugPackets(on: boolean): void {
    this.#debugPackets = on;
  }

  /**
   * `Debug_Packets`: each piece of the dump to the first plugin with
   * `OnPluginPacketDebug`, or else appended to the packet debug notepad.
   * Not re-entered: what a plugin sends from inside its handler is not
   * dumped (MUSHclient would recurse). A packet carrying a secret line (a
   * password) is shown by its heading alone, without its bytes or their
   * count; whether it is secret is the line's own flag, not the echo state
   * when the packet goes (a queued line may go after echo is back on).
   */
  #dumpPacket(caption: string, data: ByteString, number: number, secret = false): void {
    if (this.#dead !== null) return;
    this.#notInside("OnPluginPacketDebug", undefined, () => {
      const now = this.#deps.clock.now();
      const shown = secret
        ? [secretPacketHeading(caption, number, now)]
        : packetDump(caption, data, number, now);
      const title = packetDebugTitle(this.#model.options.text("name"));
      for (const piece of shown) {
        if (!this.#firstCallback("OnPluginPacketDebug", [bytesValue(piece)])) {
          this.#deps.output.notepad("append", title, piece);
        }
      }
    });
  }

  /**
   * What started the script now running, as MUSHclient records it
   * (`m_iCurrentActionSource`, read by `GetInfo (239)`): one of
   * `ACTION_SOURCE`'s numbers.
   */
  get actionSource(): number {
    return this.#actionSource;
  }

  /**
   * Runs `body` with `source` as what started it, and puts the record back
   * afterwards, also when `body` throws. Calls that leave it alone (plugin
   * callbacks, aliases, `Execute`) see the source of the run they are in.
   */
  withActionSource<T>(source: number, body: () => T): T {
    const saved = this.#actionSource;
    this.#actionSource = source;
    try {
      return body();
    } finally {
      this.#actionSource = saved;
    }
  }

  runAs<T>(owner: OwnerId, body: () => T): T {
    const saved = this.#current;
    this.#current = owner;
    try {
      return body();
    } finally {
      this.#current = saved;
    }
  }

  onTaskEnd(listener: () => void): () => void {
    const entry = (): void => listener();
    this.#taskEndListeners.push(entry);
    return () => {
      const i = this.#taskEndListeners.indexOf(entry);
      if (i >= 0) this.#taskEndListeners.splice(i, 1);
    };
  }

  /** The end-of-task listeners, in order, once; never re-entered. */
  #taskEnded(): void {
    if (this.#inTaskEnd) return;
    this.#inTaskEnd = true;
    let failure: { error: unknown } | null = null;
    try {
      for (const listener of [...this.#taskEndListeners]) {
        try {
          listener();
        } catch (error) {
          if (error instanceof TaskAbandoned) this.#recoverFromAbandon();
          else if (failure === null) failure = { error };
        }
      }
    } finally {
      this.#inTaskEnd = false;
    }
    if (failure !== null) throw failure.error;
  }

  pending(): number {
    return this.#queue.length + (this.#continuation === null ? 0 : 1);
  }

  /**
   * `CMUSHView::OnDraw`: `OnPluginDrawOutputWindow` in every plugin with the
   * first line drawn (from 1), the scroll position less `pixel_offset`, and
   * an empty string, so plugins can keep miniwindows in step with the text.
   */
  outputDrawn(firstLine: number, offset: number): void {
    this.#allCallback("OnPluginDrawOutputWindow", [firstLine, offset, bytesValue("")]);
  }

  /**
   * `CMUSHView::OnActivateView` and `CSendView::OnActivateView` (the world's
   * handler, then the plugins), `CSendView::NotifyPluginCommandChanged`,
   * `CSendView::NotifyPluginCommandSelectionChanged` (not re-entered),
   * `CMUSHView::NotifySelectionChanged` (only while the world has a script
   * engine, which it has while its scripting is enabled),
   * `CMUSHView::OnSize`, and the end of `CMUSHclientDoc::GamePreferences` in
   * Fiendish's MUSHclient.
   */
  pageEvent(event: PageEvent): void {
    switch (event) {
      case "getFocus":
        this.#worldHandler(WORLD_HANDLERS.getFocus);
        this.#allCallback("OnPluginGetFocus", []);
        return;
      case "loseFocus":
        this.#worldHandler(WORLD_HANDLERS.loseFocus);
        this.#allCallback("OnPluginLoseFocus", []);
        return;
      case "commandChanged":
        this.#allCallback("OnPluginCommandChanged", []);
        return;
      case "commandSelectionChanged":
        this.#notInside("OnPluginCommandSelectionChanged", undefined, () =>
          this.#allCallback("OnPluginCommandSelectionChanged", []),
        );
        return;
      case "selectionChanged":
        if (this.#model.options.on("enable_scripts")) {
          this.#allCallback("OnPluginSelectionChanged", []);
        }
        return;
      case "outputResized":
        this.#allCallback("OnPluginWorldOutputResized", []);
        return;
      case "worldSettingsChanged":
        this.#allCallback("OnPluginWorldSettingsChanged", []);
        return;
    }
  }

  mouseMoved(x: number, y: number, window: ByteString): void {
    this.#allCallback("OnPluginMouseMoved", [x, y, bytesValue(window)]);
  }

  /**
   * `TabCompleteOneLine`: `OnPluginTabComplete` in every plugin, each given
   * the word as the one before it left it and able to replace it.
   */
  pluginTabComplete(word: ByteString): ByteString {
    return this.#chainCallback("OnPluginTabComplete", word);
  }

  /**
   * The output area's size in characters changed (MUSHclient's `OnSize`).
   * With `auto_wrap_window_width` on, the wrap column follows the width,
   * kept from 20 to 500 (`AutoWrapWindowWidth`). Then, while connected, the
   * window size goes to the MUD if it asked for window sizes, on every
   * change of either number even when the wrap column stays
   * (`SendWindowSizes`, called from `OnSize`): the width sent is always the
   * wrap column, the height the output area's rows. Kept for every later
   * connection.
   */
  setWindowSize(columns: number, rows: number): void {
    const whole = (n: number): boolean => Number.isInteger(n) && n >= 1 && n <= 0xffff;
    if (!whole(columns) || !whole(rows)) return;
    if (columns === this.#windowColumns && rows === this.#windowRows) return;
    this.#windowColumns = columns;
    this.#windowRows = rows;
    const o = this.#model.options;
    this.#resizing = true;
    try {
      this.#autoWrapWindowWidth();
    } finally {
      this.#resizing = false;
    }
    const decoder = this.#decoder;
    if (decoder === null) return;
    const wrap = o.num("wrap_column");
    const now = decoder.settings;
    // A changed setting sends the size itself; an unchanged one is sent here.
    if (now.wrapColumn !== wrap || now.windowRows !== rows) {
      decoder.configure({ wrapColumn: wrap, windowRows: rows });
    } else {
      decoder.windowSize(wrap, rows);
    }
  }

  /**
   * `AutoWrapWindowWidth`: with `auto_wrap_window_width` on and the output
   * area's width known, the wrap column becomes that width in characters,
   * kept from 20 to 500. Setting the option itself does nothing more
   * (MUSHclient's option table gives it no fix-up), and turning it off
   * leaves the column as it is; MUSHclient computes the column when its
   * view is sized, which is also after a world file is opened.
   */
  #autoWrapWindowWidth(): void {
    const columns = this.#windowColumns;
    const o = this.#model.options;
    if (columns === null || !o.on("auto_wrap_window_width")) return;
    const wrap = Math.min(500, Math.max(20, columns));
    if (wrap !== o.num("wrap_column")) o.setNumber("wrap_column", wrap);
  }

  /**
   * `TextRectangle` (methods_output.cpp): the wrap column is worked out again
   * from the output area's width in characters as last reported
   * (`AutoWrapWindowWidth`), so turning `auto_wrap_window_width` on and then
   * calling it takes effect at once; then the window size goes to the MUD
   * if it asked for window sizes (`SendWindowSizes`), changed or not. The
   * page reports the width inside the new rectangle afterwards, and that
   * report sets the column again.
   */
  textRectangleChanged(): void {
    const rows = this.#windowRows;
    if (this.#windowColumns === null || rows === null) return;
    const o = this.#model.options;
    const before = o.num("wrap_column");
    // A changed wrap column reaches the decoder through the option, which sends the size.
    this.#autoWrapWindowWidth();
    if (o.num("wrap_column") === before) this.#decoder?.windowSize(before, rows);
  }

  // ================================================================ tasks

  submit(task: CoreTask): void {
    if (task.kind === "data") {
      this.#queue.push({ kind: "data", bytes: task.bytes, offset: 0, started: false });
    } else {
      this.#queue.push(task);
    }
    this.#schedule();
  }

  restored(lastSaved: number | null, regex?: RegexEngine): void {
    if (regex !== undefined) this.#regex = regex;
    this.#queue.push({ kind: "restore", lastSaved });
    this.#schedule();
  }

  /** Starts the regular timer check (every 40 ms, as MUSHclient's tick timer). */
  #startClock(): void {
    if (this.#clockHandle !== null) return;
    const tick = (): void => {
      this.#clockHandle = this.#deps.loop.after(40, tick);
      // A timer check is a task like any other: it waits its turn.
      if (!this.#queue.some((w) => w.kind === "timerCheck")) {
        this.#queue.push({ kind: "timerCheck" });
        this.#schedule();
      }
    };
    this.#clockHandle = this.#deps.loop.after(40, tick);
  }

  #schedule(): void {
    if (this.#posted || this.#running) return;
    this.#posted = true;
    this.#deps.loop.post(() => {
      this.#posted = false;
      this.#pump();
    });
  }

  /** Runs one task (or one slice of a long one), then yields to the event loop. */
  #pump(): void {
    if (this.#running) return;
    let work: Work | undefined;
    const first = this.#queue[0];
    if (this.#continuation !== null && (first === undefined || first.kind === "data")) {
      work = this.#continuation;
      this.#continuation = null;
    } else {
      work = this.#queue.shift();
    }
    if (work === undefined) return;
    this.#running = true;
    try {
      this.#runWork(work);
    } catch (error) {
      if (!(error instanceof TaskAbandoned)) throw error;
      this.#afterAbandon(work);
    } finally {
      this.#running = false;
      this.#flushLines();
      if (this.#queue.length > 0 || this.#continuation !== null) this.#schedule();
      this.#taskEnded();
    }
  }

  #runWork(work: Work): void {
    // A closed world does nothing more (MUSHclient deletes the document).
    if (this.#worldClosed) return;
    switch (work.kind) {
      case "data":
        this.#runData(work);
        return;
      case "command":
        if (work.origin === "link") this.#linkCommand(work.text, work.noteLine === true);
        else if (work.origin === "macro") {
          this.withActionSource(ACTION_SOURCE.USER_MACRO, () =>
            this.#typedCommand(work.text, false, true),
          );
        } else {
          this.withActionSource(ACTION_SOURCE.USER_TYPING, () =>
            this.#typedCommand(work.text, work.secret === true),
          );
        }
        return;
      case "connected":
        this.#mudAddress = work.address ?? null;
        this.#onConnected();
        return;
      case "disconnected":
        this.#wireClosed();
        return;
      case "connect":
        this.connect();
        return;
      case "disconnect":
        this.disconnect();
        return;
      case "page":
        work.run();
        return;
      case "start":
        this.#onStart();
        return;
      case "close":
        this.#onClose();
        return;
      case "timerCheck":
        this.#timerFallback(true);
        return;
      case "restore":
        this.#onRestore(work.lastSaved);
        return;
    }
  }

  #flushLines(): void {
    this.#buffer.openCurrent();
    const changes = this.#buffer.takeChanges();
    if (changes.length > 0) this.#deps.output.lines(this.#colourMap.translateChanges(changes));
  }

  // ================================================================ data from the MUD

  /**
   * One chunk from the wire (`ReceiveMsg`, then `DisplayMsg` per
   * decompressed chunk), in slices of whole lines: when a slice's quota of
   * lines is done the core yields to the event loop; a task that arrived
   * meanwhile (a typed command) runs next, then the rest of the text, before
   * any later data.
   */
  #runData(work: DataWork): void {
    if (!work.started) {
      work.started = true;
      // MUSHclient checks timers on every packet, before processing it.
      this.#timerFallback(false);
    }
    const decoder = this.#decoder;
    // Bytes come only while connected; without a decoder there is nothing to read them.
    if (decoder === null) return;
    const bytes = work.bytes;
    if (work.offset === 0) {
      this.#bytesIn += bytes.length;
      this.#packetsIn++;
    }
    this.#linesThisSlice = 0;
    while (work.offset < bytes.length) {
      // Feed up to the line ending that completes this slice's quota.
      let end = work.offset;
      let need = Math.max(1, this.#sliceLines - this.#linesThisSlice);
      while (end < bytes.length && need > 0) {
        if (bytes[end] === 0x0a) need--;
        end++;
      }
      this.#feed(decoder, this.#mainSink, bytes.subarray(work.offset, end));
      work.offset = end;
      if (this.#linesThisSlice >= this.#sliceLines && work.offset < bytes.length) {
        // Yield to the event loop so that what arrived meanwhile (a typed
        // command) can be queued and take its turn before the rest.
        this.#continuation = work;
        return;
      }
    }
  }

  /**
   * One piece of MUD data through a decoder (`DisplayMsg`): the kind check
   * before its first text, then its lines, then `OnPluginPartialLine` if the
   * current line changed.
   */
  #feed(decoder: Decoder, sink: DecoderSink, bytes: Uint8Array): void {
    const lineAtStart = this.#buffer.current;
    const textAtStart = lineAtStart?.text ?? "";
    sink.needBegin = true;
    decoder.feed(bytes);
    const current = this.#buffer.current;
    if (current !== undefined && (current !== lineAtStart || current.text !== textAtStart)) {
      this.#partialLine(current);
    }
  }

  /** The decoder's settings: engine/net's defaults with this world's options and colours. */
  #decoderSettings(): DecoderSettings {
    const o = this.#model.options;
    const base = this.#deps.decoderSettings;
    return {
      ...base,
      convertGaToNewline: o.on("convert_ga_to_newline"),
      carriageReturnClearsLine: o.on("carriage_return_clears_line"),
      utf8: o.on("utf_8"),
      naws: o.on("naws"),
      noEchoOff: o.on("no_echo_off"),
      disableCompression: o.on("disable_compression"),
      terminalIdentification: toBytes(o.text("terminal_identification")),
      wrapColumn: o.num("wrap_column"),
      windowRows: this.#windowRows ?? base.windowRows,
      alternativeInverse: o.on("alternative_inverse"),
      custom16IsDefaultColour: o.on("custom_16_is_default_colour"),
      // Tabs are expanded here, where lines are wrapped (AddToLine).
      tabs: "pass",
      colours: this.#colourTables(),
    };
  }

  /**
   * The world's colour tables for a decoder: its own ANSI and custom
   * colours (`m_normalcolour`, `m_boldcolour`, `m_customtext`,
   * `m_customback`, which MUSHclient's ANSI handling reads as each colour
   * code arrives), copied so that a later change reaches a decoder only
   * through `configure`.
   */
  #colourTables(): ColourTables {
    const m = this.#model;
    return {
      ...this.#deps.decoderSettings.colours,
      normal: [...m.ansiNormal],
      bold: [...m.ansiBold],
      customText: [...m.customText],
      customBack: [...m.customBack],
    };
  }

  /** The world's colours changed: the connection's decoder uses them from its next byte. */
  #coloursChanged(): void {
    this.#decoder?.configure({ colours: this.#colourTables() });
  }

  /**
   * A world option that is also a decoder setting changed: the connection's
   * decoder is told, as MUSHclient's own byte loop reads the option each
   * time.
   */
  #optionChanged(name: string): void {
    if (name === "speed_walk_delay") this.#changeQueueRate();
    const decoder = this.#decoder;
    if (decoder === null || (this.#resizing && name === "wrap_column")) return;
    const settings = this.#decoderSettings();
    const key = DECODER_OPTIONS[name];
    if (key === undefined) return;
    decoder.configure({ [key]: settings[key] } as Partial<DecoderSettings>);
  }

  #makeDecoder(sink: DecoderSink): Decoder {
    return this.#deps.createDecoder(this.#decoderSettings(), this.#decoderEvents(sink));
  }

  /** What the decoder calls: MUSHclient's byte loop's moments, in stream order. */
  #decoderEvents(sink: DecoderSink): DecoderEvents {
    return {
      lineOpen: (line: DecodedLine) => this.#guard(() => this.#mudText(sink, line), undefined),
      lineFinished: (line: DecodedLine, end: LineEnd) =>
        this.#guard(() => this.#lineFinished(sink, line, end), undefined),
      // Plugins hear of it first; the decoder then ends the line if the world converts it.
      goAhead: () =>
        this.#guard(() => {
          this.#lastGoAheadLine = this.#buffer.totalLines();
          this.#allCallback("OnPlugin_IAC_GA", []);
        }, undefined),
      negotiation: () => {},
      telnetRequest: (option: number, request: TelnetRequest): boolean =>
        this.#guard(() => this.#telnetRequest(option, request), false),
      subnegotiation: (option: number, data: Uint8Array) =>
        this.#guard(() => {
          const text = fromBytes(data);
          if (option === 102) {
            this.#allCallback("OnPluginTelnetOption", [bytesValue(cString(text))]);
          }
          this.#allCallback("OnPluginTelnetSubnegotiation", [option, bytesValue(text)]);
        }, undefined),
      subnegotiationData: (_option: number, data: Uint8Array) => {
        this.#lastSubnegotiation = fromBytes(data);
      },
      send: (bytes: Uint8Array) => this.#sendRaw(bytes),
      echo: (on: boolean) => {
        const was = this.#noEcho;
        this.#noEcho = !on;
        // Echo back on clears MUSHclient's one flag whatever set it, so the
        // player's No Command Echo goes too (Phase_WONT).
        if (on) this.#playerNoEcho = false;
        if (was !== this.#noEcho) this.#deps.output.echoChanged?.(this.#noEcho);
      },
      // A beep plays the world's beep sound; with none MUSHclient asks
      // Windows for its own alert sound, which WebMUSH has not got.
      bell: () =>
        this.#guard(() => {
          const sound = this.#model.options.text("beep_sound");
          if (this.#model.options.on("enable_beeps") && sound !== "") this.#playSound(sound);
        }, undefined),
      compressionStarted: () => {},
      compressionEnded: () => {},
      streamError: (error) =>
        this.#guard(() => {
          // MUSHclient closes the world.
          this.#colourNote(error.message, WHITE, RED);
          this.#deps.output.disconnect();
        }, undefined),
      packet: (bytes: Uint8Array): Uint8Array | undefined =>
        this.#guard(() => {
          const text = fromBytes(bytes);
          // The raw log has what came from the MUD, before any plugin can change it.
          if (sink === this.#mainSink) this.#log.raw(text);
          if (this.#dead !== null) return undefined;
          if (this.#debugPackets) this.#dumpPacket("Incoming", text, this.#packetsIn);
          const result = this.withActionSource(ACTION_SOURCE.INPUT_FROM_SERVER, () =>
            this.#chainCallback("OnPluginPacketReceived", text),
          );
          return result === text ? undefined : toBytes(result);
        }, undefined),
    };
  }

  /**
   * Runs a decoder event's work. If the module dies during it, the state is
   * put right at once and the decoder goes on (an exception must not unwind
   * through it): later lines of the same data are shown as plain text.
   */
  #guard<T>(run: () => T, fallback: T): T {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof TaskAbandoned)) throw error;
      this.#recoverFromAbandon();
      return fallback;
    }
  }

  #telnetRequest(option: number, request: TelnetRequest): boolean {
    const args = [option, bytesValue(request)];
    if (request === "WILL" || request === "DO") {
      return this.#firstTrueCallback("OnPluginTelnetRequest", args);
    }
    this.#allCallback("OnPluginTelnetRequest", args);
    return false;
  }

  /** A line ending from the decoder. */
  #lineFinished(sink: DecoderSink, line: DecodedLine, end: LineEnd): void {
    if (end === "interrupted") {
      // A note or an echo is ending the line; the core ends it itself.
      this.#mudText(sink, line);
      sink.consumed = 0;
      return;
    }
    this.#mudText(sink, line);
    if (sink.needBegin) {
      sink.needBegin = false;
      this.#beginOutput(0);
    }
    // A colour change after the last text (`ESC[0m` just before the line
    // feed) is a style with no text at the line's end, kept there, and the
    // colour the next line starts in (`InterpretANSIcode`'s `AddStyle`).
    const tail = line.runs[line.runs.length - 1];
    if (tail !== undefined && tail.length === 0) {
      this.#mudStyle = { fore: tail.fore, back: tail.back, flags: tail.flags, link: tail.link };
      this.#setStyle(tail.fore, tail.back, tail.flags, tail.link);
    }
    sink.consumed = 0;
    this.#linesReceived++;
    this.#linesThisSlice++;
    this.#startNewLine(true, 0);
    this.#setNewLineColour(0);
  }

  /**
   * The part of the decoder's line that is not yet in the buffer, added in
   * its runs' styles (`AddToLine`, which wraps). Tabs are expanded here,
   * where the wrapping is.
   */
  #mudText(sink: DecoderSink, line: DecodedLine): void {
    const text = fromBytes(line.text);
    if (text.length <= sink.consumed) {
      // A carriage return cleared the open line: what is shown stays.
      sink.consumed = text.length;
      return;
    }
    if (sink.needBegin) {
      sink.needBegin = false;
      this.#beginOutput(0);
    }
    let col = 0;
    for (const run of line.runs) {
      const runStart = col;
      col += run.length;
      const from = Math.max(runStart, sink.consumed);
      if (col <= from) continue;
      this.#mudStyle = { fore: run.fore, back: run.back, flags: run.flags, link: run.link };
      this.#setStyle(run.fore, run.back, run.flags, run.link);
      this.#addText(text.slice(from, col), 0);
    }
    sink.consumed = text.length;
  }

  // ================================================================ the output buffer

  /** The note style in force, or the colours notes are written in now. */
  #currentNoteStyle(): NoteStyle {
    if (this.#noteStyle !== null) return this.#noteStyle;
    const n = this.#noteColours;
    return { fore: this.#noteFore(), back: this.#noteBack(), flags: n.style & 0x0f };
  }

  /** `m_iNoteTextColour`: the option as an index into the custom colours, or SAMECOLOUR. */
  #noteTextColour(): number {
    const v = this.#model.options.num("note_text_colour");
    return v >= 0 && v < 16 ? v : SAMECOLOUR;
  }

  #ansiNormal(): readonly number[] {
    return this.#model.ansiNormal;
  }

  /**
   * The note text colour (`GetNoteColourFore`; `Tell` writes in it): the RGB
   * colour in RGB mode, else the custom colour the option names, else
   * "same colour" (ANSI white, or custom colour 16 when that is the
   * default colour).
   */
  #noteFore(): number {
    const n = this.#noteColours;
    if (n.inRgb) return n.fore;
    const i = this.#noteTextColour();
    if (i === SAMECOLOUR) {
      return this.#model.options.on("custom_16_is_default_colour")
        ? (this.#model.customText[15] ?? 0)
        : (this.#ansiNormal()[7] ?? 0xc0c0c0);
    }
    return this.#model.customText[i] ?? 0;
  }

  #noteBack(): number {
    const n = this.#noteColours;
    if (n.inRgb) return n.back;
    const i = this.#noteTextColour();
    if (i === SAMECOLOUR) {
      return this.#model.options.on("custom_16_is_default_colour")
        ? (this.#model.customBack[15] ?? 0)
        : (this.#ansiNormal()[0] ?? 0);
    }
    return this.#model.customBack[i] ?? 0;
  }

  setUnseenLines(count: number): void {
    // Read the focus first, so that a change of focus seen later does not clear the count set now.
    this.#observeFocus();
    this.#unseenLines = count;
  }

  setNoteColours(change: Partial<NoteColours>): void {
    const n = { ...this.#noteColours, ...change };
    this.#noteColours = {
      inRgb: n.inRgb,
      fore: n.fore & 0xffffff,
      back: n.back & 0xffffff,
      style: n.style & 0x0f,
    };
  }

  /** The default style of a new line of a given kind (`StartNewLine`). */
  #newLineStyle(flags: number): Omit<Style, "length"> {
    const echo = this.#model.options.num("echo_colour");
    if ((flags & LINE.USER_INPUT) !== 0 && echo > 0) {
      return {
        fore: this.#model.customText[echo - 1] ?? WHITE,
        back: this.#model.customBack[echo - 1] ?? BLACK,
        flags: 0,
        link: null,
      };
    }
    if ((flags & LINE.COMMENT) !== 0) {
      const s = this.#currentNoteStyle();
      return { fore: s.fore, back: s.back, flags: s.flags, link: s.link ?? null };
    }
    return { ...this.#mudStyle };
  }

  /** The current line's tail style becomes this one (`AddStyle` / reuse of an empty style). */
  #setStyle(fore: number, back: number, flags: number, link: Link | null): void {
    const line = this.#buffer.current;
    if (line === undefined) return;
    const tail = line.styles[line.styles.length - 1];
    if (tail !== undefined && sameStyle(tail, fore, back, flags, link)) return;
    if (tail !== undefined && tail.length === 0) {
      tail.fore = fore;
      tail.back = back;
      tail.flags = flags;
      tail.link = link;
      return;
    }
    line.styles.push({ length: 0, fore, back, flags, link });
  }

  /** `SetNewLineColour`: the style a new line starts with, and its kind. */
  #setNewLineColour(flags: number): void {
    const line = this.#buffer.current;
    if (line === undefined) return;
    const s = this.#newLineStyle(flags);
    this.#setStyle(s.fore, s.back, s.flags, s.link);
    line.flags = flags;
  }

  /**
   * The kind check at the start of `DisplayMsg`: a note, a command or MUD
   * text of a different kind than the current line's ends that line first
   * (running its triggers if it is a MUD line: a prompt ends here).
   */
  #beginOutput(flags: number): void {
    // A note or an echo finishes the decoder's open line first.
    if ((flags & LINE.NOTE_OR_COMMAND) !== 0) this.#decoder?.endLine();
    const current = this.#buffer.current;
    if (current === undefined) {
      this.#startNewLine(true, 0);
    } else if (
      (flags & LINE.COMMENT) !== (current.flags & LINE.COMMENT) &&
      current.text.length > 0
    ) {
      this.#startNewLine(true, flags);
    } else if (this.#model.options.on("keep_commands_on_same_line")) {
      // The command echo goes on the prompt's line, which is not ended.
    } else if (
      (flags & LINE.NOTE_OR_COMMAND) !== (current.flags & LINE.NOTE_OR_COMMAND) &&
      current.text.length > 0
    ) {
      this.#startNewLine(true, flags);
    }
    const line = this.#buffer.current;
    if (line !== undefined && line.text.length === 0) {
      this.#setNewLineColour(flags | (line.flags & LINE.BOOKMARK));
    }
  }

  /**
   * Text written as a note or a command echo (`DisplayMsg` with
   * `COMMENT` or `USER_INPUT`): CR ignored, LF ends the line, tabs expanded.
   */
  #display(text: ByteString, flags: number): void {
    this.#beginOutput(flags);
    this.#addText(text, flags);
  }

  /** The byte loop of `DisplayMsg` for text in the current style. */
  #addText(text: ByteString, flags: number): void {
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c === 0x0a) {
        this.#startNewLine(true, flags);
        this.#setNewLineColour(flags);
      } else if (c === 0x0d || c === 0x07) {
        // Carriage return ignored; a beep makes no text.
      } else if (c === 0x09) {
        // DisplayMsg's tab: to the next multiple of 8 counted from the start
        // of the screen line (the wrapped piece); at or past the wrap column
        // it only starts a new screen line.
        const line = this.#buffer.current;
        const len = line?.text.length ?? 0;
        if (len >= this.#model.options.num("wrap_column")) {
          this.#startNewLine(false, flags);
        } else {
          const spaces = ((len + 8) & ~7) - len;
          for (let k = 0; k < spaces; k++) this.#addToLine(0x20, flags);
        }
      } else {
        this.#addToLine(c, flags);
      }
    }
  }

  /** `AddToLine` for one byte: wraps at the world's wrap column first, as MUSHclient does. */
  #addToLine(c: number, flags: number): void {
    let line = this.#buffer.current;
    if (line === undefined) {
      this.#startNewLine(true, flags);
      line = this.#buffer.current;
      if (line === undefined) return;
    }
    const options = this.#model.options;
    const utf8 = options.on("utf_8");
    const wrapColumn = options.num("wrap_column");
    const wrap = options.on("wrap");
    const width = utf8 ? utf8Width(line.text) : line.text.length;
    const newCharacter = !(utf8 && (c & 0xc0) === 0x80);
    if (width >= wrapColumn && newCharacter) {
      const len = line.text.length;
      let lastSpace = -1;
      if (len >= wrapColumn && len >= 2) {
        for (let i = 0; i < len - 1; i++) {
          const c1 = line.text.charCodeAt(i);
          const c2 = line.text.charCodeAt(i + 1);
          // Double-byte Big5 and GB2312 characters are not split (not in UTF-8 worlds).
          if (
            !utf8 &&
            c1 >= 0x81 &&
            c1 <= 0xfe &&
            ((c2 >= 0x40 && c2 <= 0x7e) || (c2 >= 0xa1 && c2 <= 0xfe))
          ) {
            lastSpace = i++;
          } else if (!utf8 && c1 >= 0xa1 && c1 <= 0xf7 && c2 >= 0xa1 && c2 <= 0xfe) {
            lastSpace = i++;
          } else if (c1 === 0x20 && wrap) {
            lastSpace = i;
          }
        }
        if (line.text.charCodeAt(len - 1) === 0x20 && wrap) lastSpace = len - 1;
      }
      if (lastSpace < 0 || len - lastSpace >= wrapColumn) {
        this.#startNewLineKeepStyle(flags);
      } else {
        let savedCount = len - lastSpace;
        if (!options.on("indent_paras")) {
          savedCount--;
          lastSpace++;
        }
        if (savedCount > 0) this.#moveTailToNewLine(line, lastSpace, flags);
        else this.#startNewLineKeepStyle(flags);
      }
      line = this.#buffer.current;
      if (line === undefined) return;
    }
    line.text += String.fromCharCode(c);
    const tail = line.styles[line.styles.length - 1];
    if (tail === undefined) line.styles.push({ ...this.#newLineStyle(flags), length: 1 });
    else tail.length++;
  }

  /** `StartNewLine_KeepPreviousStyle`: a soft break; the new line continues in the old style. */
  #startNewLineKeepStyle(flags: number): void {
    const previous = this.#buffer.current;
    const old = previous?.styles[previous.styles.length - 1];
    this.#startNewLine(false, flags);
    const line = this.#buffer.current;
    const tail = line?.styles[line.styles.length - 1];
    if (old !== undefined && tail !== undefined) {
      tail.flags = old.flags & STYLE_BIT.STYLE_BITS;
      tail.fore = old.fore;
      tail.back = old.back;
      tail.link = old.link;
    }
  }

  /** Wrapping at a space: the text after it, with its styles, starts the next line. */
  #moveTailToNewLine(line: PhysLine, at: number, flags: number): void {
    const moved = line.text.slice(at);
    line.text = line.text.slice(0, at);
    const keep: Style[] = [];
    const move: Style[] = [];
    let col = 0;
    for (const s of line.styles) {
      const end = col + s.length;
      if (end <= at) keep.push(s);
      else if (col >= at) move.push(s);
      else {
        keep.push({ ...s, length: at - col });
        move.push({ ...s, length: end - at });
      }
      col = end;
    }
    if (keep.length === 0) {
      keep.push({ ...(line.styles[0] ?? { ...this.#newLineStyle(flags), length: 0 }), length: 0 });
    }
    line.styles = keep;
    this.#startNewLine(false, flags);
    const next = this.#buffer.current;
    if (next === undefined) return;
    next.text = moved;
    next.styles = move.length > 0 ? move : next.styles;
  }

  /**
   * `StartNewLine`: stamps the current line, tells plugins about a MUD line's
   * text, and on a hard break processes the line (triggers and all) before
   * the next line is created. The buffer drops its oldest 100 lines at the
   * world's limit.
   */
  #startNewLine(hard: boolean, flags: number): void {
    const current = this.#buffer.current;
    if (current !== undefined) {
      current.time = this.#deps.clock.now();
      current.stamp = this.#buffer.nextStamp();
      if ((flags & LINE.NOTE_OR_COMMAND) === 0) this.#partialLine(current);
      if (hard) {
        const saved = current;
        const savedStamp = current.stamp;
        const omitted = this.#processPreviousLine();
        const now = this.#buffer.current;
        if (omitted && now !== undefined && now.text.length === 0) return;
        // A script already started a new, empty line.
        if (
          now !== undefined &&
          (now !== saved || now.stamp !== savedStamp) &&
          now.text.length === 0
        )
          return;
      }
    }
    const max = this.#model.options.num("max_output_lines");
    if (this.#buffer.lines.length >= max) {
      const removed = this.#buffer.lines.splice(0, JUMP_SIZE);
      const last = removed[removed.length - 1];
      if (last !== undefined) this.#buffer.forgetBefore(last.id);
    }
    this.#buffer.push(flags, this.#newLineStyle(flags), this.#deps.clock.now());
    // A line the player has not seen: the first since the world lost the
    // focus plays the new activity sound.
    if (!this.#observeFocus()) {
      if (this.#unseenLines === 0) {
        const sound = this.#model.options.text("new_activity_sound");
        if (sound !== "" && sound !== "(No sound)") this.#playSound(sound);
      }
      this.#unseenLines++;
    }
  }

  /** `SendLineToPlugin`: `OnPluginPartialLine` with the physical line's text. */
  #partialLine(line: PhysLine): void {
    this.#allCallback("OnPluginPartialLine", [bytesValue(line.text)]);
  }

  /** `OnPluginScreendraw`, not re-entered. */
  #screendraw(type: number, log: boolean, text: ByteString): void {
    this.#notInside("OnPluginScreendraw", undefined, () =>
      this.#allCallback("OnPluginScreendraw", [type, log ? 1 : 0, bytesValue(text)]),
    );
  }

  /**
   * `ProcessPreviousLine`: the logical line that has just ended. Notes and
   * echoes are only marked ended. A MUD line goes to `OnPluginLineReceived`,
   * then to every owner's triggers (send-to actions run as they match), is
   * logged, omitted if asked, and only then are the matched triggers' script
   * functions called, in match order. Returns whether it was omitted.
   */
  #processPreviousLine(): boolean {
    const lines = this.#buffer.lines;
    const current = this.#buffer.current;
    if (current === undefined) return false;
    if (current.hardReturn) {
      // Called again while the line is being processed (a trigger sent
      // something, or a script wrote text onto the line that has just
      // ended): nothing is processed. The page sees any text added to it.
      this.#buffer.refresh(current.id);
      return false;
    }
    // Walk back to the line after the last one with a hard return or another
    // kind. Like MUSHclient, a walk that reaches the first line of the buffer
    // starts at the second.
    let start = lines.length - 1;
    let broke = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (l === undefined) break;
      start = i;
      if (l.hardReturn || l.flags !== current.flags) {
        broke = true;
        break;
      }
    }
    if (broke) start++;
    else if (lines.length > 1) start = 1;
    else start = 0;
    const pieces = lines.slice(start);
    const flags = current.flags;
    let text = "";
    const styled: StyledRun[] = [];
    for (const piece of pieces) {
      text += piece.text;
      let col = 0;
      for (const s of piece.styles) {
        const runText = piece.text.slice(col, col + s.length);
        col += s.length;
        // Colours are as displayed: an inverse run's are already swapped.
        addStyledRun(styled, { text: runText, fore: s.fore, back: s.back, style: s.flags & 7 });
      }
    }
    current.hardReturn = true;
    const firstId = pieces[0]?.id ?? current.id;
    if ((flags & LINE.COMMENT) !== 0) {
      this.#screendraw(LINE.COMMENT, this.#model.options.on("log_notes"), text);
      if (this.#model.options.on("log_notes")) {
        for (const p of pieces) p.flags |= LINE.LOG_LINE;
        this.#log.line("notes", pieces, text, this.#deps.clock.now());
      }
    } else if ((flags & LINE.USER_INPUT) !== 0) {
      this.#screendraw(LINE.USER_INPUT, this.#model.options.on("log_input"), text);
    }
    if ((flags & (LINE.NOTE_OR_COMMAND | LINE.HORIZ_RULE)) !== 0) {
      this.#buffer.finish(firstId);
      return false;
    }

    const savedOwner = this.#current;
    this.#current = null;
    let noLog = !this.#model.options.on("log_output");
    this.#lineOmitted = false;
    const triggered: { item: TriggerItem; owner: OwnerId }[] = [];
    const deferred: PendingScript[] = [];
    const oneShots: OneShot<TriggerItem>[] = [];
    let extraOutput = "";

    if (this.#dead === null) {
      const kept = this.withActionSource(ACTION_SOURCE.INPUT_FROM_SERVER, () =>
        this.#vetoCallback("OnPluginLineReceived", [bytesValue(text)]),
      );
      if (!kept) this.#lineOmitted = true;
      // A "mapping failure" line removes the mapper's last direction.
      this.#mapper.lineReceived(
        text,
        {
          failure: this.#model.options.text("mapping_failure"),
          regexp: this.#model.options.on("map_failure_regexp"),
          utf8: this.#model.options.on("utf_8"),
        },
        this.#regex,
      );
      this.#recent.push(text);
      this.#newlinesReceived++;
      if (this.#recent.length > MAX_RECENT_LINES) this.#recent.shift();

      let bad = -1;
      if (this.#model.options.on("utf_8")) {
        bad = badUtf8(text);
        if (bad >= 0) {
          this.#utf8Errors++;
          if ((this.#utf8Errors & 0x7f) === 1) {
            this.#colourNote(
              `Previous line had a bad UTF-8 sequence at column ${
                bad + 1
              }, and was not evaluated for trigger matches`,
              WHITE,
              RED,
            );
          }
        }
      }
      if (bad < 0) {
        const pass = {
          text,
          styled,
          pieces,
          triggered,
          deferred,
          oneShots,
          noLog,
          extra: "",
        };
        this.#stopEvaluation = KEEP_EVALUATING;
        for (const owner of this.#model.matchingOrder()) {
          if (this.#stopEvaluation === STOP_ALL) break;
          if (owner instanceof PluginImpl && !owner.active) continue;
          this.#current = owner.id;
          this.#stopEvaluation = KEEP_EVALUATING;
          this.#triggerPass(owner, pass);
        }
        this.#current = null;
        noLog = pass.noLog;
        extraOutput = pass.extra;
      }
    }

    // Logging happens before omission: an omitted line is still logged.
    if (!noLog) {
      for (const p of pieces) p.flags |= LINE.LOG_LINE;
      this.#log.line("output", pieces, text, current.time);
    }

    if (this.#lineOmitted) {
      // Found by the line itself: lines may have left the front of the buffer meanwhile.
      const first = pieces[0];
      const at = first === undefined ? -1 : lines.indexOf(first);
      this.#omitFrom(at === -1 ? 0 : at);
    } else {
      this.#screendraw(0, !noLog, text);
      this.#buffer.finish(firstId);
    }

    this.#outputOutstandingLines();
    if (extraOutput !== "") this.#display(extraOutput, LINE.COMMENT);

    this.#inSendToScript = false;
    for (const d of deferred) {
      if (!this.#loaded(d.owner)) continue;
      const savedDepth = this.#executionDepth;
      this.#executionDepth = 0;
      this.#current = d.owner.id;
      this.#deps.scripts.setGlobal(d.owner.id, "TriggerStyleRuns", this.#stylesTable(styled));
      this.withActionSource(ACTION_SOURCE.TRIGGER_FIRED, () =>
        this.#runChunk(d.owner.id, d.text, d.chunkName, d.target),
      );
      this.#executionDepth = savedDepth;
    }
    this.#current = null;
    for (const { item } of triggered) {
      const owner = this.#findTriggerOwner(item);
      if (owner === undefined) continue;
      this.#current = owner.id;
      this.#executeTriggerScript(owner, item, text, styled);
    }
    this.#inSendToScript = true;

    for (const { owner, item } of oneShots) {
      if (!this.#loaded(owner) || item.executing) continue;
      // A script may have replaced the item with another of the same name.
      if (owner.triggers.get(item.internalName) !== item) continue;
      owner.triggers.remove(item.internalName);
    }
    this.#current = savedOwner;
    return this.#lineOmitted;
  }

  /** Whether an owner is the world, or a plugin that has not been unloaded or reloaded. */
  #loaded(owner: OwnerImpl): boolean {
    return !(owner instanceof PluginImpl) || owner.listed;
  }

  /** The owner whose store still holds this trigger (world first, then enabled plugins). */
  #findTriggerOwner(item: TriggerItem): OwnerImpl | undefined {
    if (this.#model.triggers.get(item.internalName) === item) return this.#model;
    for (const p of this.#model.plugins) {
      if (p.enabled && p.triggers.get(item.internalName) === item) return p;
    }
    return undefined;
  }

  #findAliasOwner(item: AliasItem): OwnerImpl | undefined {
    if (this.#model.aliases.get(item.internalName) === item) return this.#model;
    for (const p of this.#model.plugins) {
      if (p.enabled && p.aliases.get(item.internalName) === item) return p;
    }
    return undefined;
  }

  /**
   * An omitted line is deleted with everything after it; notes and command
   * echoes among the deleted lines are written again afterwards.
   */
  #omitFrom(start: number): void {
    const lines = this.#buffer.lines;
    const removed = lines.splice(start);
    const saved: OutstandingNote[] = [];
    for (const line of removed) {
      if ((line.flags & LINE.NOTE_OR_COMMAND) !== 0) {
        let col = 0;
        for (const s of line.styles) {
          if (s.length > 0) {
            saved.push({
              text: line.text.slice(col, col + s.length),
              fore: s.fore,
              back: s.back,
              style: s.flags & 7,
            });
          }
          col += s.length;
        }
        if (line.hardReturn) saved.push({ text: "\r\n", fore: 0, back: 0, style: 0 });
      } else if (this.#stopEvaluation === STOP_ALL && this.#recent.length > 0) {
        this.#recent.pop();
      }
      this.#buffer.total--;
    }
    this.#outstanding = [...saved, ...this.#outstanding];
    this.#buffer.dropped(removed.map((l) => l.id));
    const tail = lines[lines.length - 1];
    if (tail === undefined || (tail.flags & LINE.COMMENT) === 0 || tail.hardReturn) {
      this.#buffer.push(0, { ...this.#mudStyle }, this.#deps.clock.now());
    }
  }

  /** `OutputOutstandingLines`: notes held back, written now in their own colours. */
  #outputOutstandingLines(): void {
    if (this.#outstanding.length === 0) return;
    const notes = this.#outstanding;
    this.#outstanding = [];
    for (const n of notes) this.#tell(n.text, { fore: n.fore, back: n.back, flags: n.style });
  }

  /** The styles table a trigger script receives. */
  #stylesTable(styled: readonly StyledRun[]): LuaTable {
    return {
      kind: "table",
      array: styled.map(
        (s): LuaValue => ({
          kind: "table",
          array: [],
          keyed: [
            [bytesValue("text"), bytesValue(s.text)],
            [bytesValue("length"), s.text.length],
            [bytesValue("textcolour"), s.fore],
            [bytesValue("backcolour"), s.back],
            [bytesValue("style"), s.style],
          ],
        }),
      ),
      keyed: [],
    };
  }

  /** The wildcards table: 0..capture count, and every named group (lua_scripting.cpp). */
  #wildcardsTable(state: MatchState | null): LuaTable {
    if (state === null) return { kind: "table", array: [], keyed: [] };
    const array: LuaValue[] = [];
    const keyed: [LuaValue, LuaValue][] = [[0, bytesValue(wildcardByNumber(state, 0))]];
    for (let i = 1; i <= state.regex.captureCount; i++) {
      array.push(bytesValue(wildcardByNumber(state, i)));
    }
    for (const entry of state.regex.names) {
      let chosen: ByteString | null = null;
      entry.groups.forEach((n, index) => {
        const value = n >= 0 && n <= state.regex.captureCount ? wildcardByNumber(state, n) : null;
        if (index > 0 && (value === null || value === "")) return;
        chosen = value;
      });
      if (chosen !== null) keyed.push([bytesValue(entry.name), bytesValue(chosen)]);
    }
    return { kind: "table", array, keyed };
  }

  // ================================================================ triggers

  /** Runs a pattern; a run-time failure frees it for good and tells the player. */
  #exec(
    item: TriggerItem | AliasItem,
    owner: OwnerImpl,
    type: "trigger" | "alias",
    subject: ByteString,
    start: number,
  ): MatchState | null {
    const regex = item.regex;
    if (regex === null) return null;
    const target = cString(subject);
    let result: ReturnType<RegexEngine["exec"]>;
    const clock = this.#deps.highResolutionMs ?? (() => performance.now());
    const subjectBytes = toBytes(target);
    const began = clock();
    try {
      result = this.#regex.exec(regex, subjectBytes, start, 0);
      item.matchTime += clock() - began;
    } catch (error) {
      // PCRE lives in the module: if the module died, the task is abandoned.
      if (error instanceof Error && error.name === "VmDeadError") {
        this.#moduleDied(error.message, this.#itemTarget(owner, type, item));
      }
      throw error;
    }
    // `regexec` counts every attempt, a failed one too.
    item.matchAttempts++;
    if (result.kind === "no-match") return null;
    if (result.kind === "error") {
      // MUSHclient frees the pattern: the item cannot match again until it
      // is compiled again. It shows a message box; WebMUSH names the item.
      this.#regex.free(regex);
      item.regex = null;
      item.executionError = result.code;
      this.#deps.output.notify({
        notice: "regexLimit",
        source: this.#source(this.#itemTarget(owner, type, item)),
      });
      return null;
    }
    return matchState(regex, target, result.offsets);
  }

  #itemLabel(item: {
    readonly fields: { readonly name: ByteString };
    readonly internalName: ByteString;
  }): ByteString {
    return item.fields.name !== "" ? item.fields.name : item.internalName;
  }

  /**
   * The item a script runs for. Error text names a trigger or alias with no
   * label by its match text, as Fiendish's MUSHclient does.
   */
  #itemTarget(
    owner: OwnerImpl,
    type: "trigger" | "alias" | "timer",
    item: TriggerItem | AliasItem | TimerItem,
  ): DeathTarget & { readonly description: ByteString } {
    const name = this.#itemLabel(item);
    const description =
      item.fields.name === "" && "match" in item.fields ? item.fields.match : name;
    return { owner: owner.id, type, name, description };
  }

  /**
   * `EvaluateTrigger`: from index `from`, the next enabled trigger whose
   * pattern matches (multi-line triggers against the recent lines); its
   * wildcards are kept and its send text built.
   */
  #evaluateTrigger(
    owner: OwnerImpl,
    line: ByteString,
    from: number,
  ): { item: TriggerItem; index: number; start: number; end: number; response: ByteString } | null {
    if (!this.#model.options.on("enable_triggers")) return null;
    for (let i = from; i < owner.triggers.ordered().length; i++) {
      const item = owner.triggers.ordered()[i];
      if (item === undefined || !item.fields.enabled) continue;
      this.#triggersEvaluated++;
      let target = line;
      if (item.fields.multi_line) {
        const n = item.fields.lines_to_match;
        const first = Math.max(0, this.#recent.length - n);
        target = this.#recent
          .slice(first, first + n)
          .map((l) => l + "\n")
          .join("");
      }
      if (item.fields.expand_variables && item.fields.match.includes("@")) {
        // The pattern is expanded and compiled again on every evaluation.
        const expanded = fixSendText(item.fields.match, {
          sendTo: item.fields.send_to,
          match: null,
          lowerWildcards: false,
          expandVariables: true,
          expandWildcards: false,
          fixRegexps: true,
          isRegexp: item.fields.regexp,
          throwErrors: false,
          name: null,
          variable: (name) => owner.variables.get(name),
        });
        const regex = compileItemPattern(
          this.#modelContext,
          expanded,
          item.fields.regexp,
          item.fields.ignore_case,
          item.fields.multi_line,
        );
        // The old pattern is kept, and the next line tries the variables again.
        if (regex === null) continue;
        if (item.regex !== null) this.#regex.free(item.regex);
        item.regex = regex;
        item.compiledFrom = expanded;
        // A new pattern object, with its own counts.
        item.matchAttempts = 0;
        item.executionError = 0;
      }
      const state = this.#exec(item, owner, "trigger", target, 0);
      if (state === null) continue;
      item.lastMatch = state;
      item.kept = state;
      item.whenMatched = this.#deps.clock.now();
      const response = fixSendText(fixupEscapeSequences(item.fields.send), {
        sendTo: item.fields.send_to,
        match: state,
        lowerWildcards: item.fields.lowercase_wildcard,
        expandVariables: item.fields.expand_variables,
        expandWildcards: true,
        fixRegexps: false,
        isRegexp: false,
        throwErrors: false,
        name: this.#itemLabel(item),
        variable: (name) => owner.variables.get(name),
      });
      return {
        item,
        index: i,
        start: state.offsets[0] ?? 0,
        end: state.offsets[1] ?? 0,
        response,
      };
    }
    return null;
  }

  /**
   * Whether an ANSI colour number (0..15) is this RGB colour. MUSHclient
   * compares the colour numbers its styles keep; WebMUSH's styles hold the
   * colour drawn, so it is compared with the world's present ANSI tables.
   */
  #ansiMatches(index: number, rgb: number): boolean {
    const m = this.#model;
    return m.ansiNormal[index & 7] === rgb || m.ansiBold[index & 7] === rgb;
  }

  /** The style at the first matched column, for a trigger's colour and style conditions. */
  #styleAt(pieces: readonly PhysLine[], column: number): Style | undefined {
    let col = 0;
    for (const p of pieces) {
      if (column < col + p.text.length) {
        let sc = 0;
        let found: Style | undefined;
        for (const s of p.styles) {
          found = s;
          sc += s.length;
          if (sc > column - col) break;
        }
        return found;
      }
      col += p.text.length;
    }
    return undefined;
  }

  #styleConditionsMet(item: TriggerItem, style: Style | undefined): boolean {
    const m = item.fields.match_style;
    const flags = style?.flags ?? 0;
    const fore = style === undefined ? -1 : style.fore;
    const back = style === undefined ? -1 : style.back;
    if ((m & TRIGGER_MATCH.TEXT) !== 0 && !this.#ansiMatches((m >> 4) & 0x0f, fore)) return false;
    if ((m & TRIGGER_MATCH.BACK) !== 0 && !this.#ansiMatches((m >> 8) & 0x0f, back)) return false;
    if ((m & TRIGGER_MATCH.HILITE) !== 0 && (m & STYLE_BIT.HILITE) !== (flags & STYLE_BIT.HILITE)) {
      return false;
    }
    if ((m & TRIGGER_MATCH.BLINK) !== 0 && (m & STYLE_BIT.BLINK) !== (flags & STYLE_BIT.BLINK)) {
      return false;
    }
    if (
      (m & TRIGGER_MATCH.INVERSE) !== 0 &&
      (m & STYLE_BIT.INVERSE) !== (flags & STYLE_BIT.INVERSE)
    )
      return false;
    return true;
  }

  /**
   * `ProcessOneTriggerSequence`: one owner's triggers against the line. Every
   * send-to target but "script after omit" runs at once, before the next
   * trigger is looked at; script functions are only listed.
   */
  #triggerPass(
    owner: OwnerImpl,
    pass: {
      text: ByteString;
      styled: StyledRun[];
      pieces: PhysLine[];
      triggered: { item: TriggerItem; owner: OwnerId }[];
      deferred: PendingScript[];
      oneShots: OneShot<TriggerItem>[];
      noLog: boolean;
      extra: string;
    },
  ): void {
    for (let i = 0; i < owner.triggers.ordered().length; i++) {
      const found = this.#evaluateTrigger(owner, pass.text, i);
      if (found === null) break;
      i = found.index;
      const item = found.item;
      if (item.fields.match_style !== 0 && !item.fields.multi_line) {
        if (!this.#styleConditionsMet(item, this.#styleAt(pass.pieces, found.start))) continue;
      }
      const wasExecuting = item.executing;
      item.executing = true;
      try {
        if (item.fields.sound !== "" && item.fields.sound !== "(No sound)") {
          if (this.#model.options.on("enable_trigger_sounds")) this.#playSound(item.fields.sound);
        }
        if (item.fields.one_shot) {
          pass.oneShots.push({ owner, item });
        }
        item.matched++;
        this.#triggersMatched++;
        this.#triggersMatchedTotal++;
        const target = this.#itemTarget(owner, "trigger", item);
        const description = `Trigger: ${item.internalName}`;
        if (item.fields.send_to === SEND_TO.SCRIPT_AFTER_OMIT) {
          pass.deferred.push({
            owner,
            text: found.response,
            chunkName: description,
            target,
          });
        } else {
          const savedDepth = this.#executionDepth;
          this.#executionDepth = 0;
          pass.extra = this.withActionSource(ACTION_SOURCE.TRIGGER_FIRED, () =>
            this.#sendTo(
              item.fields.send_to,
              found.response,
              item.fields.omit_from_output,
              item.fields.omit_from_log,
              description,
              description,
              item.fields.variable,
              pass.extra,
              target,
            ),
          );
          this.#executionDepth = savedDepth;
        }
        if (
          (item.fields.custom_colour !== 0 || item.fields.new_style !== 0) &&
          !item.fields.multi_line
        ) {
          let start = found.start;
          let end = found.end;
          for (;;) {
            if (end - start <= 0) break;
            this.#recolour(pass.pieces, item, start, end);
            this.#recolourStyled(pass.styled, item, start, end);
            if (!item.fields.regexp || !item.fields.repeat) break;
            if (end > pass.text.length) break;
            const again = this.#exec(item, owner, "trigger", pass.text, end);
            if (again === null) break;
            item.lastMatch = again;
            start = again.offsets[0] ?? 0;
            end = again.offsets[1] ?? 0;
          }
        }
        if (item.fields.omit_from_log && !item.fields.multi_line) pass.noLog = true;
        if (item.fields.omit_from_output && !item.fields.multi_line) this.#lineOmitted = true;
        if (item.fields.script !== "") pass.triggered.push({ item, owner: owner.id });
        if (!item.fields.keep_evaluating) break;
        if (this.#stopEvaluation !== KEEP_EVALUATING) break;
      } finally {
        item.executing = wasExecuting;
      }
    }
  }

  /** The new colours of a recoloured run. */
  #triggerColours(item: TriggerItem): { fore: number; back: number } {
    const c = item.fields.custom_colour;
    if (c === 17) {
      return { fore: item.fields.other_text_colour, back: item.fields.other_back_colour };
    }
    return {
      fore: this.#model.customText[c - 1] ?? WHITE,
      back: this.#model.customBack[c - 1] ?? BLACK,
    };
  }

  /** Recolours columns [start, end) of the logical line in the buffer, splitting runs as needed. */
  #recolour(pieces: readonly PhysLine[], item: TriggerItem, start: number, end: number): void {
    let col = 0;
    const changeType = item.fields.colour_change_type;
    const colours = this.#triggerColours(item);
    for (const line of pieces) {
      const lineStart = col;
      col += line.text.length;
      if (end <= lineStart || start >= col) continue;
      const from = Math.max(0, start - lineStart);
      const to = Math.min(line.text.length, end - lineStart);
      const out: Style[] = [];
      let sc = 0;
      for (const s of line.styles) {
        const sStart = sc;
        const sEnd = sc + s.length;
        sc = sEnd;
        if (s.length === 0 || sEnd <= from || sStart >= to) {
          out.push(s);
          continue;
        }
        if (sStart < from) out.push({ ...s, length: from - sStart });
        const middle: Style = { ...s, length: Math.min(sEnd, to) - Math.max(sStart, from) };
        if (item.fields.custom_colour !== 0) {
          // The colours are as displayed already, so the old ones need no swapping.
          const oldFore = middle.fore;
          const oldBack = middle.back;
          middle.flags &= ~(
            STYLE_BIT.HILITE |
            STYLE_BIT.UNDERLINE |
            STYLE_BIT.BLINK |
            STYLE_BIT.INVERSE |
            COLOUR_TYPE
          );
          middle.flags |=
            item.fields.custom_colour === 17 || changeType !== 0 ? COLOUR_RGB : COLOUR_CUSTOM;
          middle.fore = colours.fore;
          middle.back = colours.back;
          if (changeType === 1) middle.back = oldBack;
          else if (changeType === 2) middle.fore = oldFore;
        }
        middle.flags |= STYLE_BIT.CHANGED | (item.fields.new_style & 0x0f);
        out.push(middle);
        if (sEnd > to) out.push({ ...s, length: sEnd - to });
      }
      line.styles = out;
    }
  }

  /** The same change in the styles table scripts receive (each script sees every recolouring). */
  #recolourStyled(styled: StyledRun[], item: TriggerItem, start: number, end: number): void {
    const changeType = item.fields.colour_change_type;
    const colours = this.#triggerColours(item);
    let col = 0;
    for (let i = 0; i < styled.length; i++) {
      const run = styled[i];
      if (run === undefined) continue;
      const runStart = col;
      const runEnd = col + run.text.length;
      col = runEnd;
      if (!(end > runStart && start < runEnd)) continue;
      let target = run;
      if (start > runStart) {
        const before: StyledRun = { ...run, text: run.text.slice(0, start - runStart) };
        target = { ...run, text: run.text.slice(start - runStart) };
        styled.splice(i, 1, before, target);
        i++;
      }
      if (end < runEnd) {
        const keep = target.text.length - (runEnd - end);
        const after: StyledRun = { ...target, text: target.text.slice(keep) };
        target.text = target.text.slice(0, keep);
        styled.splice(i + 1, 0, after);
      }
      target.style = item.fields.new_style & 0x0f;
      if (item.fields.custom_colour !== 0) {
        if (changeType === 0 || changeType === 1) target.fore = colours.fore;
        if (changeType === 0 || changeType === 2) target.back = colours.back;
      }
      styled[i] = target;
    }
  }

  /**
   * `ExecuteTriggerScript`: `(name, line, wildcards, styles)` in the owner's
   * state. A function that failed before (or was never found) is not
   * called; a note says so each time, if the world wants warnings.
   */
  #executeTriggerScript(
    owner: OwnerImpl,
    item: TriggerItem,
    line: ByteString,
    styled: StyledRun[],
  ): void {
    const name = item.fields.script;
    if (name === "") return;
    if (item.scriptFailed) {
      this.#warnInactive("Trigger", name);
      return;
    }
    const target = { ...this.#itemTarget(owner, "trigger", item), line };
    const wasExecuting = item.executing;
    item.executing = true;
    let outcome: ScriptOutcome;
    try {
      outcome = this.withActionSource(ACTION_SOURCE.TRIGGER_FIRED, () =>
        this.#call(
          owner.id,
          name,
          [
            bytesValue(this.#itemLabel(item)),
            bytesValue(line),
            this.#wildcardsTable(item.lastMatch),
            this.#stylesTable(styled),
          ],
          target,
        ),
      );
    } finally {
      item.executing = wasExecuting;
    }
    this.#afterItemScript(owner, item, outcome, target, "trigger");
  }

  /** What follows an item's script: counts, a failure remembered, stop-and-disable. */
  #afterItemScript(
    owner: OwnerImpl,
    item: TriggerItem | AliasItem | TimerItem,
    outcome: ScriptOutcome,
    target: DeathTarget,
    kind: "trigger" | "alias" | "timer",
  ): void {
    switch (outcome.kind) {
      case "ok":
        item.invocations++;
        return;
      case "missing":
      case "error":
        item.scriptFailed = true;
        return;
      case "stopped":
        if (outcome.disable) {
          const store =
            kind === "trigger" ? owner.triggers : kind === "alias" ? owner.aliases : owner.timers;
          // The script may have replaced the item. The new one is left as it is.
          if (store.get(item.internalName) !== item) return;
          store.update(item.internalName, { enabled: false });
          this.#deps.output.notify({
            notice: "disabled",
            source: this.#source(target),
            because: "stopped",
          });
        }
        return;
      case "died":
        return;
    }
  }

  #warnInactive(what: string, name: ByteString): void {
    if (!this.#model.options.on("warn_if_scripting_inactive")) return;
    this.#colourNote(`${what} function "${name}" not found or had a previous error.`, WHITE, RED);
  }

  // ================================================================ calling scripts

  #source(target: DeathTarget): ScriptSource {
    const plugin = target.owner === null ? undefined : this.#model.plugin(target.owner);
    return {
      plugin: plugin === undefined ? null : { id: plugin.id, name: bytesValue(plugin.header.name) },
      item: { type: target.type, name: bytesValue(target.description ?? target.name) },
    };
  }

  /** Calls a function for `target`, with the owner current, and deals with the outcome. */
  #call(
    owner: OwnerId,
    name: ByteString,
    args: readonly LuaValue[],
    target: DeathTarget,
  ): ScriptOutcome {
    if (this.#dead !== null) return { kind: "died", description: "the module is being rebuilt" };
    const outcome = this.runAs(owner, () => this.#deps.scripts.call(owner, name, args));
    this.#report(outcome, target, name);
    return outcome;
  }

  /** Runs a chunk (send-to-script, the command line's script prefix) for `target`. */
  #runChunk(
    owner: OwnerId,
    text: ByteString,
    chunkName: ByteString,
    target: DeathTarget,
  ): ScriptOutcome {
    if (this.#dead !== null) return { kind: "died", description: "the module is being rebuilt" };
    const outcome = this.runAs(owner, () => this.#deps.scripts.run(owner, text, chunkName));
    this.#report(outcome, target, "");
    return outcome;
  }

  /** Tells the player about an error or a stop; a death abandons the task. */
  #report(outcome: ScriptOutcome, target: DeathTarget, procedure: ByteString): void {
    if (outcome.kind === "error") {
      this.#deps.output.notify({
        notice: "scriptError",
        source: this.#source(target),
        message: bytesValue(outcome.message),
        traceback: outcome.traceback === null ? null : bytesValue(outcome.traceback),
      });
      if (this.#model.options.on("script_errors_to_output_window")) {
        const plugin = target.owner === null ? undefined : this.#model.plugin(target.owner);
        const worldName = this.#model.options.text("name");
        const raisedBy =
          plugin === undefined
            ? `World: ${worldName}`
            : `Plugin: ${plugin.header.name} (called from world: ${worldName})`;
        const calledBy =
          procedure === ""
            ? "Immediate execution"
            : `Function/Sub: ${procedure} called by ${target.type}\r\n` +
              `Reason: processing ${target.type} "${target.description ?? target.name}"` +
              (target.line === undefined ? "" : ` when matching line: "${target.line}"`);
        for (const text of ["Run-time error", raisedBy, calledBy, outcome.message]) {
          this.#colourNote(text, ERROR_FORE, BLACK);
        }
      }
    } else if (outcome.kind === "stopped") {
      this.#deps.output.notify({ notice: "stopped", source: this.#source(target) });
    } else if (outcome.kind === "died") {
      this.#moduleDied(outcome.description, target);
    }
  }

  /**
   * Calls one plugin's callback if it has it. `null` if it was not called:
   * the plugin has no such callback, is disabled, or has been unloaded or
   * reloaded since the caller took its list of plugins.
   */
  #pluginCall(plugin: PluginImpl, name: string, args: readonly LuaValue[]): ScriptOutcome | null {
    if (!plugin.active || !plugin.callbacks.has(name) || this.#dead !== null) return null;
    return this.#callback(plugin.id, name, args);
  }

  /**
   * A script function called as a callback (`ExecutePluginScript`): an
   * error is reported; a plugin's callback that fails, or is not found, is
   * never called again (plugins.cpp); a stop-and-disable switches the
   * plugin off.
   */
  #callback(owner: OwnerId, name: ByteString, args: readonly LuaValue[]): ScriptOutcome {
    const outcome = this.#call(owner, name, args, { owner, type: "callback", name });
    const plugin = owner === null ? undefined : this.#model.plugin(owner);
    if (plugin === undefined) return outcome;
    if (outcome.kind === "error" || outcome.kind === "missing") plugin.callbacks.delete(name);
    if (outcome.kind === "stopped" && outcome.disable) {
      plugin.enabled = false;
      this.#deps.output.notify({
        notice: "disabled",
        source: this.#source({ owner, type: "callback", name }),
        because: "stopped",
      });
    }
    return outcome;
  }

  callFunction(owner: OwnerId, name: ByteString, args: readonly LuaValue[]): ScriptOutcome {
    if (this.#dead !== null) return { kind: "died", description: "the module is being rebuilt" };
    if (this.#running) return this.#callback(owner, name, args);
    // Outside a task (nothing to abandon): the recovery is done here.
    try {
      return this.#callback(owner, name, args);
    } catch (error) {
      if (!(error instanceof TaskAbandoned)) throw error;
      this.#recoverFromAbandon();
      return { kind: "died", description: error.message };
    }
  }

  /**
   * Holds notes back while a callback is called in one plugin after another.
   * One inside another leaves them held for the outer one. `BroadcastPlugin`
   * and the callbacks of a single plugin do not hold them.
   */
  #dispatch<T>(run: () => T): T {
    const saved = this.#notesNotWanted;
    this.#notesNotWanted = true;
    try {
      return run();
    } finally {
      this.#notesNotWanted = saved;
    }
  }

  /** Every enabled plugin, in list order; return values ignored. */
  #allCallback(name: string, args: readonly LuaValue[]): void {
    this.#dispatch(() => {
      for (const p of [...this.#model.plugins]) this.#pluginCall(p, name, args);
    });
  }

  /** Every plugin is called; false if any said false. A call that did not finish says false. */
  #vetoCallback(name: string, args: readonly LuaValue[]): boolean {
    return this.#dispatch(() => {
      let result = true;
      for (const p of [...this.#model.plugins]) {
        const outcome = this.#pluginCall(p, name, args);
        if (outcome === null) continue;
        if (outcome.kind !== "ok" || !luaTruth(outcome.values)) result = false;
      }
      return result;
    });
  }

  /** Each plugin may replace the text the next one gets. */
  #chainCallback(name: string, text: ByteString): ByteString {
    return this.#dispatch(() => {
      let result = text;
      for (const p of [...this.#model.plugins]) {
        const outcome = this.#pluginCall(p, name, [bytesValue(result)]);
        if (outcome?.kind !== "ok") continue;
        const replacement = luaString(outcome.values);
        if (replacement !== null) result = replacement;
      }
      return result;
    });
  }

  /**
   * `SendToFirstPluginCallbacks`: each enabled plugin in turn until one has
   * the function and it ran; true if one did.
   */
  #firstCallback(name: string, args: readonly LuaValue[]): boolean {
    return this.#dispatch(() => {
      for (const p of [...this.#model.plugins]) {
        if (this.#pluginCall(p, name, args)?.kind === "ok") return true;
      }
      return false;
    });
  }

  /** Stops at the first plugin whose function says true; true if one did. */
  #firstTrueCallback(name: string, args: readonly LuaValue[]): boolean {
    return this.#dispatch(() => {
      for (const p of [...this.#model.plugins]) {
        const outcome = this.#pluginCall(p, name, args);
        if (outcome?.kind === "ok" && luaTruth(outcome.values)) return true;
      }
      return false;
    });
  }

  /** One plugin's own callback (install, close, save state, enable, disable). */
  #oneCallback(plugin: PluginImpl, name: string, evenIfDisabled = false): void {
    if (!plugin.callbacks.has(name)) return;
    const wasEnabled = plugin.enabled;
    if (evenIfDisabled) plugin.enabled = true;
    try {
      this.#pluginCall(plugin, name, []);
    } finally {
      if (evenIfDisabled && plugin.enabled) plugin.enabled = wasEnabled;
    }
  }

  /**
   * Runs `run`, which calls the callback `name`, and gives its result. From
   * inside that callback nothing is run and the result is `nested`.
   */
  #notInside<T>(name: string, nested: T, run: () => T): T {
    if (this.#inProgress.has(name)) return nested;
    this.#inProgress.add(name);
    try {
      return run();
    } finally {
      this.#inProgress.delete(name);
    }
  }

  /** `OnPluginCommand` for one line of a command: false if the line is to be skipped. */
  #commandWanted(line: ByteString): boolean {
    return this.#notInside("OnPluginCommand", true, () =>
      this.#vetoCallback("OnPluginCommand", [bytesValue(line)]),
    );
  }

  /**
   * One of the world script's handlers, named by a world option, with no
   * arguments. A name starting with `!` is executed as a command instead.
   */
  #worldHandler(option: string): void {
    if (this.#dead !== null) return;
    const name = this.#model.options.text(option);
    if (name === "") return;
    if (name.startsWith("!")) {
      this.execute(name.slice(1));
      return;
    }
    if (!this.#model.options.on("enable_scripts") || this.#failedWorldHandlers.has(name)) return;
    const outcome = this.withActionSource(ACTION_SOURCE.WORLD_ACTION, () =>
      this.#call(null, name, [], { owner: null, type: "callback", name }),
    );
    if (outcome.kind === "error" || outcome.kind === "missing") this.#failedWorldHandlers.add(name);
  }

  // ================================================================ notes

  /**
   * `Tell`: text in a note style, without ending the line. Held back while
   * the world is loading, or if a MUD line is half received while `#dispatch`
   * holds notes.
   */
  #tell(text: ByteString, style: NoteStyle): void {
    if (text.length === 0) return;
    const current = this.#buffer.current;
    if (
      this.#loading ||
      current === undefined ||
      (this.#notesNotWanted &&
        current.text.length !== 0 &&
        (current.flags & LINE.NOTE_OR_COMMAND) === 0)
    ) {
      this.#outstanding.push({ text, fore: style.fore, back: style.back, style: style.flags });
      return;
    }
    const saved = this.#noteStyle;
    this.#noteStyle = style;
    try {
      if ((current.flags & LINE.NOTE_OR_COMMAND) !== LINE.COMMENT) this.#display("", LINE.COMMENT);
      this.#setStyle(style.fore, style.back, style.flags & 0x0f, style.link ?? null);
      this.#display(text, LINE.COMMENT);
    } finally {
      this.#noteStyle = saved;
    }
  }

  #colourNote(text: ByteString, fore: number, back: number): void {
    this.note(text, { fore, back, flags: 0 });
  }

  tell(text: ByteString, style: NoteStyle): void {
    this.#tell(cString(text), style);
  }

  note(text: ByteString, style: NoteStyle): void {
    let message = cString(text);
    if (!message.endsWith("\r\n")) message += "\r\n";
    this.#tell(message, style);
    this.#setNewLineColour(0);
  }

  noteHr(): void {
    const current = this.#buffer.current;
    if (current !== undefined && current.text.length > 0) this.#startNewLine(true, 0);
    const line = this.#buffer.current;
    if (line === undefined) return;
    line.flags = LINE.HORIZ_RULE;
    this.#startNewLine(true, 0);
  }

  simulate(text: ByteString): void {
    // As MUD input: packet callbacks, telnet and colour codes, triggers, at
    // once. A decoder of its own reads it, so that a decoder in the middle of
    // a chunk is never re-entered.
    const sink: DecoderSink = { consumed: 0, needBegin: true };
    const was = this.#simulating;
    this.#simulating = true;
    try {
      this.#feed(this.#makeDecoder(sink), sink, toBytes(cString(text)));
    } finally {
      this.#simulating = was;
    }
  }

  deleteLines(count: number): void {
    if (this.#inSendToScript || count <= 0) return;
    const lines = this.#buffer.lines;
    let n = count;
    const current = this.#buffer.current;
    if (current !== undefined && current.text.length === 0) n++;
    let firstRemoved: PhysLine | undefined;
    while (n > 0 && lines.length > 0) {
      firstRemoved = lines.pop();
      this.#buffer.total--;
      n--;
    }
    if (firstRemoved !== undefined) this.#buffer.deletedFrom(firstRemoved.id);
    const tail = lines[lines.length - 1];
    if (tail === undefined || (tail.flags & LINE.COMMENT) === 0 || tail.hardReturn) {
      this.#buffer.push(0, { ...this.#mudStyle }, this.#deps.clock.now());
    }
  }

  deleteOutput(): void {
    this.#buffer.lines.length = 0;
    this.#buffer.cleared();
    this.#buffer.push(0, { ...this.#mudStyle }, this.#deps.clock.now());
  }

  // ================================================================ commands

  /**
   * A line typed by the player (`CSendView::OnChar`, `SendCommand`). It is a
   * secret line when the page marked it (its line was masked when Enter was
   * pressed) or when the MUD has echo off as the core takes it; this is the
   * only place that decides, and the decision travels with the line from
   * here to the wire.
   *
   * A "send now" macro (`SendMacro`) comes this way too (`macro`): auto-say
   * is off for it, and it is kept out of the history when the world's
   * `do_not_add_macros_to_command_history` is on.
   */
  #typedCommand(typed: ByteString, marked = false, macro = false): void {
    if (marked || this.#noEcho) {
      this.#secretCommand(typed, marked);
      return;
    }
    if (this.#dead !== null) {
      // Until the world is loaded again a command goes to the MUD as typed.
      this.#sendMsg(typed, this.#model.options.on("display_my_input"), false, false);
      return;
    }
    const entered = this.#chainCallback("OnPluginCommandEntered", typed);
    if (entered === "\t" || entered === "\r") return;
    const options = this.#model.options;
    this.#omitFromHistory = false;
    let full = entered;
    let autoSay = !macro && options.on("enable_auto_say");
    const override = options.text("auto_say_override_prefix");
    if (autoSay && override !== "" && full.startsWith(override)) {
      autoSay = false;
      full = full.slice(override.length);
    }
    if (
      autoSay &&
      full !== "" &&
      options.on("autosay_exclude_non_alpha") &&
      !/^[A-Za-z0-9]/.test(full)
    ) {
      autoSay = false;
    }
    const sayString = options.text("auto_say_string");
    if (autoSay && full.startsWith(sayString)) autoSay = false;
    const translate = (s: ByteString): ByteString =>
      options.on("translate_backslash_sequences") ? fixupEscapeSequences(s) : s;
    if (autoSay) {
      const reEvaluate = options.on("re_evaluate_auto_say");
      if (!reEvaluate && !this.#checkConnected()) return;
      const stacking = options.num("enable_command_stack");
      options.setNumber("enable_auto_say", 0);
      options.setNumber("enable_command_stack", 0);
      try {
        for (const line of full === "" ? [] : full.split("\r\n")) {
          if (reEvaluate) {
            this.#executionDepth = 0;
            if (this.execute(translate(sayString + line)) !== RESULT.OK) break;
          } else {
            this.#sendMsg(
              sayString + line,
              options.on("display_my_input"),
              false,
              options.on("log_input"),
            );
          }
        }
      } finally {
        options.setNumber("enable_auto_say", 1);
        options.setNumber("enable_command_stack", stacking);
      }
    } else {
      this.#executionDepth = 0;
      if (this.execute(translate(full)) !== RESULT.OK) return;
    }
    if (macro && options.on("do_not_add_macros_to_command_history")) return;
    if (!this.#omitFromHistory) this.#addToHistory(typed, true);
  }

  /**
   * A secret line: typed while the MUD had echo off, normally a password.
   * It goes to the MUD as one literal line: no auto-say, no script prefix,
   * no command stack and no speedwalk. It is not echoed (an alias's "echo
   * alias" included), not logged, not kept in the command history or as the
   * last command sent, not counted for spam prevention, and a packet
   * carrying it is dumped by its heading alone. Everything sent while it is
   * handled is secret too, whatever the echo state is when it goes.
   *
   * As in MUSHclient, plugins' `OnPluginCommandEntered`, `OnPluginCommand`,
   * `OnPluginSend` and `OnPluginSent` receive it and aliases are matched
   * against it; an alias that matched it keeps its wildcards for its own
   * script, and forgets the match once that has run.
   *
   * When the page had not marked it (the MUD turned echo off before the
   * page heard), the page is told at once to forget it.
   */
  #secretCommand(typed: ByteString, marked: boolean): void {
    if (!marked) this.#deps.output.forgetCommand?.(typed);
    const savedOwner = this.#current;
    this.#secretLine++;
    try {
      if (this.#dead !== null) {
        this.#sendMsg(typed, false, false, false);
        return;
      }
      const entered = this.#chainCallback("OnPluginCommandEntered", typed);
      if (entered === "\t" || entered === "\r") return;
      this.#executionDepth = 1;
      this.#current = null;
      const line = cString(entered);
      if (!this.#commandWanted(line)) return;
      if (line === "") {
        if (this.#checkConnected()) this.#sendMsg("\r\n", false, false, false);
        return;
      }
      this.#evaluateCommand(line, true);
    } finally {
      this.#secretLine--;
      this.#executionDepth = 0;
      this.#current = savedOwner;
    }
  }

  /**
   * A clicked link whose action sends (`CMUSHView::OnLButtonUp`): only its
   * first action counts (the actions of a pop-up menu are separated by "|"),
   * and nothing happens for an empty one or one holding `&text;`.
   *
   * - On a note line (everything `Hyperlink` writes): an action
   *   `!!<24 hex digits>:<routine>(<argument>)` calls that routine in that
   *   plugin with the argument as one string (`CallPlugin`), with a white on
   *   red note when the plugin is not installed, the routine is not in it,
   *   or calling it failed; any other action is run as `Execute` runs it
   *   (aliases, the command stack, speedwalks), with the nesting count reset.
   *   Neither needs a connection, and neither adds to the command history.
   * - On a line from the MUD: when connected, sent as `SendMsg` sends it,
   *   echoed if `echo_hyperlink_in_output_window` is on, logged as input is,
   *   and added to the command history if `hyperlink_adds_to_command_history`.
   */
  #linkCommand(text: ByteString, noteLine: boolean): void {
    const bar = text.indexOf("|");
    const action = bar === -1 ? text : text.slice(0, bar);
    if (text === "" || text.includes("&text;")) return;
    const options = this.#model.options;
    if (noteLine) {
      const call = pluginCallOf(action);
      if (call !== null) {
        this.#linkCallPlugin(call.id, call.routine, call.argument);
        return;
      }
      this.#executionDepth = 0;
      this.execute(action);
      return;
    }
    if (!this.#checkConnected()) return;
    this.#sendMsg(
      action,
      options.on("echo_hyperlink_in_output_window"),
      false,
      options.on("log_input"),
    );
    if (options.on("hyperlink_adds_to_command_history")) this.#addToHistory(action, true);
  }

  /** `CallPlugin` from a link, with the notes the click handler writes for its codes. */
  #linkCallPlugin(id: string, routine: string, argument: ByteString): void {
    const plugin = this.#model.plugin(id);
    const note = (text: string): void => this.#colourNote(text, WHITE, RED);
    // MUSHclient's own "plugin" for the links of its debug summary (stdafx.h
    // DEBUG_PLUGIN_ID, handled by DebugHelper in world_debug.cpp): lists of
    // items and the editors, which WebMUSH does not have. Said as that, not as
    // a plugin that is not installed.
    if (plugin === undefined && id.toLowerCase() === DEBUG_SUMMARY_ID) {
      note(`MUSHclient's debug summary link "${routine}" is not available in WebMUSH`);
      return;
    }
    if (plugin === undefined) {
      note(`Plugin "${id}" is not installed`);
      return;
    }
    const name = plugin.header.name;
    if (!plugin.enabled) return;
    if (routine === "" || !this.#deps.scripts.has(plugin.id, routine)) {
      note(`Script routine "${routine}" is not in plugin ${name}`);
      return;
    }
    const outcome = this.#call(plugin.id, routine, [bytesValue(argument)], {
      owner: plugin.id,
      type: "callback",
      name: routine,
    });
    if (outcome.kind === "missing") {
      note(`Script routine "${routine}" is not in plugin ${name}`);
    } else if (outcome.kind !== "ok") {
      note(`An error occurred calling plugin ${name}`);
    }
  }

  /**
   * The command history. Nothing is added while the MUD has echo off, even
   * with `always_record_command_history` on (MUSHclient adds it then): a
   * password is kept nowhere. A line the command window adds (typed, or a
   * link's action: `view`) is also left out while the player has the
   * command echo off, unless the world always records the history, as the
   * command window's `AddToCommandHistory` tests; `PushCommand`,
   * `SendPush` and `SendSpecial` add it whatever the echo.
   */
  #addToHistory(text: ByteString, view = false): void {
    if (this.#noEcho) return;
    if (view && this.#playerNoEcho && !this.#model.options.on("always_record_command_history"))
      return;
    if (text.length === 0 || text === this.#history[this.#history.length - 1]) return;
    this.#history.push(text);
    const max = this.#model.options.num("history_lines");
    while (this.#history.length > max) this.#history.shift();
  }

  commandHistory(): readonly ByteString[] {
    return this.#history;
  }

  /** MUSHclient asks whether to reconnect; WebMUSH says the connection is not open. */
  #checkConnected(): boolean {
    if (this.#connectPhase === "connected") return true;
    if (this.#connectPhase === "closed") {
      this.#colourNote(
        `The connection to ${this.#model.options.text("name")} is not open.`,
        WHITE,
        RED,
      );
    }
    return false;
  }

  /**
   * `Execute`: the command pipeline with every owner's aliases. Nesting is
   * limited to 20, after which it returns 30041.
   */
  execute(command: ByteString): ResultCode {
    const savedOwner = this.#current;
    if (++this.#executionDepth > MAX_EXECUTION_DEPTH) {
      this.#executionDepth--;
      return RESULT.COMMANDS_NESTED_TOO_DEEPLY;
    }
    try {
      this.#current = null;
      const options = this.#model.options;
      let text = cString(command);
      const prefix = options.text("script_prefix");
      if (prefix !== "" && text.startsWith(prefix)) {
        const script = text.slice(prefix.length);
        if (options.on("enable_scripts")) {
          this.#inSendToScript = false;
          const name = "Command line";
          this.#runChunk(null, script, name, { owner: null, type: "script", name });
          this.#inSendToScript = true;
          return RESULT.OK;
        }
        if (/^\s*(world\.|\$world->)/i.test(script)) {
          this.#colourNote(
            "Warning - you appear to be doing a script command but scripting is not enabled.",
            WHITE,
            DARK_BLUE,
          );
        }
      }
      const stack = options.text("command_stack_character");
      if (options.on("enable_command_stack") && stack !== "") {
        const ch = stack.charAt(0);
        if (text.startsWith(ch)) text = text.slice(1);
        else
          text = text
            .split(ch + ch)
            .map((part) => part.split(ch).join("\r\n"))
            .join(ch);
      }
      text = text.split("\r\n").join("\n");
      const lines = text === "" ? [""] : text.split("\n");
      for (const raw of lines) {
        if (!this.#commandWanted(raw)) continue;
        const line = cString(raw);
        if (line === "") {
          if (!this.#checkConnected()) return RESULT.WORLD_CLOSED;
          this.#sendMsg("\r\n", options.on("display_my_input"), false, options.on("log_input"));
          continue;
        }
        if (this.#evaluateCommand(line)) break;
      }
      return RESULT.OK;
    } finally {
      this.#executionDepth--;
      this.#current = savedOwner;
    }
  }

  /**
   * `EvaluateCommand`: a speedwalk first, then every owner's aliases
   * (negative-sequence plugins, world, other plugins), else sent as typed;
   * alias script functions run afterwards, in match order. True stops
   * further lines of the command.
   */
  #evaluateCommand(full: ByteString, secret = false): boolean {
    if (!secret) return this.#evaluateLine(full, false, []);
    // A secret line's matches are forgotten once the aliases' scripts have
    // run, so no world function can read the password back later.
    const touched: AliasItem[] = [];
    try {
      return this.#evaluateLine(full, true, touched);
    } finally {
      for (const item of touched) {
        item.lastMatch = null;
        item.kept = null;
      }
    }
  }

  /** `EvaluateCommand` itself; a secret line has no speedwalk and no alias echo. */
  #evaluateLine(full: ByteString, secret: boolean, touched: AliasItem[]): boolean {
    const options = this.#model.options;
    const input = full.replace(/\r/g, "");
    if (input === "") return false;
    const speedPrefix = options.text("speed_walk_prefix");
    if (!secret && options.on("enable_speed_walk") && input.startsWith(speedPrefix)) {
      const walk = evaluateSpeedwalk(
        input.slice(speedPrefix.length),
        options.text("speed_walk_filler"),
      );
      if (walk !== "") {
        if (walk.startsWith("*")) {
          this.#colourNote(walk.slice(1), WHITE, RED);
          return true;
        }
        if (!this.#checkConnected()) return true;
        this.#sendMsg(walk, options.on("display_my_input"), true, options.on("log_input"));
      }
      return false;
    }
    const matched: AliasItem[] = [];
    const oneShots: OneShot<AliasItem>[] = [];
    const echo = { pending: !secret && options.on("display_my_input") };
    if (options.on("enable_aliases")) {
      for (const owner of this.#model.matchingOrder()) {
        if (owner instanceof PluginImpl && !owner.active) continue;
        this.#current = owner.id;
        const abort = this.#aliasPass(owner, input, matched, oneShots, echo, touched);
        this.#current = null;
        if (abort) return true;
      }
    }
    if (matched.length === 0) {
      if (!this.#checkConnected()) return true;
      this.#sendMsg(input, options.on("display_my_input"), false, options.on("log_input"));
      return false;
    }
    for (const item of matched) {
      const owner = this.#findAliasOwner(item);
      if (owner === undefined) continue;
      this.#current = owner.id;
      this.#executeAliasScript(owner, item, input);
      this.#current = null;
    }
    for (const { owner, item } of oneShots) {
      if (!this.#loaded(owner) || item.executing) continue;
      // A script may have replaced the item with another of the same name.
      if (owner.aliases.get(item.internalName) !== item) continue;
      owner.aliases.remove(item.internalName);
    }
    this.#current = null;
    return false;
  }

  /** `ProcessOneAliasSequence`. True aborts the command. */
  #aliasPass(
    owner: OwnerImpl,
    line: ByteString,
    matched: AliasItem[],
    oneShots: OneShot<AliasItem>[],
    echo: { pending: boolean },
    touched: AliasItem[] = [],
  ): boolean {
    const options = this.#model.options;
    for (let i = 0; i < owner.aliases.ordered().length; i++) {
      const item = owner.aliases.ordered()[i];
      if (item === undefined || !item.fields.enabled) continue;
      this.#aliasesEvaluated++;
      // `ProcessOneAliasSequence` empties the kept wildcards before each
      // attempt: after a failed match they are empty (the pattern keeps its
      // last match).
      item.kept = null;
      const state = this.#exec(item, owner, "alias", line, 0);
      if (state === null) continue;
      const wasExecuting = item.executing;
      item.executing = true;
      try {
        item.kept = state;
        this.#aliasesMatched++;
        this.#aliasesMatchedTotal++;
        if (item.fields.one_shot) oneShots.push({ owner, item });
        if (item.fields.omit_from_command_history) this.#omitFromHistory = true;
        item.lastMatch = state;
        touched.push(item);
        // A matched alias starts a note line, which ends a waiting prompt.
        const current = this.#buffer.current;
        if (current !== undefined && (current.flags & LINE.NOTE_OR_COMMAND) !== LINE.COMMENT) {
          this.#display("", LINE.COMMENT);
        }
        if (echo.pending && item.fields.echo_alias) {
          const log = options.on("log_input");
          this.#display(line + "\r\n", LINE.USER_INPUT | (log ? LINE.LOG_LINE : 0));
          echo.pending = false;
          if (log) this.#log.command(line);
        }
        item.matched++;
        item.whenMatched = this.#deps.clock.now();
        let sendText: ByteString;
        try {
          sendText = fixSendText(fixupEscapeSequences(item.fields.send), {
            sendTo: item.fields.send_to,
            match: state,
            lowerWildcards: false,
            expandVariables: item.fields.expand_variables,
            expandWildcards: true,
            fixRegexps: false,
            isRegexp: false,
            throwErrors: true,
            name: this.#itemLabel(item),
            variable: (name) => owner.variables.get(name),
          });
        } catch (error) {
          if (!(error instanceof SendTextError)) throw error;
          this.#colourNote(error.message, WHITE, RED);
          return true;
        }
        matched.push(item);
        const toMud = [
          SEND_TO.WORLD,
          SEND_TO.COMMAND_QUEUE,
          SEND_TO.SPEEDWALK,
          SEND_TO.IMMEDIATE,
        ] as const;
        if (sendText !== "" && (toMud as readonly number[]).includes(item.fields.send_to)) {
          if (!this.#checkConnected()) return true;
        }
        const target = this.#itemTarget(owner, "alias", item);
        const extra = this.#sendTo(
          item.fields.send_to,
          sendText,
          item.fields.omit_from_output,
          item.fields.omit_from_log,
          `Alias: ${item.fields.name}`,
          `Alias: ${target.description}`,
          item.fields.variable,
          "",
          target,
        );
        if (extra !== "") this.#display(extra, LINE.COMMENT);
        if (!item.fields.keep_evaluating) break;
      } finally {
        item.executing = wasExecuting;
      }
    }
    return false;
  }

  /** `ExecuteAliasScript`: `(name, line, wildcards)`. */
  #executeAliasScript(owner: OwnerImpl, item: AliasItem, line: ByteString): void {
    const name = item.fields.script;
    if (name === "") return;
    if (item.scriptFailed) {
      this.#warnInactive("Alias", name);
      return;
    }
    const target = this.#itemTarget(owner, "alias", item);
    const wasExecuting = item.executing;
    item.executing = true;
    let outcome: ScriptOutcome;
    try {
      outcome = this.#call(
        owner.id,
        name,
        [bytesValue(this.#itemLabel(item)), bytesValue(line), this.#wildcardsTable(item.lastMatch)],
        target,
      );
    } finally {
      item.executing = wasExecuting;
    }
    this.#afterItemScript(owner, item, outcome, target, "alias");
  }

  /**
   * `SendMsg`: one line at a time, each sent now or, with a speedwalk delay,
   * queued when asked or when the queue already holds something.
   */
  #sendMsg(text: ByteString, echo: boolean, queue: boolean, log: boolean): void {
    if (this.#inProgress.has("OnPluginSent")) return;
    // Secret as it is sent: echo off now, or part of handling a secret line.
    // A queued line keeps this flag until it goes.
    const secret = this.#noEcho || this.#secretLine > 0;
    // The player's No Command Echo stops the echo here only, as MUSHclient's
    // `SendMsg` tests its flag; what goes straight to the wire (`DoSendMsg`)
    // is echoed as asked.
    const echoIt = echo && !secret && !this.#playerNoEcho;
    let message = text.endsWith("\r\n") ? text.slice(0, -2) : text;
    message = cString(message);
    const lines = message === "" ? [""] : message.split("\r\n");
    const delay = this.#model.options.num("speed_walk_delay");
    for (const line of lines) {
      if (delay !== 0 && (queue || this.#queued.length > 0)) {
        this.#queued.push({ text: line, echo: echoIt, log, queued: queue, secret });
        this.#armQueue();
      } else {
        this.#doSendMsg(line, echoIt, log, secret);
      }
    }
  }

  /** The speedwalk queue's own timer: each tick sends immediate entries up to and including one queued one. */
  #armQueue(): void {
    if (this.#queueTimer !== null) return;
    const delay = Math.min(30000, this.#model.options.num("speed_walk_delay"));
    // The queue's timer runs only at a positive rate (`ChangeTimerRate`).
    if (delay <= 0) return;
    this.#queueTimer = this.#deps.loop.after(delay, () => {
      this.#queueTimer = null;
      this.submit({
        kind: "page",
        run: () => {
          while (this.#queued.length > 0) {
            const next = this.#queued.shift();
            if (next === undefined) break;
            this.#doSendMsg(next.text, next.echo, next.log, next.secret);
            if (next.queued) break;
          }
          if (this.#queued.length > 0) this.#armQueue();
        },
      });
    });
  }

  /**
   * `ChangeTimerRate`, when the speedwalk delay changes: the queue's timer
   * starts again at the new rate (kept within 0 to 30000 ms); at 0 every
   * queued command is sent at once. Those are echoed only if they were also
   * to be logged, because MUSHclient tests the queue's echo letters here
   * without the case-folding its timer uses, and the lower-case letters are
   * the ones that are not logged.
   */
  #changeQueueRate(): void {
    this.#queueTimer?.cancel();
    this.#queueTimer = null;
    const rate = Math.max(0, Math.min(30000, this.#model.options.num("speed_walk_delay")));
    if (rate > 0) {
      if (this.#queued.length > 0) this.#armQueue();
      return;
    }
    while (this.#queued.length > 0) {
      const next = this.#queued.shift();
      if (next === undefined) break;
      this.#doSendMsg(next.text, next.echo && next.log, next.log, next.secret);
    }
  }

  /** `SetSpeedWalkDelay`: MUSHclient's member set as given (a C `short`), then the rate changed. */
  setSpeedWalkDelay(delay: number): void {
    this.#model.options.setUnchecked("speed_walk_delay", delay);
  }

  /** `SendPkt`: bytes to the MUD as they are, with no callbacks, echo, log or doubled 0xFF. */
  sendPacket(bytes: Uint8Array): ResultCode {
    if (this.#connectPhase !== "connected") return RESULT.WORLD_CLOSED;
    this.#sendRaw(bytes);
    return RESULT.OK;
  }

  /**
   * `DoSendMsg`: `OnPluginSend` may veto; repeats counted for spam
   * prevention; `OnPluginSent`; the echo (which ends a waiting prompt); the
   * log; then the bytes, with 0xFF doubled.
   *
   * A line sent while the MUD has echo off (`secret`: it is asking for a
   * password) is kept nowhere: not echoed, not written to the log file (MUSHclient
   * writes it when input is logged), not remembered as the last command sent
   * and not counted for spam prevention. Plugins' `OnPluginSend` and
   * `OnPluginSent` still receive it, as in MUSHclient.
   */
  #doSendMsg(
    text: ByteString,
    echo: boolean,
    log: boolean,
    secret = this.#noEcho || this.#secretLine > 0,
  ): void {
    if (this.#inProgress.has("OnPluginSent") || this.#connectPhase !== "connected") return;
    const options = this.#model.options;
    let str = text.endsWith("\r\n") ? text : text + "\r\n";
    const bare = str.slice(0, -2);
    const wanted = this.#notInside("OnPluginSend", true, () =>
      this.#vetoCallback("OnPluginSend", [bytesValue(bare)]),
    );
    if (!wanted) return;
    if (secret) {
      this.#lastCommandSent = "";
      this.#lastCommandCount = 0;
      echo = false;
      log = false;
    } else if (str === this.#lastCommandSent) this.#lastCommandCount++;
    else {
      this.#lastCommandSent = str;
      this.#lastCommandCount = 1;
    }
    const spamLimit = options.num("spam_line_count");
    const spam = options.text("spam_message");
    if (!secret && options.on("enable_spam_prevention") && spamLimit > 2 && spam !== "") {
      if (this.#lastCommandCount > spamLimit) {
        this.#lastCommandCount = 0;
        this.#doSendMsg(spam, options.on("display_my_input"), options.on("log_input"));
        this.#lastCommandSent = str;
        this.#lastCommandCount = 1;
      }
    }
    this.#notInside("OnPluginSent", undefined, () =>
      this.#allCallback("OnPluginSent", [bytesValue(bare)]),
    );
    if (echo) this.#display(str, LINE.USER_INPUT | (log ? LINE.LOG_LINE : 0));
    if (log) this.#log.command(str);
    // The built-in mapper follows what is sent (a secret line is kept nowhere).
    if (!secret) this.#mapper.sent(str);
    this.#linesSent++;
    if (!options.on("do_not_translate_iac_to_iac_iac")) str = str.replace(/\xff/g, "\xff\xff");
    this.#toMud(toBytes(str), secret);
  }

  #sendRaw(bytes: Uint8Array): void {
    if (bytes.length > 0) this.#toMud(bytes);
  }

  /** Bytes to the wire, counted (`SendPacket`'s `m_nBytesOut`). */
  #toMud(bytes: Uint8Array, secret = false): void {
    this.#packetsOut++;
    if (this.#debugPackets) this.#dumpPacket("Sent ", fromBytes(bytes), this.#packetsOut, secret);
    this.#bytesOut += bytes.length;
    this.#deps.output.sendToMud(bytes);
  }

  #sendGuard(): ResultCode | null {
    if (this.#connectPhase !== "connected") return RESULT.WORLD_CLOSED;
    if (this.#inProgress.has("OnPluginSent")) return RESULT.ITEM_IN_USE;
    return null;
  }

  send(text: ByteString): ResultCode {
    const refused = this.#sendGuard();
    if (refused !== null) return refused;
    this.#sendMsg(text, this.#model.options.on("display_my_input"), false, false);
    return RESULT.OK;
  }

  sendNoEcho(text: ByteString): ResultCode {
    const refused = this.#sendGuard();
    if (refused !== null) return refused;
    this.#sendMsg(text, false, false, false);
    return RESULT.OK;
  }

  sendImmediate(text: ByteString): ResultCode {
    const refused = this.#sendGuard();
    if (refused !== null) return refused;
    this.#doSendMsg(
      cString(text),
      this.#model.options.on("display_my_input"),
      this.#model.options.on("log_input"),
    );
    return RESULT.OK;
  }

  sendPush(text: ByteString): ResultCode {
    const refused = this.#sendGuard();
    if (refused !== null) return refused;
    this.#sendMsg(text, this.#model.options.on("display_my_input"), false, false);
    this.#addToHistory(cString(text));
    return RESULT.OK;
  }

  sendSpecial(
    text: ByteString,
    echo: boolean,
    queue: boolean,
    log: boolean,
    history: boolean,
  ): ResultCode {
    const refused = this.#sendGuard();
    if (refused !== null) return refused;
    this.#sendMsg(text, echo, queue, log);
    if (history) this.#addToHistory(cString(text));
    return RESULT.OK;
  }

  logSend(text: ByteString): ResultCode {
    const refused = this.#sendGuard();
    if (refused !== null) return refused;
    // `LogSend`: `Send`, then the whole message logged as a command.
    this.#sendMsg(text, this.#model.options.on("display_my_input"), false, false);
    this.#log.command(cString(text));
    return RESULT.OK;
  }

  queue(text: ByteString, echo: boolean): ResultCode {
    const refused = this.#sendGuard();
    if (refused !== null) return refused;
    this.#sendMsg(text, echo, true, false);
    return RESULT.OK;
  }

  discardQueue(): number {
    const n = this.#queued.length;
    this.#queued = [];
    return n;
  }

  evaluateSpeedwalk(text: ByteString): ByteString {
    return evaluateSpeedwalk(text, this.#model.options.text("speed_walk_filler"));
  }

  /**
   * `SendTo`: where a trigger's, alias's or timer's text goes. Returns the
   * output text gathered so far (send-to-output), which the caller writes
   * when MUSHclient writes it.
   */
  #sendTo(
    where: SendTo,
    text: ByteString,
    omitFromOutput: boolean,
    omitFromLog: boolean,
    notepadTitle: ByteString,
    chunkName: ByteString,
    variable: ByteString,
    extra: ByteString,
    target: DeathTarget,
  ): ByteString {
    const options = this.#model.options;
    const emptyAllowed = [
      SEND_TO.NOTEPAD,
      SEND_TO.APPEND_TO_NOTEPAD,
      SEND_TO.REPLACE_NOTEPAD,
      SEND_TO.OUTPUT,
      SEND_TO.LOG_FILE,
      SEND_TO.VARIABLE,
    ] as readonly number[];
    if (!emptyAllowed.includes(where) && text === "") return extra;
    const echo = omitFromOutput ? false : options.on("display_my_input");
    const log = omitFromLog ? false : options.on("log_input");
    switch (where) {
      case SEND_TO.COMMAND:
        this.#deps.output.commandBox(text);
        break;
      case SEND_TO.WORLD:
        this.#sendMsg(text, echo, false, log);
        break;
      case SEND_TO.COMMAND_QUEUE:
        this.#sendMsg(text, echo, true, log);
        break;
      case SEND_TO.STATUS: {
        const end = text.indexOf("\r\n");
        this.#deps.output.statusLine(end === -1 ? text : text.slice(0, end));
        break;
      }
      case SEND_TO.NOTEPAD:
        this.#deps.output.notepad("new", notepadTitle, text + "\r\n");
        break;
      case SEND_TO.APPEND_TO_NOTEPAD:
        this.#deps.output.notepad("append", notepadTitle, text + "\r\n");
        break;
      case SEND_TO.REPLACE_NOTEPAD:
        this.#deps.output.notepad("replace", notepadTitle, text + "\r\n");
        break;
      case SEND_TO.OUTPUT:
        return extra + text + (text.endsWith("\r\n") ? "" : "\r\n");
      case SEND_TO.LOG_FILE:
        this.#log.sendTo(text);
        break;
      case SEND_TO.VARIABLE:
        this.#model.owner(this.#current)?.variables.set(variable, text);
        break;
      case SEND_TO.EXECUTE: {
        const saved = options.num("log_input");
        if (omitFromLog) options.setNumber("log_input", 0);
        try {
          this.execute(text);
        } finally {
          options.setNumber("log_input", saved);
        }
        break;
      }
      case SEND_TO.SPEEDWALK: {
        const walk = this.evaluateSpeedwalk(text);
        if (walk !== "") {
          if (walk.startsWith("*")) {
            this.#colourNote(walk.slice(1), WHITE, RED);
            return extra;
          }
          this.#sendMsg(walk, echo, true, log);
        }
        break;
      }
      case SEND_TO.SCRIPT:
      case SEND_TO.SCRIPT_AFTER_OMIT:
        if (where === SEND_TO.SCRIPT) this.#inSendToScript = true;
        this.#runChunk(this.#current, text, chunkName, target);
        break;
      case SEND_TO.IMMEDIATE:
        this.#doSendMsg(text, echo, log);
        break;
      default:
        break;
    }
    return extra;
  }

  // ================================================================ tracing, bookmarks, entities

  get tracing(): boolean {
    return this.#tracing;
  }

  setTrace(on: boolean): void {
    this.#tracing = on;
  }

  /**
   * `Trace`: nothing unless tracing. Tracing is off while the first plugin
   * that has `OnPluginTrace` is told, so that its own traces do not loop;
   * if none has it the message is written as a note.
   */
  trace(message: ByteString): void {
    if (!this.#tracing) return;
    const text = cString(message);
    this.#tracing = false;
    let handled: boolean;
    try {
      handled = this.#firstCallback("OnPluginTrace", [bytesValue(text)]);
    } finally {
      this.#tracing = true;
    }
    if (handled) return;
    this.note(`TRACE: ${text}`, this.#currentNoteStyle());
  }

  bookmark(line: number, set: boolean): void {
    const l = this.#buffer.lines[line - 1];
    if (line <= 0 || l === undefined) return;
    if (set) l.flags |= LINE.BOOKMARK;
    else l.flags &= ~LINE.BOOKMARK;
  }

  entity(name: ByteString): ByteString | undefined {
    return this.#entities.get(name);
  }

  setEntity(name: ByteString, contents: ByteString): void {
    if (contents === "") this.#entities.delete(name);
    else this.#entities.set(name, contents);
  }

  get entityCount(): number {
    return this.#entities.size;
  }

  setCustomColour(
    index: number,
    change: { text?: number; back?: number; name?: ByteString },
  ): void {
    if (!(index >= 0 && index < 16)) return;
    const m = this.#model;
    if (change.text !== undefined) m.customText[index] = change.text & 0xffffff;
    if (change.back !== undefined) m.customBack[index] = change.back & 0xffffff;
    if (change.name !== undefined) m.customNames[index] = change.name;
    if (change.text !== undefined || change.back !== undefined) this.#coloursChanged();
  }

  /** `SetNormalColour`, `SetBoldColour` (methods_colours.cpp): the colour is kept as 24 bits. */
  setAnsiColour(bold: boolean, index: number, rgb: number): void {
    if (!(index >= 0 && index < 8)) return;
    const m = this.#model;
    (bold ? m.ansiBold : m.ansiNormal)[index] = rgb & 0xffffff;
    this.#coloursChanged();
  }

  /** `SetChanged` (methods_utilities.cpp): the document's `SetModifiedFlag`. */
  setModified(modified: boolean): void {
    this.#model.modified = modified;
  }

  // ================================================================ the log file

  openLog(name: ByteString, append: boolean): ResultCode {
    return this.#log.open(name, append);
  }

  closeLog(): ResultCode {
    return this.#log.close();
  }

  writeLog(text: ByteString): ResultCode {
    return this.#log.writeLog(text);
  }

  flushLog(): ResultCode {
    return this.#log.flush();
  }

  get logOpen(): boolean {
    return this.#log.isOpen;
  }

  get logName(): ByteString {
    return this.#log.name;
  }

  logSessionStart(append: boolean): LogSessionStart {
    const o = this.#model.options;
    return {
      raw: o.on("log_raw"),
      lines: this.#buffer.count(),
      append,
      worldName: o.on("write_world_name_to_log"),
      preamble: o.text("log_file_preamble"),
      output: o.on("log_output"),
      commands: o.on("log_input"),
      notes: o.on("log_notes"),
      name: this.#log.suggestedName(),
    };
  }

  logSession(choice: LogSessionRequest): ResultCode {
    if (this.#log.isOpen) return RESULT.LOG_FILE_ALREADY_OPEN;
    const o = this.#model.options;
    let lines = Math.max(0, Math.trunc(choice.lines));
    if (!o.on("log_raw")) {
      o.setNumber("log_output", choice.output ? 1 : 0);
      o.setNumber("log_input", choice.commands ? 1 : 0);
      o.setNumber("log_notes", choice.notes ? 1 : 0);
      // Lines that came while the dialog was up are written too.
      const count = this.#buffer.count();
      if (lines > 0 && count > choice.linesThen) lines += count - choice.linesThen;
    }
    return this.#log.session(
      {
        name: withDefaultExtension(choice.name),
        append: choice.append,
        lines,
        worldName: choice.worldName,
        preamble: choice.preamble,
      },
      this.#buffer.lines,
    );
  }

  toggleWrap(): void {
    const o = this.#model.options;
    o.setNumber("wrap", o.on("wrap") ? 0 : 1);
    this.#model.modified = true;
  }

  toggleNoEcho(): void {
    if (this.#noEcho || this.#playerNoEcho) {
      // MUSHclient's toggle clears its one flag whatever set it: the
      // player can turn the echo back on during a password prompt, and the
      // secret-line rules end with it.
      const wasMud = this.#noEcho;
      this.#noEcho = false;
      this.#playerNoEcho = false;
      if (wasMud) this.#deps.output.echoChanged?.(false);
    } else {
      this.#playerNoEcho = true;
    }
  }

  stopEvaluatingTriggers(allPlugins: boolean): void {
    this.#stopEvaluation = allPlugins ? STOP_ALL : STOP_THIS_OWNER;
  }

  // ================================================================ timers

  /**
   * `CheckTimerFallback`: `OnPluginTick` if more than 40 ms passed, and the
   * timers if more than the interval passed since they were last checked.
   * `fromClock` is the regular check; a check from arriving data skips the tick.
   */
  #timerFallback(fromClock: boolean): void {
    const now = this.#deps.clock.now();
    if (this.#dead !== null) return;
    if (now - this.#lastTick > 40) {
      this.#lastTick = now;
      if (this.#current === null) this.#allCallback("OnPluginTick", []);
    }
    if (now - this.#lastTimerCheck > this.#intervalMs) {
      this.#lastTimerCheck = now;
      this.#checkTimers();
    }
    if (fromClock && now - this.#lastStateSave >= this.#stateSaveIntervalMs) {
      this.#lastStateSave = now;
      this.#saveAllPluginStates();
    }
  }

  /** `CheckTimers`: the world's timers, then each enabled plugin's. */
  #checkTimers(): void {
    this.#log.checkFlush();
    if (!this.#model.options.on("enable_timers")) return;
    // MUSHclient holds timers while a plugin's script runs; here a check is
    // a task of its own, so no script is ever running when it comes.
    if (this.#current !== null) return;
    this.#checkTimerList(this.#model);
    for (const plugin of [...this.#model.plugins]) {
      if (!plugin.active) continue;
      this.runAs(plugin.id, () => this.#checkTimerList(plugin));
    }
  }

  /**
   * `CheckTimerList`: every due timer of one owner, in byte order of their
   * names. A script may delete, replace, disable or reschedule a timer that
   * is waiting its turn, so each is looked at again before it fires. Each is
   * rescheduled before it runs (an overdue one from now, so it fires once).
   * A one-shot is disabled before its action and removed after its script.
   */
  #checkTimerList(owner: OwnerImpl): void {
    const now = this.#deps.clock.now();
    const ready = (t: TimerItem): boolean =>
      t.fields.enabled &&
      !t.executing &&
      (t.fields.active_closed || this.#connectPhase === "connected") &&
      t.fireTime <= now;
    for (const timer of owner.timers.ordered().filter(ready)) {
      if (!this.#loaded(owner)) return;
      const name = timer.internalName;
      if (owner.timers.get(name) !== timer || !ready(timer)) continue;
      timer.executing = true;
      try {
        timer.matched++;
        timer.whenFired = now;
        this.#timersFired++;
        this.#timersFiredTotal++;
        if (timer.fields.at_time) timer.fireTime = addOneDay(timer.fireTime);
        else {
          timer.fireTime += spanMs(
            timer.fields.every_hour,
            timer.fields.every_minute,
            timer.fields.every_second,
          );
        }
        if (timer.fireTime <= now) resetTimer(timer, now);
        if (timer.fields.one_shot) timer.fields = { ...timer.fields, enabled: false };
        const target = this.#itemTarget(owner, "timer", timer);
        const extra = this.withActionSource(ACTION_SOURCE.TIMER_FIRED, () =>
          this.#sendTo(
            timer.fields.send_to,
            timer.fields.send,
            timer.fields.omit_from_output,
            timer.fields.omit_from_log,
            `Timer: ${timer.fields.name}`,
            `Timer: ${target.description}`,
            timer.fields.variable,
            "",
            target,
          ),
        );
        if (extra !== "") this.#display(extra, LINE.COMMENT);
        // What it sent may have reloaded the plugin.
        if (!this.#loaded(owner)) return;
        if (timer.fields.script !== "") {
          if (timer.scriptFailed) {
            // The one-shot timer stays, disabled.
            this.#warnInactive("Timer", timer.fields.script);
            continue;
          }
          const outcome = this.withActionSource(ACTION_SOURCE.TIMER_FIRED, () =>
            this.#call(owner.id, timer.fields.script, [bytesValue(this.#itemLabel(timer))], target),
          );
          this.#afterItemScript(owner, timer, outcome, target, "timer");
        }
      } finally {
        timer.executing = false;
      }
      // Looked up again by name: if it went while its script ran, the rest
      // of this owner's due timers wait for the next check.
      const still = owner.timers.get(name);
      if (still === undefined) return;
      if (still === timer && timer.fields.one_shot) owner.timers.remove(name);
    }
  }

  /**
   * `DoAfterSpecial` (methods_timers.cpp), for the current owner: a one-shot,
   * temporary, unlabelled timer that fires even while disconnected. The
   * checks are MUSHclient's, in its order, with its conversions to `int`.
   */
  doAfterSpecial(seconds: number, text: ByteString, sendTo: SendTo): ResultCode {
    if (seconds < 0.1) return RESULT.TIME_INVALID;
    const hours = cInt(seconds / 3600);
    let rest = seconds - hours * 3600;
    const minutes = cInt(rest / 60);
    rest -= minutes * 60;
    if (hours > 23) return RESULT.TIME_INVALID;
    if (sendTo < 0 || sendTo >= SEND_TO.LAST) return RESULT.OPTION_OUT_OF_RANGE;
    if (hours < 0 || hours > 23) return RESULT.TIME_INVALID;
    if (minutes < 0 || minutes > 59) return RESULT.TIME_INVALID;
    if (!(rest >= 0 && rest <= 59.9999)) return RESULT.TIME_INVALID;
    const owner = this.#model.owner(this.#current);
    if (owner === undefined) return RESULT.NO_SUCH_PLUGIN;
    const result = owner.timers.add({
      name: "",
      send: cString(text),
      every_hour: hours,
      every_minute: minutes,
      every_second: rest,
      enabled: true,
      one_shot: true,
      temporary: true,
      active_closed: true,
      send_to: sendTo,
    });
    return result.code;
  }

  // ================================================================ plugins

  beginPlugin(header: PluginHeader): PluginModel | ResultCode {
    if (this.#model.plugin(header.id) !== undefined) return RESULT.PROBLEMS_LOADING_PLUGIN;
    const plugin = new PluginImpl(header, this.#modelContext);
    this.#model.addUnlisted(plugin);
    this.#deps.scripts.createState(plugin.id);
    return plugin;
  }

  commitPlugin(id: string): ResultCode {
    const plugin = this.#model.plugin(id);
    if (plugin === undefined) return RESULT.NO_SUCH_PLUGIN;
    for (const spec of PLUGIN_CALLBACKS) {
      if (this.#dead === null && this.#deps.scripts.has(plugin.id, spec.name)) {
        plugin.callbacks.add(spec.name);
      }
    }
    plugin.timers.resetAll();
    this.#model.list(plugin);
    this.#oneCallback(plugin, "OnPluginInstall");
    return RESULT.OK;
  }

  abandonPlugin(id: string): void {
    const plugin = this.#model.plugin(id);
    if (plugin === undefined) return;
    if (plugin.header.save_state) this.#deps.saver.savePluginState(this.#model, plugin);
    this.#deps.scripts.closeState(plugin.id);
    this.#model.removePlugin(plugin.id);
  }

  removePlugin(id: string): ResultCode {
    const plugin = this.#model.plugin(id);
    if (plugin === undefined) return RESULT.NO_SUCH_PLUGIN;
    this.#oneCallback(plugin, "OnPluginClose", true);
    if (plugin.header.save_state) this.#writePluginState(plugin);
    this.#deps.scripts.closeState(plugin.id);
    this.#model.removePlugin(plugin.id);
    return RESULT.OK;
  }

  /**
   * `PluginListChanged`. Calls `OnPluginListChanged` in every plugin. If it
   * is called while those calls are being made, it only notes that the list
   * changed again, and every plugin is called once more in a later task.
   */
  pluginListChanged(): void {
    if (this.#inListChanged) {
      this.#listChangedPending = true;
      return;
    }
    this.#listChangedRepeats = 0;
    this.#callListChanged();
  }

  /**
   * Calls `OnPluginListChanged` in every plugin once. If the list changed
   * again during those calls, it queues a task that does the same again.
   * Fiendish's MUSHclient repeats this without limit. WebMUSH stops after
   * `MAX_LIST_CHANGED_REPEATS` repeats in a row, because a plugin that changes
   * the list every time it is called would be called for ever.
   */
  #callListChanged(): void {
    this.#inListChanged = true;
    this.#listChangedPending = false;
    try {
      this.#allCallback("OnPluginListChanged", []);
    } finally {
      this.#inListChanged = false;
    }
    if (!this.#listChangedPending) {
      this.#listChangedRepeats = 0;
      return;
    }
    if (this.#listChangedRepeats >= MAX_LIST_CHANGED_REPEATS) {
      this.#listChangedPending = false;
      this.#reportListChangedLoop();
      return;
    }
    this.submit({
      kind: "page",
      run: () => {
        if (!this.#listChangedPending) return;
        this.#listChangedRepeats++;
        this.#callListChanged();
      },
    });
  }

  /** Tells the player that plugins kept changing the list while handling `OnPluginListChanged`, as a script error is told. */
  #reportListChangedLoop(): void {
    const name = "OnPluginListChanged";
    const message = `A plugin changed the plugin list while handling ${name} ${MAX_LIST_CHANGED_REPEATS} times in a row. ${name} is not being called again for those changes.`;
    this.#deps.output.notify({
      notice: "scriptError",
      source: this.#source({ owner: null, type: "callback", name }),
      message: bytesValue(message),
      traceback: null,
    });
    if (this.#model.options.on("script_errors_to_output_window")) {
      this.#colourNote(message, ERROR_FORE, BLACK);
    }
  }

  enablePlugin(id: string, enable: boolean): ResultCode {
    const plugin = this.#model.plugin(id);
    if (plugin === undefined) return RESULT.NO_SUCH_PLUGIN;
    if (plugin.enabled === enable) return RESULT.OK;
    plugin.enabled = enable;
    this.#oneCallback(plugin, enable ? "OnPluginEnable" : "OnPluginDisable", true);
    return RESULT.OK;
  }

  broadcastPlugin(message: number, text: ByteString): number {
    const caller = this.#current === null ? undefined : this.#model.plugin(this.#current);
    let count = 0;
    for (const p of [...this.#model.plugins]) {
      if (p === caller || !p.active) continue;
      this.#pluginCall(p, "OnPluginBroadcast", [
        message,
        bytesValue(caller?.id ?? ""),
        bytesValue(caller?.header.name ?? ""),
        bytesValue(text),
      ]);
      // A call that fails takes the callback away, so it is not counted.
      if (p.callbacks.has("OnPluginBroadcast")) count++;
    }
    return count;
  }

  /**
   * `OnPluginSaveState`, then the state file (CPlugin::SaveState). The
   * plugin is marked as saving its state while its callback runs, whatever
   * asked for the save (its own `SaveState`, a world save, a close), so a
   * `SaveState` from inside the callback is refused rather than looping.
   */
  #writePluginState(plugin: PluginImpl): void {
    plugin.savingState = true;
    try {
      this.#oneCallback(plugin, "OnPluginSaveState", true);
    } finally {
      plugin.savingState = false;
    }
    this.#deps.saver.savePluginState(this.#model, plugin);
  }

  saveState(id: string): ResultCode {
    const plugin = this.#model.plugin(id);
    if (plugin === undefined) return RESULT.NO_SUCH_PLUGIN;
    if (plugin.savingState) return RESULT.PLUGIN_COULD_NOT_SAVE_STATE;
    this.#writePluginState(plugin);
    this.#lastSaved = this.#deps.clock.now();
    return RESULT.OK;
  }

  saveWorld(): ResultCode {
    this.#worldHandler(WORLD_HANDLERS.save);
    this.#allCallback("OnPluginWorldSave", []);
    this.#deps.saver.saveWorld(this.#model);
    // A document saved is no longer modified (CDocument::OnSaveDocument).
    this.#model.modified = false;
    this.#model.variablesChanged = false;
    this.#saveAllPluginStates();
    return RESULT.OK;
  }

  /** Every plugin that saves state: `OnPluginSaveState`, then its file. */
  #saveAllPluginStates(): void {
    for (const p of [...this.#model.plugins]) {
      if (p.listed && p.header.save_state) this.#writePluginState(p);
    }
    this.#lastSaved = this.#deps.clock.now();
  }

  /** `Connect` (methods_utilities.cpp): only from "not connected". */
  connect(): ResultCode {
    if (this.#connectPhase !== "closed") return RESULT.WORLD_OPEN;
    this.#connectPhase = "connecting";
    // ConnectToMud: a reconnect is wanted if the connection drops; packets counted afresh.
    this.#disconnectOk = false;
    this.#packetsIn = 0;
    this.#packetsOut = 0;
    this.#deps.output.connect();
    return RESULT.OK;
  }

  /**
   * `Disconnect`, then `OnConnectionDisconnect`: the socket is shut and its
   * `OnClose` called at once, so the disconnect handlers and notes have run
   * when this returns.
   */
  disconnect(): ResultCode {
    if (this.#connectPhase === "closed" || this.#connectPhase === "disconnecting") {
      return RESULT.WORLD_CLOSED;
    }
    // OnConnectionDisconnect: closed on purpose, so no reconnect is wanted.
    this.#disconnectOk = true;
    this.#deps.output.disconnect();
    this.#onDisconnected();
    return RESULT.OK;
  }

  /**
   * `ResetIP`: MUSHclient zeroes the address it looked up, so that the next
   * connection looks the name up again; here the proxy looks it up on every
   * connection, and what is forgotten is the address it told.
   */
  resetAddress(): void {
    this.#mudAddress = null;
  }

  /** The wire's own `disconnected` event. */
  #wireClosed(): void {
    // Already closed by the core itself (Disconnect, or the world closing).
    if (this.#connectPhase === "closed") return;
    if (this.#connectPhase === "connecting") {
      // The connection could not be made (`OnConnect` with an error): back
      // to "not connected", with no callbacks; the page tells the player.
      this.#connectPhase = "closed";
      this.#disconnectOk = true;
      return;
    }
    this.#onDisconnected();
  }

  // ================================================================ start, connect, close

  /**
   * Opening a world (`OnOpenDocument`): the world file and its plugins (each
   * one fully, install callback included), `OnPluginListChanged` once, notes
   * held during loading, the world's script, then `on_world_open`.
   */
  #onStart(): void {
    this.#loading = true;
    try {
      this.#deps.loader.loadWorld(this);
    } finally {
      this.#loading = false;
    }
    this.#model.options.keepLoaded();
    this.pluginListChanged();
    this.#outputOutstandingLines();
    this.#deps.loader.loadWorldScript(this);
    this.#worldHandler(WORLD_HANDLERS.open);
    // The view is sized once the world is open: a size the page reported
    // before the world file was read applies to the world's own option.
    this.#autoWrapWindowWidth();
    this.#startClock();
  }

  /**
   * `ConnectionEstablished`: a blank note and the "Connected on" note, the
   * automatic log opened, the connect text, the world's timers reset (not the plugins'), then the
   * world's connect handler and `OnPluginConnect`.
   */
  #onConnected(): void {
    this.#connectPhase = "connected";
    this.#mainSink.consumed = 0;
    this.#lastSubnegotiation = "";
    this.#decoder = this.#makeDecoder(this.#mainSink);
    this.#connectTime = this.#deps.clock.now();
    this.#recent = [];
    this.#noEcho = false;
    this.#playerNoEcho = false;
    // Counted per connection (ConnectionEstablished).
    this.#linesSent = 0;
    this.#linesReceived = 0;
    this.#newlinesReceived = 0;
    this.#triggersMatched = 0;
    this.#aliasesMatched = 0;
    this.#timersFired = 0;
    this.#lastCommandSent = "";
    this.#lastCommandCount = 0;
    this.#noteColours = { ...this.#noteColours, style: 0 };
    const options = this.#model.options;
    this.note("", this.#currentNoteStyle());
    if (options.on("show_connect_disconnect")) {
      this.note(
        `--- Connected on ${formatConnectTime(this.#connectTime)} ---`,
        this.#currentNoteStyle(),
      );
    }
    this.#log.autoOpen();
    const player = options.text("player");
    const method = options.num("connect_method");
    // No password is kept, so the MUSH form sends nothing.
    if (method === 2) this.#sendMsg(player, options.on("display_my_input"), false, false);
    const connectText = options.text("connect_text");
    if (connectText !== "") {
      this.#sendMsg(
        connectText.split("%name%").join(player).split("%password%").join(""),
        false,
        false,
        false,
      );
    }
    this.#model.timers.resetAll();
    this.#worldHandler(WORLD_HANDLERS.connect);
    this.#allCallback("OnPluginConnect", []);
    this.#startClock();
  }

  /**
   * `CWorldSocket::OnClose`: the world's disconnect handler and
   * `OnPluginDisconnect`, then the notes. WebMUSH also saves plugin state here,
   * because a browser tab can go without warning.
   */
  #onDisconnected(): void {
    const wasClosed = this.#connectPhase === "closed";
    // How long it was connected joins the world's total (OnConnectionDisconnect).
    if (this.#connectPhase === "connected") {
      this.#connectedBefore += Math.floor((this.#deps.clock.now() - this.#connectTime) / 1000);
    }
    this.#connectPhase = "disconnecting";
    // Echo is the connection's: with it closed nothing typed is a password
    // (MUSHclient leaves its flag until the next connection).
    if (this.#noEcho) {
      this.#noEcho = false;
      this.#deps.output.echoChanged?.(false);
    }
    this.#worldHandler(WORLD_HANDLERS.disconnect);
    this.#allCallback("OnPluginDisconnect", []);
    this.#log.autoClose();
    const options = this.#model.options;
    const style = this.#currentNoteStyle();
    if (options.on("show_connect_disconnect") && !wasClosed) {
      const now = this.#deps.clock.now();
      this.note(`--- Disconnected on ${formatConnectTime(now)} ---`, style);
      const total = Math.floor((now - this.#connectTime) / 1000);
      const days = Math.floor(total / 86400);
      const hours = Math.floor((total % 86400) / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const seconds = total % 60;
      this.note(
        `--- Connected for ${plural(days, "day")}, ${plural(hours, "hour")}, ${plural(
          minutes,
          "minute",
        )}, ${plural(seconds, "second")}. ---`,
        style,
      );
      const line = this.#buffer.current;
      if (line !== undefined) line.flags = LINE.HORIZ_RULE;
      this.#startNewLine(true, 0);
    }
    this.note(
      `--- Received ${plural(this.#linesReceived, "line")}, sent ${plural(
        this.#linesSent,
        "line",
      )}.`,
      style,
    );
    const count = this.#buffer.lines.length;
    const max = options.num("max_output_lines");
    this.note(
      `--- Output buffer has ${count}/${max} line${count === 1 ? "" : "s"} in it (${(
        (count / max) * 100
      ).toFixed(1)}% full).`,
      style,
    );
    this.note(
      `--- Matched ${plural(this.#triggersMatched, "trigger")}, ${plural(
        this.#aliasesMatched,
        "alias",
        "es",
      )}, and ${plural(this.#timersFired, "timer")} fired.`,
      style,
    );
    this.#connectPhase = "closed";
    this.#dropDecoder();
    this.#saveAllPluginStates();
  }

  /** The connection's decoder goes; its compression counts are kept for the session. */
  #dropDecoder(): void {
    const stats = this.#decoder?.stats;
    if (stats !== undefined) {
      this.#compressedBefore += stats.compressedBytes;
      this.#inflatedBefore += stats.inflatedBytes;
      this.#inflateMsBefore += stats.inflateMs;
      if (stats.mccpVersion !== 0) this.#mccpVersion = stats.mccpVersion;
    }
    this.#decoder = null;
  }

  /**
   * Closing (`SaveModified`, then the document's destructor): the world
   * saved, `on_world_close`, the connection shut, then each plugin in list
   * order closed and its state saved. The destructor shuts the socket with
   * `ShutDownSocket`, which turns its notifications off first
   * (`AsyncSelect (0)`) and, unlike `OnConnectionDisconnect`, does not call
   * `OnClose`: the disconnect handler and `OnPluginDisconnect` do not run
   * and no disconnect notes are written.
   */
  #onClose(): void {
    this.saveWorld();
    this.#worldHandler(WORLD_HANDLERS.close);
    if (this.#connectPhase !== "closed") {
      this.#connectPhase = "closed";
      this.#dropDecoder();
      this.#deps.output.disconnect();
    }
    this.#worldClosed = true;
    for (const p of [...this.#model.plugins]) {
      if (!p.listed) continue;
      this.#oneCallback(p, "OnPluginClose", true);
      if (p.header.save_state) this.#writePluginState(p);
      this.#deps.scripts.closeState(p.id);
    }
    this.#log.close();
    this.#clockHandle?.cancel();
    this.#clockHandle = null;
    this.#queueTimer?.cancel();
    this.#queueTimer = null;
  }

  // ================================================================ the module's death

  /**
   * The module died: every Lua state is gone. The task in progress is
   * abandoned; the line being processed is shown as it is; later lines are
   * shown without triggers until the world is loaded again; the item that
   * was running is disabled then.
   */
  #moduleDied(description: string, innermost: DeathTarget): never {
    if (this.#dead === null) {
      const target = innermost;
      this.#dead = { target };
      this.#deps.output.moduleDied(target === null ? null : this.#source(target), description);
      this.#deps.loader.rebuild();
    }
    throw new TaskAbandoned(description);
  }

  #afterAbandon(work: Work): void {
    this.#recoverFromAbandon();
    if (work.kind === "data" && work.offset < work.bytes.length) this.#continuation = work;
  }

  /** The state a dead module's task left behind, put right. */
  #recoverFromAbandon(): void {
    this.#current = null;
    this.#executionDepth = 0;
    this.#inProgress.clear();
    this.#notesNotWanted = false;
    this.#inSendToScript = true;
    // The line that was being processed is shown once, as it stands.
    for (const line of this.#buffer.lines) {
      if (line.hardReturn) this.#buffer.finishIfNew(line.id);
    }
    const current = this.#buffer.current;
    if (current !== undefined && current.hardReturn) {
      this.#buffer.push(0, { ...this.#mudStyle }, this.#deps.clock.now());
    }
    this.#outputOutstandingLines();
  }

  /** The world loaded again after the module died. */
  #onRestore(lastSaved: number | null): void {
    const target = this.#dead?.target ?? null;
    this.#model = this.#newModel();
    this.#failedWorldHandlers.clear();
    this.#dead = null;
    this.#loading = true;
    try {
      this.#deps.loader.loadWorld(this);
    } finally {
      this.#loading = false;
    }
    this.#model.options.keepLoaded();
    this.pluginListChanged();
    this.#outputOutstandingLines();
    this.#deps.loader.loadWorldScript(this);
    let disabled: ScriptSource | null = null;
    if (target !== null) {
      disabled = this.#source(target);
      this.#disableTarget(target);
      this.#deps.output.notify({ notice: "disabled", source: disabled, because: "module-died" });
    }
    this.#deps.output.moduleRestored(disabled, lastSaved ?? this.#lastSaved);
    this.#worldHandler(WORLD_HANDLERS.open);
    this.#autoWrapWindowWidth();
  }

  #disableTarget(target: DeathTarget): void {
    const owner = this.#model.owner(target.owner);
    if (owner === undefined) return;
    const key = asciiLowerTrim(target.name);
    const byLabel = <T extends { fields: { name: ByteString }; internalName: ByteString }>(
      items: readonly T[],
    ): T | undefined => items.find((i) => i.internalName === key || i.fields.name === target.name);
    if (target.type === "trigger") {
      const item = byLabel(owner.triggers.ordered());
      if (item !== undefined) owner.triggers.update(item.internalName, { enabled: false });
    } else if (target.type === "alias") {
      const item = byLabel(owner.aliases.ordered());
      if (item !== undefined) owner.aliases.update(item.internalName, { enabled: false });
    } else if (target.type === "timer") {
      const item = byLabel(owner.timers.ordered());
      if (item !== undefined) owner.timers.update(item.internalName, { enabled: false });
    } else if (owner instanceof PluginImpl) {
      owner.enabled = false;
    }
  }
}

/** Makes the core. */
export function createCore(deps: CoreDeps): CoreImpl {
  return new CoreImpl(deps);
}
