// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The engine's core as the rest of the engine sees it: what the script host
// (engine/script) and the worker's page-facing code call on it, and what the
// core needs handed to it when it is made. Types only; the implementation
// is engine/core (`createCore`).
//
// In one paragraph: the core owns the world in memory (model.ts), the output
// buffer scripts read back, triggers, aliases, timers, the command pipeline
// and the order in which all of it runs. It does one task at a time (bytes
// from the MUD, a typed command, a timer check, an event from the page,
// starting or closing the world) and finishes it, with every script it
// causes, before the next. It has no browser APIs: time, the event loop, the
// MUD connection, the page, storage and Lua all come in through the
// interfaces below (and the decoder through net.ts), so all of it runs in
// Node with stand-ins. `createCore` in engine/core takes them.

import type { LuaValue } from "./vm.ts";
import type { ScriptOutcome } from "./script.ts";
import type { LineChange, Link } from "../../protocol/lines.ts";
import type { Notice, ScriptSource } from "../../protocol/session.ts";
import type { RegexEngine } from "./regex.ts";
import type {
  ByteString,
  OwnerId,
  PluginHeader,
  PluginModel,
  ResultCode,
  SendTo,
  WorldModel,
} from "./model.ts";

// ------------------------------------------------------------------ inputs

/** The wall clock, in milliseconds since 1970. Timers are due by it. */
export interface CoreClock {
  now(): number;
}

/** A handle to cancel something scheduled with `CoreEventLoop.after`. */
export interface CoreCancel {
  cancel(): void;
}

/**
 * The event loop the core yields to between tasks and slices. In the worker
 * `post` is a zero-delay message to itself and `after` is `setTimeout`; in
 * tests both are driven by hand.
 */
export interface CoreEventLoop {
  /** Runs `run` soon, after the current turn of the event loop. */
  post(run: () => void): void;
  /** Runs `run` after `ms` milliseconds. */
  after(ms: number, run: () => void): CoreCancel;
}

/**
 * Where the core's results go: lines and notices to the page, bytes to the
 * MUD, and the few effects of send-to targets that belong to the page.
 */
export interface CoreOutput {
  /** One batch of line changes, in id order; one call per slice of work. */
  lines(changes: readonly LineChange[]): void;
  /** Something the player should be told outside the output. */
  notify(notice: Notice): void;
  /**
   * Bytes for the MUD (the command and its line ending, with 0xFF already
   * doubled). Returns false when the connection cannot take them.
   */
  sendToMud(bytes: Uint8Array): boolean;
  /**
   * Open the MUD connection (MUSHclient's `Connect`, the page's connect
   * button). The wire's `connected` or `disconnected` event comes back as a
   * task; until then the core is "connecting".
   */
  connect(): void;
  /**
   * Close the MUD connection (MUSHclient's `Disconnect`, closing the world).
   * The core has already done what a disconnect does; the wire's own
   * `disconnected` event that follows is ignored.
   */
  disconnect(): void;
  /** Send-to 1: put text in the command box if the player has typed nothing. */
  commandBox(text: ByteString): void;
  /** Send-to 3: the status line's text. */
  statusLine(text: ByteString): void;
  /** Send-to 4, 5 and 7: a notepad window titled `title`. */
  notepad(mode: "new" | "append" | "replace", title: ByteString, text: ByteString): void;
  /** A sound file to play (a trigger's `sound`). */
  sound(file: ByteString): void;
  /** The module died and the world is being loaded again (the page's `engineRestarting`). */
  moduleDied(running: ScriptSource | null, description: string): void;
  /** The world is loaded again (the page's `engineRestarted`). */
  moduleRestored(disabled: ScriptSource | null, lastSaved: number | null): void;
  /**
   * A typed line the page had not marked secret was taken as secret (the MUD
   * had turned echo off before the page heard): the page and every copy of
   * its history are to forget it. Called as the line is taken, before it is
   * sent. `text` is for the engine's own copy and never leaves the worker.
   */
  forgetCommand?(text: ByteString): void;
  /**
   * The MUD turned echo off (true) or on again, as the decoder reports it,
   * before the rest of the task runs.
   */
  echoChanged?(off: boolean): void;
  /**
   * The log file opened (`open`) or closed, whoever opened or closed it and
   * why (File > Log Session, `OpenLog`, `CloseLog`, the automatic log at
   * connect and disconnect, a write that failed, the world closing): once
   * per change, as it happens. `name` is the file's name as it was opened,
   * kept after it closes.
   */
  logChanged?(open: boolean, name: ByteString): void;
}

