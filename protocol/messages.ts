// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Every message between the engine and the page, in both directions, as two
// unions discriminated on `kind`, and their run-time schemas.

import type { AskAckMessage, AskMessage, PausedMessage, ResumedMessage } from "./ask.ts";
import { askAckSchema, askSchema, pausedSchema, resumedSchema } from "./ask.ts";
import type { FontFileMessage, FontWantedMessage } from "./fonts.ts";
import type { DebugPacketsMessage, SendToWorldMessage } from "./input.ts";
import { debugPacketsSchema, sendToWorldSchema } from "./input.ts";
import type { PageCommandMessage } from "./pagecommands.ts";
import { pageCommandSchema } from "./pagecommands.ts";
import { fontFileSchema, fontWantedSchema } from "./fonts.ts";
import type { LinesMessage } from "./lines.ts";
import { linesSchema } from "./lines.ts";
import type { NotepadActionMessage, NotepadMessage } from "./notepads.ts";
import { notepadActionSchema, notepadSchema } from "./notepads.ts";
import type { ReplyMessage, RequestMessage } from "./requests.ts";
import { replySchema, requestSchema } from "./requests.ts";
import * as s from "./schema.ts";
import type {
  AcceleratorMessage,
  CommandLineMessage,
  CommandMessage,
  ConnectMessage,
  DisconnectMessage,
  EffectMessage,
  EngineRestartedMessage,
  EngineRestartingMessage,
  LogMessage,
  NotifyMessage,
  SelectionMessage,
  SoundEndedMessage,
  SoundMessage,
  StatusMessage,
} from "./session.ts";
import {
  acceleratorSchema,
  commandLineSchema,
  commandSchema,
  connectSchema,
  disconnectSchema,
  effectMessageSchema,
  engineRestartedSchema,
  engineRestartingSchema,
  logSchema,
  notifySchema,
  selectionSchema,
  soundEndedSchema,
  soundSchema,
  statusSchema,
} from "./session.ts";
import type {
  CloseWorldMessage,
  ExportOnlyMessage,
  FailedMessage,
  OpenWorldMessage,
  PageStateMessage,
  ReadyMessage,
  StartMessage,
} from "./startup.ts";
import {
  closeWorldSchema,
  exportOnlySchema,
  failedSchema,
  openWorldSchema,
  pageStateSchema,
  readySchema,
  startSchema,
} from "./startup.ts";
import type {
  PersistenceResultMessage,
  RequestPersistenceMessage,
  StorageSpaceMessage,
} from "./storage.ts";
import {
  persistenceResultSchema,
  requestPersistenceSchema,
  storageSpaceSchema,
} from "./storage.ts";
import type { PointerMessage, SurfaceMessage } from "./surface.ts";
import { pointerSchema, surfaceSchema } from "./surface.ts";
import type { ThreadEndMessage, ThreadFilesMessage, ThreadStartMessage } from "./thread.ts";
import { threadEndSchema, threadFilesSchema, threadStartSchema } from "./thread.ts";

/** Every message the engine (the worker) sends to the page. */
export type EngineToPage =
  | ReadyMessage
  | FailedMessage
  | ExportOnlyMessage
  | LinesMessage
  | StatusMessage
  | AskMessage
  | PausedMessage
  | ResumedMessage
  | AskAckMessage
  | SurfaceMessage
  | SoundMessage
  | NotifyMessage
  | EngineRestartingMessage
  | EngineRestartedMessage
  | EffectMessage
  | ReplyMessage
  | LogMessage
  | StorageSpaceMessage
  | RequestPersistenceMessage
  | FontFileMessage
  | NotepadMessage
  | ThreadStartMessage
  | ThreadEndMessage;

/** Every message the page sends to the engine. */
export type PageToEngine =
  | StartMessage
  | OpenWorldMessage
  | CloseWorldMessage
  | ConnectMessage
  | DisconnectMessage
  | CommandMessage
  | PageStateMessage
  | PointerMessage
  | RequestMessage
  | PersistenceResultMessage
  | AcceleratorMessage
  | CommandLineMessage
  | SelectionMessage
  | SoundEndedMessage
  | FontWantedMessage
  | NotepadActionMessage
  | SendToWorldMessage
  | DebugPacketsMessage
  | PageCommandMessage
  | ThreadFilesMessage;

export type EngineToPageKind = EngineToPage["kind"];
export type PageToEngineKind = PageToEngine["kind"];

