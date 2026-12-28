// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Every message between the engine and the page, in both directions, as two
// unions discriminated on `kind`.

import type { AskAckMessage, AskMessage, PausedMessage, ResumedMessage } from "./ask.ts";
import type { FontFileMessage, FontWantedMessage } from "./fonts.ts";
import type { DebugPacketsMessage, SendToWorldMessage } from "./input.ts";
import type { PageCommandMessage } from "./pagecommands.ts";
import type { LinesMessage } from "./lines.ts";
import type { NotepadActionMessage, NotepadMessage } from "./notepads.ts";
import type { ReplyMessage, RequestMessage } from "./requests.ts";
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
import type {
  CloseWorldMessage,
  ExportOnlyMessage,
  FailedMessage,
  OpenWorldMessage,
  PageStateMessage,
  ReadyMessage,
  StartMessage,
} from "./startup.ts";
import type {
  PersistenceResultMessage,
  RequestPersistenceMessage,
  StorageSpaceMessage,
} from "./storage.ts";
import type { PointerMessage, SurfaceMessage } from "./surface.ts";
import type { ThreadEndMessage, ThreadFilesMessage, ThreadStartMessage } from "./thread.ts";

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