/**
 * Writes MUSHclient's files. The core decides when (its save points and the
 * callbacks before them); this interface does the writing.
 */
export interface StateSaver {
  /** The world file: options, items, variables, plugin list. */
  saveWorld(world: WorldModel): void;
  /** A plugin's state file (`<world id>-<plugin id>-state.xml`): its variables. */
  savePluginState(world: WorldModel, plugin: PluginModel): void;
}

/**
 * Loads the world at start and again after the module died. The loader
 * builds the world through `CoreForScripts.beginPlugin` and its relatives,
 * then runs each plugin's script; the core runs the callbacks around it.
 */
export interface WorldLoader {
  /**
   * Loads the world file's options, items and variables and its plugins (each
   * one completely: items, script, `commitPlugin`), in file order. Returns
   * when they are all done.
   */
  loadWorld(core: CoreForScripts): void;
  /** Loads and runs the world's own script file, if it has one. */
  loadWorldScript(core: CoreForScripts): void;
  /**
   * After the module died: make a new module (the script host answers
   * `died` until then), then call `CoreForPage.restored`, after which the
   * core starts a fresh world and calls `loadWorld` and `loadWorldScript`
   * again (from what was last saved). May be asynchronous; the core shows
   * lines as plain text meanwhile.
   */
  rebuild(): void;
}

// ------------------------------------------------------------------ the buffer

/** One style run of a buffered line, as scripts read it back. */
export interface BufferRun {
  readonly length: number;
  /** RGB, `0x00BBGGRR`. */
  readonly fore: number;
  readonly back: number;
  /** MUSHclient's style bits (protocol/lines.ts `STYLE`). */
  readonly flags: number;
  readonly link: Link | null;
}

/**
 * One line of the output buffer: a physical line, broken at the world's wrap
 * column as MUSHclient breaks it (so a long MUD line is several of these).
 */
export interface BufferLine {
  /** The page's id for the logical line this piece belongs to. */
  readonly id: number;
  readonly kind: "mud" | "note" | "input";
  readonly text: ByteString;
  readonly runs: readonly BufferRun[];
  /** Ends with a real line ending (the last piece of a logical line). */
  readonly hardReturn: boolean;
  /** When the line finished arriving, milliseconds since 1970. */
  readonly time: number;
  /** Marked for logging. */
  readonly logged: boolean;
  /** Bookmarked (`Bookmark`). */
  readonly bookmarked: boolean;
  /** A horizontal rule (`NoteHr`). */
  readonly rule: boolean;
}

/** The output buffer as `GetLineInfo`, `GetStyleInfo`, `GetLinesInBufferCount` read it. */
export interface OutputBufferView {
  /** Lines in the buffer, at most the world's `max_output_lines`. */
  count(): number;
  /** Line `n`, counting from 1 at the oldest line kept; `undefined` outside. */
  line(n: number): BufferLine | undefined;
  /** Lines received in the session, including those dropped from the front. */
  totalLines(): number;
}

// ------------------------------------------------------------------ for scripts

/** The style of text written as a note. */
export interface NoteStyle {
  readonly fore: number;
  readonly back: number;
  /** Style bits: 1 bold, 2 underline, 4 italic, 8 inverse. */
  readonly flags: number;
  readonly link?: Link | null;
}

/** The colours notes are written in (MUSHclient's document fields). */
export interface NoteColours {
  /** Notes use `fore` and `back` (`m_bNotesInRGB`); otherwise the world option `note_text_colour`. */
  readonly inRgb: boolean;
  /** `m_iNoteColourFore`, `m_iNoteColourBack`: RGB, used when `inRgb`. */
  readonly fore: number;
  readonly back: number;
  /** `m_iNoteStyle`: 1 bold, 2 underline, 4 italic, 8 inverse. */
  readonly style: number;
}