/** The schema of each message the engine sends, by kind. */
export const ENGINE_TO_PAGE = {
  ready: readySchema,
  failed: failedSchema,
  exportOnly: exportOnlySchema,
  lines: linesSchema,
  status: statusSchema,
  ask: askSchema,
  paused: pausedSchema,
  resumed: resumedSchema,
  askAck: askAckSchema,
  surface: surfaceSchema,
  sound: soundSchema,
  notify: notifySchema,
  engineRestarting: engineRestartingSchema,
  engineRestarted: engineRestartedSchema,
  effect: effectMessageSchema,
  reply: replySchema,
  log: logSchema,
  storageSpace: storageSpaceSchema,
  requestPersistence: requestPersistenceSchema,
  fontFile: fontFileSchema,
  notepad: notepadSchema,
  threadStart: threadStartSchema,
  threadEnd: threadEndSchema,
} as const satisfies { readonly [K in EngineToPageKind]: s.Schema };

/** The schema of each message the page sends, by kind. */
export const PAGE_TO_ENGINE = {
  start: startSchema,
  openWorld: openWorldSchema,
  closeWorld: closeWorldSchema,
  connect: connectSchema,
  disconnect: disconnectSchema,
  command: commandSchema,
  pageState: pageStateSchema,
  pointer: pointerSchema,
  request: requestSchema,
  persistenceResult: persistenceResultSchema,
  accelerator: acceleratorSchema,
  commandLine: commandLineSchema,
  selection: selectionSchema,
  soundEnded: soundEndedSchema,
  fontWanted: fontWantedSchema,
  notepadAction: notepadActionSchema,
  sendToWorld: sendToWorldSchema,
  debugPackets: debugPacketsSchema,
  pageCommand: pageCommandSchema,
  threadFiles: threadFilesSchema,
} as const satisfies { readonly [K in PageToEngineKind]: s.Schema };

// Both tables name exactly the kinds of their union, and each schema matches
// its type (`reply` and `request` are checked op by op in requests.ts).
type Agree<M extends { kind: string }, T> = {
  readonly [K in M["kind"]]: K extends keyof T
    ? s.Equal<s.Infer<T[K]>, Extract<M, { kind: K }>> extends true
      ? true
      : K extends "reply" | "request"
        ? true
        : false
    : false;
};
export const messagesAgree: {
  readonly engine: Agree<EngineToPage, typeof ENGINE_TO_PAGE>;
  readonly page: Agree<PageToEngine, typeof PAGE_TO_ENGINE>;
} = {
  engine: {
    ready: true,
    failed: true,
    exportOnly: true,
    lines: true,
    status: true,
    ask: true,
    paused: true,
    resumed: true,
    askAck: true,
    surface: true,
    sound: true,
    notify: true,
    engineRestarting: true,
    engineRestarted: true,
    effect: true,
    reply: true,
    log: true,
    storageSpace: true,
    requestPersistence: true,
    fontFile: true,
    notepad: true,
    threadStart: true,
    threadEnd: true,
  },
  page: {
    start: true,
    openWorld: true,
    closeWorld: true,
    connect: true,
    disconnect: true,
    command: true,
    pageState: true,
    pointer: true,
    request: true,
    persistenceResult: true,
    accelerator: true,
    commandLine: true,
    selection: true,
    soundEnded: true,
    fontWanted: true,
    notepadAction: true,
    sendToWorld: true,
    debugPackets: true,
    pageCommand: true,
    threadFiles: true,
  },
};

/** Who sends a message. */
export type Sender = "engine" | "page";

/**
 * Checks a value as a message from `from`. Returns the problems found (empty
 * when it is a valid message of this protocol version). A receiver should use
 * `isEnvelope` first, to tell a version mismatch or an unknown kind from a malformed message.
 */
export function checkMessage(from: Sender, value: unknown): string[] {
  const table: { readonly [kind: string]: s.Schema } =
    from === "engine" ? ENGINE_TO_PAGE : PAGE_TO_ENGINE;
  if (typeof value !== "object" || value === null) return ["$: expected an object"];
  const kind = (value as Record<string, unknown>)["kind"];
  if (typeof kind !== "string" || !Object.hasOwn(table, kind)) {
    return [`$.kind: ${JSON.stringify(kind)} is not a message the ${from} sends`];
  }
  return s.check(table[kind] as s.Schema, value);
}
