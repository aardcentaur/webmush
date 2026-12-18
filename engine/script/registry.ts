// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The world functions implemented in this folder, as one registry
// (engine/api/world.ts `WorldRegistry`), assembled from each group's file.

import type { WorldRegistry } from "../api/world.ts";
import { ASK_FUNCTIONS } from "./functions/asks.ts";
import { COLOUR_ADJUST_FUNCTIONS } from "./functions/colour-adjust.ts";
import { DISPLAY_FUNCTIONS } from "./functions/display.ts";
import { INFO_FUNCTIONS } from "./functions/info.ts";
import { ITEM_FUNCTIONS } from "./functions/items.ts";
import { LOGGING_FUNCTIONS } from "./functions/logging.ts";
import { METAPHONE_FUNCTIONS } from "./functions/metaphone.ts";
import { OUTPUT_FUNCTIONS } from "./functions/output.ts";
import { OUTPUT_IMAGE_FUNCTIONS } from "./functions/output-images.ts";
import { PLUGIN_FUNCTIONS } from "./functions/plugins.ts";
import { SHELL_FUNCTIONS } from "./functions/shell.ts";
import { SPEEDWALK_FUNCTIONS } from "./functions/speedwalks.ts";
import { UNSUPPORTED_FUNCTIONS } from "./functions/unsupported.ts";
import { UTILITY_FUNCTIONS } from "./functions/utilities.ts";
import { WORLD_STATE_FUNCTIONS } from "./functions/world-state.ts";
import { ARRAY_FUNCTIONS } from "./functions/arrays.ts";
import { MAPPING_FUNCTIONS } from "./functions/mapping.ts";
import { DIAGNOSTIC_FUNCTIONS } from "./functions/diagnostics.ts";
import { XML_ITEM_FUNCTIONS } from "./functions/xml-items.ts";
import { WINDOW_STATIC_FUNCTIONS } from "./functions/windows.ts";
import { WORLD_LIST_FUNCTIONS } from "./functions/worlds.ts";
import { FILTERPICKER_FUNCTIONS } from "./functions/filterpicker.ts";
import { PROGRAM_FUNCTIONS } from "./functions/program.ts";
import { THREAD_FUNCTIONS } from "./functions/threads.ts";
import { WEB_FUNCTIONS } from "./functions/web.ts";

export const SCRIPT_REGISTRY: WorldRegistry = {
  owner: "script",
  functions: {
    ...OUTPUT_FUNCTIONS,
    ...PLUGIN_FUNCTIONS,
    ...ITEM_FUNCTIONS,
    ...INFO_FUNCTIONS,
    ...ASK_FUNCTIONS,
    ...LOGGING_FUNCTIONS,
    ...SPEEDWALK_FUNCTIONS,
    ...UNSUPPORTED_FUNCTIONS,
    ...UTILITY_FUNCTIONS,
    ...WORLD_STATE_FUNCTIONS,
    ...DISPLAY_FUNCTIONS,
    ...OUTPUT_IMAGE_FUNCTIONS,
    ...COLOUR_ADJUST_FUNCTIONS,
    ...METAPHONE_FUNCTIONS,
    ...SHELL_FUNCTIONS,
    ...ARRAY_FUNCTIONS,
    ...MAPPING_FUNCTIONS,
    ...DIAGNOSTIC_FUNCTIONS,
    ...XML_ITEM_FUNCTIONS,
    ...WINDOW_STATIC_FUNCTIONS,
    ...WORLD_LIST_FUNCTIONS,
    ...FILTERPICKER_FUNCTIONS,
    ...PROGRAM_FUNCTIONS,
    ...THREAD_FUNCTIONS,
    ...WEB_FUNCTIONS,
  },
};