/**
 * What the core knows of the session that world functions report, read
 * only, each read live. Counts are MUSHclient's: "since connecting" ones are
 * reset when a connection is made, the others are for the whole session.
 */
export interface CoreFacts {
  /** The log file's name as last opened, kept after it closes; "" if none was (`m_logfile_name`). */
  readonly logFileName: ByteString;
  /** When the log was last flushed by closing and opening it, ms since 1970 (`m_LastFlushTime`). */
  readonly lastLogFlush: number;
  /** MUSHclient's `m_iConnectPhase`: 0 not connected, 3 connecting, 9 connected, 10 disconnecting. */
  readonly connectPhase: number;
  /** MUD lines received since connecting (`m_nTotalLinesReceived`). */
  readonly linesReceived: number;
  /** MUD lines processed for triggers since connecting (`m_newlines_received`). */
  readonly newlinesReceived: number;
  /** Lines sent since connecting (`m_nTotalLinesSent`). */
  readonly linesSent: number;
  /** Bytes from the MUD while connected, before decompression (`m_nBytesIn`). */
  readonly bytesReceived: number;
  /** Bytes sent to the MUD, telnet answers included (`m_nBytesOut`). */
  readonly bytesSent: number;
  /** MCCP: compressed bytes received and what they inflated to, as the decoder reports them. */
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  /** Milliseconds spent inflating compressed data, all connections (`m_iCompressionTimeTaken`). */
  readonly compressionMs: number;
  /** The MCCP version last started, 0 if none (`m_iMCCP_type`). */
  readonly mccpVersion: number;
  /** Data is being decompressed now (`m_bCompress`). */
  readonly compressing: boolean;
  /** The command queue (speedwalk delay), oldest first, without the echo flags. */
  readonly queue: readonly ByteString[];
  /** Nesting of `Execute` now (`m_iExecutionDepth`). */
  readonly executionDepth: number;
  /** The recent MUD lines multi-line triggers match against, oldest first (at most 200). */
  readonly recentLines: readonly ByteString[];
  /** When the connection was made, ms since 1970; 0 if never (`m_tConnectTime`). */
  readonly connectTime: number;
  /**
   * The IP address the latest connection reached, as the proxy told it, kept
   * after the connection closes as MUSHclient keeps the address it looked
   * up (`m_sockAddr`); null while none has been told in this world (never
   * connected, the proxy told none, or `ResetIP` since).
   */
  readonly mudAddress: string | null;
  /** Whole seconds connected, 0 when not connected (`GetConnectDuration`). */
  readonly connectDuration: number;
  /** Whole seconds connected in the world's past connections (`m_tsConnectDuration`). */
  readonly connectedBefore: number;
  /** A connection has been asked for and is not made yet. */
  readonly connecting: boolean;
  /** The last line sent, with its line ending; empty since connecting until one is (`m_strLastCommandSent`). */
  readonly lastCommandSent: ByteString;
  /**
   * The MUD turned local echo off (telnet's WILL ECHO): a password is being
   * typed. MUSHclient's `m_bNoEcho` is this or `playerNoEcho`.
   */
  readonly noEcho: boolean;
  /**
   * The player turned the command echo off (Display > No Command Echo)
   * while the MUD had not: commands are not echoed and typed ones are kept
   * out of the history, but are otherwise handled as usual.
   */
  readonly playerNoEcho: boolean;
  /** Inside `Simulate` (`m_bDoingSimulate`). */
  readonly simulating: boolean;
  /** The line being processed is omitted from output (`m_bLineOmittedFromOutput`). */
  readonly lineOmitted: boolean;
  /** Lines that were not valid UTF-8 in a UTF-8 world (`m_iUTF8ErrorCount`). */
  readonly utf8Errors: number;
  /** Trigger and alias evaluations and matches, and timers fired, for the session. */
  readonly triggersEvaluated: number;
  readonly triggersMatched: number;
  readonly aliasesEvaluated: number;
  readonly aliasesMatched: number;
  readonly timersFired: number;
  /** The same matches and firings since connecting. */
  readonly triggersMatchedThisConnection: number;
  readonly aliasesMatchedThisConnection: number;
  readonly timersFiredThisConnection: number;
  /** The note colour state, in either of MUSHclient's modes. */
  readonly noteColours: NoteColours;
  /** The colours and style a note is written in now, worked out from `noteColours`. */
  readonly noteStyle: NoteStyle;
  /**
   * Packets received (pieces of data from the wire) and sent (each write to
   * it, telnet answers included) since a connection was last asked for
   * (`m_iInputPacketCount`, `m_iOutputPacketCount`).
   */
  readonly packetsReceived: number;
  readonly packetsSent: number;
  /** The last subnegotiation's data, any option, since connecting (`m_IAC_subnegotiation_data`). */
  readonly lastSubnegotiation: ByteString;
  /** The output's line count when IAC GA or IAC EOR last arrived; 0 if never (`m_last_line_with_IAC_GA`). */
  readonly lastGoAheadLine: number;
  /**
   * No reconnect is wanted (`m_bDisconnectOK`): true until a connection is
   * asked for, and again once it is closed by `Disconnect` or could not be
   * made; false while connected and after the MUD dropped the connection.
   */
  readonly disconnectOk: boolean;
  /**
   * The open log file's position, as `fgetpos` gives it: 0 with no log
   * open; null when the log's writer cannot tell.
   */
  readonly logPosition: number | null;
  /** Packet debugging is on (`m_bDebugIncomingPackets`). */
  readonly debugPackets: boolean;
  /** Lines started while the world did not have the focus, since it last had it (`m_new_lines`). */
  readonly unseenLines: number;
}

