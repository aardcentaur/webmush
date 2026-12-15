// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The log file (methods_logging.cpp and the Lua wrappers in lua_methods.cpp):
// `OpenLog`, `CloseLog`, `WriteLog`, `FlushLog`, `IsLogOpen`, and the three
// Lua-only pairs that read and set whether output, typed commands and notes
// are logged. What is written and when is the core's; the core hands the
// bytes to the log writer the engine was started with.

import { bool, ctx, done, type Registry, str } from "./common.ts";

/** `GetLogX`: the world option, as a boolean. */
function getFlag(option: string) {
  return done((c) => (ctx(c).s.core.model.options.getNumber(option) ?? 0) !== 0);
}

/** `SetLogX (on = true)`: MUSHclient sets the document's member directly. */
function setFlag(option: string) {
  return done((c, a) => {
    ctx(c).s.core.model.options.setNumber(option, bool(a[0]) ? 1 : 0);
  });
}

export const LOGGING_FUNCTIONS: Registry = {
  "world.OpenLog": done((c, a) => ctx(c).s.core.openLog(str(a[0]), bool(a[1]))),
  "world.CloseLog": done((c) => ctx(c).s.core.closeLog()),
  "world.WriteLog": done((c, a) => ctx(c).s.core.writeLog(str(a[0]))),
  "world.FlushLog": done((c) => ctx(c).s.core.flushLog()),
  "world.IsLogOpen": done((c) => ctx(c).s.core.logOpen),
  "world.GetLogInput": getFlag("log_input"),
  "world.SetLogInput": setFlag("log_input"),
  "world.GetLogNotes": getFlag("log_notes"),
  "world.SetLogNotes": setFlag("log_notes"),
  "world.GetLogOutput": getFlag("log_output"),
  "world.SetLogOutput": setFlag("log_output"),
};
