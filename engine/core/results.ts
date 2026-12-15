// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's result codes (scripting/errors.h) that the core returns, and
// its other small constants the core needs by number.

export const RESULT = {
  OK: 0,
  WORLD_OPEN: 30001,
  WORLD_CLOSED: 30002,
  TRIGGER_NOT_FOUND: 30005,
  TRIGGER_ALREADY_EXISTS: 30006,
  TRIGGER_CANNOT_BE_EMPTY: 30007,
  INVALID_OBJECT_LABEL: 30008,
  ALIAS_NOT_FOUND: 30010,
  ALIAS_ALREADY_EXISTS: 30011,
  ALIAS_CANNOT_BE_EMPTY: 30012,
  COULD_NOT_OPEN_FILE: 30013,
  LOG_FILE_NOT_OPEN: 30014,
  LOG_FILE_ALREADY_OPEN: 30015,
  LOG_FILE_BAD_WRITE: 30016,
  TIMER_NOT_FOUND: 30017,
  TIMER_ALREADY_EXISTS: 30018,
  BAD_REGULAR_EXPRESSION: 30021,
  TIME_INVALID: 30022,
  UNKNOWN_OPTION: 30025,
  OPTION_OUT_OF_RANGE: 30026,
  TRIGGER_SEQUENCE_OUT_OF_RANGE: 30027,
  TRIGGER_SEND_TO_INVALID: 30028,
  PROBLEMS_LOADING_PLUGIN: 30031,
  PLUGIN_CANNOT_SET_OPTION: 30032,
  NO_SUCH_PLUGIN: 30034,
  PLUGIN_DOES_NOT_SAVE_STATE: 30037,
  PLUGIN_COULD_NOT_SAVE_STATE: 30038,
  PLUGIN_DISABLED: 30039,
  COMMANDS_NESTED_TOO_DEEPLY: 30041,
  ITEM_IN_USE: 30063,
} as const;

/** Send-to targets, by MUSHclient's numbers (OtherTypes.h). */
export const SEND_TO = {
  WORLD: 0,
  COMMAND: 1,
  OUTPUT: 2,
  STATUS: 3,
  NOTEPAD: 4,
  APPEND_TO_NOTEPAD: 5,
  LOG_FILE: 6,
  REPLACE_NOTEPAD: 7,
  COMMAND_QUEUE: 8,
  VARIABLE: 9,
  EXECUTE: 10,
  SPEEDWALK: 11,
  SCRIPT: 12,
  IMMEDIATE: 13,
  SCRIPT_AFTER_OMIT: 14,
  /** One past the last valid target. */
  LAST: 15,
} as const;

/** Most nested `Execute` calls MUSHclient allows (doc.h `MAX_EXECUTION_DEPTH`). */
export const MAX_EXECUTION_DEPTH = 20;
/** Recent lines kept for multi-line triggers (doc.h `MAX_RECENT_LINES`). */
export const MAX_RECENT_LINES = 200;
/** Lines removed at once when the buffer is full (doc.h `JUMP_SIZE`). */
export const JUMP_SIZE = 100;
/** Wildcards kept for `%0`..`%9` (regexp.h `MAX_WILDCARDS`). */
export const MAX_WILDCARDS = 10;