/**
 * What the script host calls to implement world functions. Every call runs
 * synchronously and, where MUSHclient does, runs other script code before
 * it returns (`Simulate`, `Execute`, the `Send` family's callbacks, any
 * output that ends a waiting prompt).
 */
export interface CoreForScripts {
  readonly model: WorldModel;
  readonly buffer: OutputBufferView;
  /**
   * Whose script is running (MUSHclient's `m_CurrentPlugin`): the plugin's
   * id, or `null` for the world or nothing. Right wherever script code runs:
   * the core's own calls, a plugin's script at load and `CallPlugin` (both
   * through `runAs`).
   */
  readonly currentOwner: OwnerId;
  /** Connected to the MUD. */
  readonly connected: boolean;
  readonly facts: CoreFacts;

  /**
   * Runs `body` with `owner` as the current owner, and puts the one before
   * back afterwards, however `body` ends (nested calls nest).
   */
  runAs<T>(owner: OwnerId, body: () => T): T;
  /**
   * Calls the script function `name` for `owner` (a plugin's id, or `null`
   * for the world) with `args`, with that owner current, and handles how it
   * ended as the core handles a plugin callback: a Lua error is told to the
   * player (and noted in the output when the world sends script errors
   * there) and, if `name` is one of the plugin's callbacks, that callback is
   * not called again; a stop is told; a stop-and-disable switches the plugin
   * off, with a notice; a missing function does nothing more. If the module
   * dies, the core's recovery starts at once: inside a task the task is
   * abandoned (this call does not return), outside one the outcome `died`
   * is returned after the recovery.
   */
  callFunction(owner: OwnerId, name: ByteString, args: readonly LuaValue[]): ScriptOutcome;
  /**
   * `OnPluginMouseMoved` in every enabled plugin: the position in the output
   * area, and the miniwindow under the mouse or "".
   */
  mouseMoved(x: number, y: number, window: ByteString): void;
  /** `SetNoteColour` and its relatives: changes the note colour state. */
  setNoteColours(change: Partial<NoteColours>): void;
  /** `SetUnseenLines`: sets the count of lines not yet seen (`facts.unseenLines`). */
  setUnseenLines(count: number): void;

  // Output.
  /** Writes text as a note without ending the line (`Tell`, `ColourTell`). */
  tell(text: ByteString, style: NoteStyle): void;
  /** Writes text as a note and ends the line (`Note`, `ColourNote`). */
  note(text: ByteString, style: NoteStyle): void;
  /** A horizontal rule (`NoteHr`). */
  noteHr(): void;
  /** Processes text as if it came from the MUD, triggers included, before returning (`Simulate`). */
  simulate(text: ByteString): void;
  /** `DeleteLines`: only while trigger scripts run (otherwise silently ignored). */
  deleteLines(count: number): void;
  /** `DeleteOutput`. */
  deleteOutput(): void;

