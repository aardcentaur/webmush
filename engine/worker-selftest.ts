// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// One tiny replacement module for the self-running test page, registered
// only when that page starts the worker with its test switch (worker.ts):
// it shows that a script's `require` of a name finds a module WebMUSH
// supplies, without a file in the store. A production page never offers it,
// because the list of preloaded modules is visible to scripts.

import type { ReplacementModules } from "./script/preload.ts";

export const SELFTEST_MODULES: ReplacementModules = {
  "webmush.selftest": {
    source: `local name = ...
return {
  name = name,
  add = function (a, b) return a + b end,
  shout = function (s) return string.upper(s) .. "!" end,
}`,
    unbuilt: ["not_here"],
  },
};