  // Commands. Each returns MUSHclient's result code.
  /** The whole command pipeline: plugin callbacks, stacking, speedwalks, aliases, send. Nesting limit 20. */
  execute(text: ByteString): ResultCode;
  send(text: ByteString): ResultCode;
  sendNoEcho(text: ByteString): ResultCode;
  sendImmediate(text: ByteString): ResultCode;
  sendPush(text: ByteString): ResultCode;
  sendSpecial(
    text: ByteString,
    echo: boolean,
    queue: boolean,
    log: boolean,
    history: boolean,
  ): ResultCode;
  logSend(text: ByteString): ResultCode;
  queue(text: ByteString, echo: boolean): ResultCode;
  /** Returns how many queued commands were discarded. */
  discardQueue(): number;
  /**
   * `SetSpeedWalkDelay`: the delay (ms) between queued commands, stored as
   * given; the queue's timer restarts at the new rate, and at 0 everything
   * queued is sent at once. (`GetSpeedWalkDelay` reads the world option
   * `speed_walk_delay`.)
   */
  setSpeedWalkDelay(delay: number): void;
  /** `SendPkt`: raw bytes to the MUD, nothing else done. 30002 when not connected. */
  sendPacket(bytes: Uint8Array): ResultCode;
  /** MUSHclient's speedwalk evaluation; an error comes back starting with `*`. */
  evaluateSpeedwalk(text: ByteString): ByteString;
  /** The command history, oldest first. */
  commandHistory(): readonly ByteString[];

  // The log file (written through engine/api/log.ts `LogWriter`).
  /**
   * `OpenLog`: opens the log for writing, emptied unless `append`; an empty
   * name takes the world's automatic log file name with its time
   * substitutions. 30015 if a log is open, 30013 if it cannot be opened.
   * Writes nothing into it.
   */
  openLog(name: ByteString, append: boolean): ResultCode;
  /** `CloseLog`: the file's postamble written (unless raw), then closed. 30014 if none is open. */
  closeLog(): ResultCode;
  /** `WriteLog`: the text and a new line. 30014 if no log is open, 30016 if the write failed. */
  writeLog(text: ByteString): ResultCode;
  /** `FlushLog`. 30014 if no log is open. */
  flushLog(): ResultCode;
  /** `IsLogOpen`. */
  readonly logOpen: boolean;

  // Tracing, bookmarks, entities, custom colours.
  /** `m_bTrace`: tracing is on. */
  readonly tracing: boolean;
  /** `SetTrace` (Lua): the flag set as given, with no note. */
  setTrace(on: boolean): void;
  /**
   * `Trace`: while tracing, the message goes to the first plugin with
   * `OnPluginTrace`, or else is written as a note "TRACE: message".
   */
  trace(message: ByteString): void;
  /** `Bookmark`: marks or unmarks output buffer line `line` (from 1); out of range does nothing. */
  bookmark(line: number, set: boolean): void;
  /** `GetEntity`: a custom entity's text, or undefined (`m_CustomEntityMap`). */
  entity(name: ByteString): ByteString | undefined;
  /** `SetEntity`: sets a custom entity; empty contents removes it. */
  setEntity(name: ByteString, contents: ByteString): void;
  /** How many custom entities there are. */
  readonly entityCount: number;
  /**
   * `SetCustomColourText`, `SetCustomColourBackground`, `SetCustomColourName`:
   * custom colour `index` (0 to 15) changed. Colours are kept as `0x00BBGGRR`.
   */
  setCustomColour(index: number, change: { text?: number; back?: number; name?: ByteString }): void;
  /**
   * `SetNormalColour` (`bold` false) and `SetBoldColour` (`bold` true): ANSI
   * colour `index` (0 to 7) becomes `rgb` (kept as `0x00BBGGRR`). MUD output
   * decoded from now on uses it; lines already shown keep their colours.
   * An index outside 0 to 7 does nothing.
   */
  setAnsiColour(bold: boolean, index: number, rgb: number): void;
  /** `SetChanged`: sets or clears the world's modified flag (`WorldModel.modified`). */
  setModified(modified: boolean): void;
  /** `SetVariable` was called: `WorldModel.variablesChanged` is set until the world is saved. */
  variableSet(): void;
  /**
   * `PlaySoundFile`'s offer to plugins: the first enabled plugin with
   * `OnPluginPlaySound` is called with the file name and plays it instead
   * (whatever it returns). True when one took it; false when none has the
   * callback, or when asked from inside that callback.
   */
  playSoundByPlugin(file: ByteString): boolean;

  // Triggers and timers.
  /** `StopEvaluatingTriggers`: has effect only from a send-to-script action during matching. */
  stopEvaluatingTriggers(allPlugins: boolean): void;
  /** `DoAfterSpecial` and its relatives, for the current owner. 30022 for a bad time. */
  doAfterSpecial(seconds: number, text: ByteString, sendTo: SendTo): ResultCode;

  // Plugins.
  /**
   * Starts loading a plugin: its owner exists (with an empty Lua state) but it
   * is not yet in the plugin list, so other plugins cannot reach it. The
   * loader fills in items and variables and runs its script, then calls
   * `commitPlugin` or `abandonPlugin`.
   */
  beginPlugin(header: PluginHeader): PluginModel | ResultCode;
  /** Puts the plugin in the list by sequence, resets its timers and calls `OnPluginInstall`. */
  commitPlugin(id: string): ResultCode;
  /** A plugin rejected during loading: removed, its state saved if it saves state. */
  abandonPlugin(id: string): void;
  /** Removes a plugin: `OnPluginClose`, its state saved, its Lua state closed. */
  removePlugin(id: string): ResultCode;
  /**
   * Calls `OnPluginListChanged` in every plugin. If a plugin changes the
   * plugin list while handling it, every plugin is called once more
   * afterwards, in a later task.
   */
  pluginListChanged(): void;
  /** `EnablePlugin`, with `OnPluginEnable` or `OnPluginDisable`. */
  enablePlugin(id: string, enable: boolean): ResultCode;
  /** `BroadcastPlugin`: `OnPluginBroadcast` in every other enabled plugin; returns how many have it and did not fail. */
  broadcastPlugin(message: number, text: ByteString): number;
  /** `SaveState` of the current plugin: `OnPluginSaveState` then its state file. */
  saveState(id: string): ResultCode;
  /** `Save`: the world's save script, `OnPluginWorldSave`, the world file, every saving plugin's state. */
  saveWorld(): ResultCode;
  /**
   * `Connect`: asks the wire to connect (`CoreOutput.connect`). 30001 when
   * connected or connecting already.
   */
  connect(): ResultCode;
  /**
   * `Disconnect`: closes the wire and, at once, as MUSHclient does, runs the
   * world's disconnect handler and `OnPluginDisconnect` and writes the
   * disconnect notes. 30002 when not connected.
   */
  disconnect(): ResultCode;
  /** `ResetIP`: forgets the MUD's address (`mudAddress` becomes null). */
  resetAddress(): void;

  // The built-in mapper, the colour map, the decoder's style.
  /** MUSHclient's built-in mapper: its list fills from lines sent while it is on. */
  readonly mapper: MapperList;
  /** The world's colour map (`MapColour`), applied to the lines sent to the page. */
  readonly colourMap: ColourMap;
  /**
   * `Reset`'s part that WebMUSH has: the style of MUD text that follows goes
   * back to the default (ANSI code 0). Nothing while not connected.
   */
  resetStyle(): void;
}

/**
 * MUSHclient's built-in mapper (`m_strMapList`, `m_bMapping`,
 * `m_bRemoveMapReverses`): directions as logged (`n`, `ne`), comments as
 * `{text}`, special moves as `forwards/backwards`.
 */
export interface MapperList {
  /** Mapping on: lines sent to the MUD are added. */
  enabled: boolean;
  /** A direction that reverses the last one removes it instead of being added. */
  removeReverses: boolean;
  readonly items: readonly ByteString[];
  add(item: ByteString): void;
  /** False when the list is empty. */
  removeLast(): boolean;
  /** False when the list is empty. */
  clear(): boolean;
  /** `CalculateSpeedWalkString`. */
  speedwalk(omitComments: boolean): ByteString;
}

/** The world's colour map: COLORREF to COLORREF, both unsigned. */
export interface ColourMap {
  set(original: number, replacement: number): void;
  /** The replacement, or the colour itself when it is not mapped. */
  translate(colour: number): number;
  /** Every pair, by original. */
  entries(): readonly (readonly [number, number])[];
}

// ------------------------------------------------------------------ for the page

/**
 * A piece of work from outside, done in arrival order, one at a time:
 *
 * - `data`: bytes from the MUD (long input is cut into slices on line
 *   boundaries so that waiting tasks get their turn);
 * - `command`: a line the player typed (`typed`: aliases and the rest), a
 *   "send now" macro key (`macro`: the same, without auto-say), or a
 *   link clicked (`link`): on a note line (`noteLine`, where every link
 *   `Hyperlink` writes is) run as `Execute` runs it, or a plugin's routine
 *   for `!!<plugin id>:<routine>(<argument>)`; on a line from the MUD sent
 *   to the MUD as it is;
 * - `connected`, `disconnected`: the wire's own events (a `disconnected`
 *   after the core closed the connection itself is ignored);
 * - `connect`, `disconnect`: the page asks (as MUSHclient's menu does);
 * - `page`: an event from the page (a hotspot, a changed size), run as given;
 * - `start`: load the world, its plugins and its script, then `on_world_open`
 *   (connecting is a separate `connect` task);
 * - `close`: `on_world_close`, the wire closed without the disconnect
 *   callbacks, every plugin closed and saved; later tasks are ignored.
 */
export type CoreTask =
  | { readonly kind: "data"; readonly bytes: Uint8Array }
  | {
      readonly kind: "command";
      readonly text: ByteString;
      readonly origin: "typed" | "link" | "macro";
      readonly noteLine?: boolean;
      /** Typed while the page's line was masked: a secret line whatever the core's own flag says. */
      readonly secret?: boolean;
    }
  | {
      readonly kind: "connected";
      /**
       * The IP address the connection to the MUD reached, as the proxy told it;
       * absent or null when it did not.
       */
      readonly address?: string | null;
    }
  | { readonly kind: "disconnected" }
  | { readonly kind: "connect" }
  | { readonly kind: "disconnect" }
  | { readonly kind: "page"; readonly run: () => void }
  | { readonly kind: "start" }
  | { readonly kind: "close" };

/**
 * What happened on the page that MUSHclient tells plugins of:
 *
 * - `getFocus`, `loseFocus`: the world's window gained or lost the focus
 *   (`on_world_get_focus` or `on_world_lose_focus`, then `OnPluginGetFocus`
 *   or `OnPluginLoseFocus`);
 * - `commandChanged`: the command window's text changed (`OnPluginCommandChanged`);
 * - `selectionChanged`: the output's selection changed
 *   (`OnPluginSelectionChanged`, sent only while the world's scripting is
 *   enabled, as MUSHclient sends it only when the world has a script engine);
 * - `outputResized`: the output window changed size (`OnPluginWorldOutputResized`);
 * - `worldSettingsChanged`, when a change made on one of the world's
 *   settings pages took effect (`OnPluginWorldSettingsChanged` of Fiendish's
 *   MUSHclient).
 */
export type PageEvent =
  | "getFocus"
  | "loseFocus"
  | "commandChanged"
  | "commandSelectionChanged"
  | "selectionChanged"
  | "outputResized"
  | "worldSettingsChanged";

/** What the worker's page-facing code calls. */
export interface CoreForPage {
  /** Queues a task. The core runs it when the tasks before it are done. */
  submit(task: CoreTask): void;
  /**
   * The new module is ready after the module died: the core loads the world
   * again and disables and names the item that was running when it died.
   * `regex` is the new module's regular-expression service (patterns
   * compiled by the dead one are gone with it).
   */
  restored(lastSaved: number | null, regex?: RegexEngine): void;
  /** Tasks waiting (for tests and diagnostics). */
  pending(): number;
  /**
   * The output area's size in characters (the page's columns and rows), as
   * MUSHclient measures its output window on every resize. With the world's
   * `auto_wrap_window_width` on, the wrap column follows the columns (20 to
   * 500). While connected, any change sends the window size to the MUD if
   * it asked for window sizes: the wrap column as the width, the rows as
   * the height. Ignored unless both are whole numbers from 1 to 65535.
   */
  setWindowSize(columns: number, rows: number): void;
  /**
   * The output view was drawn (MUSHclient's `OnDraw`): `OnPluginDrawOutputWindow`
   * in every enabled plugin with the first line drawn (from 1) and the scroll
   * position less the world's `pixel_offset`. Run inside a task.
   */
  outputDrawn(firstLine: number, offset: number): void;
  /**
   * Something on the page that plugins hear of changed (`PageEvent`): the
   * world script's focus handler where there is one, then the plugin
   * callback in every enabled plugin. Run inside a task.
   */
  pageEvent(event: PageEvent): void;
  /**
   * `OnPluginTabComplete` in every enabled plugin, in turn: each gets the
   * word the one before returned (a string replaces it) and the last word is
   * returned. Run inside a task.
   */
  pluginTabComplete(word: ByteString): ByteString;
  /**
   * Adds a listener called once at the end of every task (and of every
   * slice of a long one), after its lines went to the page: listeners in the
   * order they were added, also when the task ended in a Lua error, a stop
   * or the module's death. Work a listener causes does not call the
   * listeners again. Returns a function that removes the listener. (The
   * miniwindow session sends changed pictures from here.)
   */
  onTaskEnd(listener: () => void): () => void;
  /**
   * Packet debugging on or off (MUSHclient's Edit menu, "Debug Packets"):
   * while on, each piece of data from the MUD and each packet sent is dumped
   * to the first plugin with `OnPluginPacketDebug`, or else appended to the
   * notepad window "Packet debug - <world name>".
   */
  setDebugPackets(on: boolean): void;
  /**
   * What File > Log Session's dialog starts from (`OnFileLogsession`): the
   * world's settings and the buffer's line count, with the file name it
   * suggests. `append` is MUSHclient's global "append to log files", which
   * the caller passes in.
   */
  logSessionStart(append: boolean): LogSessionStart;
  /**
   * File > Log Session, the dialog answered: unless the log is raw, the
   * three "what to log" choices become the world's `log_output`,
   * `log_input` and `log_notes`, and the lines already in the output that
   * were asked for grow by the lines added since the dialog opened
   * (`linesThen`); then the log opens and writes its comment, heading and
   * those lines. 30015 if a log
   * is open, 30013 if the file cannot be opened.
   */
  logSession(choice: LogSessionRequest): ResultCode;
  /** The log file's name as it was last opened, kept after it closes (`m_logfile_name`). */
  readonly logName: ByteString;
  /** Game > Wrap Output (`OnGameWraplines`): the world's `wrap` option turned over. */
  toggleWrap(): void;
  /**
   * Display > No Command Echo (`OnDisplayNocommandecho`). While echo is off
   * for either cause it is turned on again (both causes cleared; the MUD's
   * clearing is reported through `CoreOutput.echoChanged`); otherwise the
   * player's cause is set (`facts.playerNoEcho`), which is not reported
   * there, since nothing typed becomes secret.
   */
  toggleNoEcho(): void;
}

/** What File > Log Session's dialog starts from. */
export interface LogSessionStart {
  /** The world logs raw: there is no dialog, only the file name. */
  readonly raw: boolean;
  /** Lines in the output buffer: the most the dialog offers, and what it starts at. */
  readonly lines: number;
  readonly append: boolean;
  readonly worldName: boolean;
  readonly preamble: ByteString;
  readonly output: boolean;
  readonly commands: boolean;
  readonly notes: boolean;
  /** The file name suggested. */
  readonly name: ByteString;
}

/** File > Log Session's dialog, answered. */
export interface LogSessionRequest {
  readonly name: ByteString;
  readonly append: boolean;
  readonly lines: number;
  /** The buffer's line count when the dialog opened. */
  readonly linesThen: number;
  readonly worldName: boolean;
  readonly preamble: ByteString;
  readonly output: boolean;
  readonly commands: boolean;
  readonly notes: boolean;
}

/** The core: both faces. */
export interface Core extends CoreForScripts, CoreForPage {}
