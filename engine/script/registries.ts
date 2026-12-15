// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Every owning folder's registry of world-function implementations, assembled
// here. Each folder that implements world functions
// exports one registry file (a `WorldRegistry`, engine/api/world.ts) and it
// is added to this list; `bindWorldFunctions` (binding.ts) refuses a name
// implemented twice or an implementation without a signature, and
// registry-check.test.ts checks the list against the signatures.
//
// A name in no registry is missing (a Lua error that names it).

import type { WorldQualifiedName, WorldRegistry } from "../api/world.ts";
import { MINIWIN_FUNCTIONS, MINIWIN_UTILS_FUNCTIONS } from "../miniwin/registry.ts";
import {
  DATABASE_FUNCTIONS,
  STORAGE_REGISTRY,
  STORAGE_SESSION_FUNCTIONS,
} from "../storage/registry.ts";
import { ACCELERATOR_FUNCTIONS } from "./functions/accelerators.ts";
import { CLIPBOARD_FUNCTIONS } from "./functions/clipboard.ts";
import { COMMAND_WINDOW_FUNCTIONS } from "./functions/command-window.ts";
import { COMMAND_WRAP_FUNCTIONS } from "./functions/command-window-wrap.ts";
import { PAGE_VIEW_FUNCTIONS } from "./functions/page-view.ts";
import { SOUND_FUNCTIONS } from "./functions/sounds.ts";
import { INFO_BAR_FUNCTIONS } from "./functions/infobar.ts";
import { NOTEPAD_FUNCTIONS } from "./functions/notepads.ts";
import { OUTPUT_FONT_FUNCTIONS } from "./functions/output-font.ts";
import { INPUT_FONT_FUNCTIONS } from "./functions/input-font.ts";
import { FUNCTION_MENU_FUNCTIONS } from "./functions/function-menu.ts";
import { TITLE_FUNCTIONS } from "./functions/titles.ts";
import { WINDOW_FUNCTIONS } from "./functions/windows.ts";
import { SCRIPT_REGISTRY } from "./registry.ts";
import { UTILS_PAGE_FUNCTIONS } from "./functions/utils-page.ts";

export const REGISTRIES: readonly WorldRegistry[] = [SCRIPT_REGISTRY, STORAGE_REGISTRY];

/**
 * Registries made per session at start-up (`WorldEngineSetup.sessionRegistries`),
 * by owner, with the names each implements (all done). The registry check
 * counts them with the static ones.
 */
export const SESSION_REGISTRIES: readonly {
  readonly owner: string;
  readonly done: readonly WorldQualifiedName[];
}[] = [
  {
    owner: "miniwin",
    done: [
      ...MINIWIN_FUNCTIONS.map((n) => `world.${n}` as const),
      ...MINIWIN_UTILS_FUNCTIONS.map((n) => `utils.${n}` as const),
    ],
  },
  {
    owner: "storage",
    done: [...STORAGE_SESSION_FUNCTIONS, ...DATABASE_FUNCTIONS].map((n) => `world.${n}` as const),
  },
  {
    owner: "ui",
    done: [
      ...CLIPBOARD_FUNCTIONS,
      ...ACCELERATOR_FUNCTIONS,
      ...PAGE_VIEW_FUNCTIONS,
      ...COMMAND_WINDOW_FUNCTIONS,
      ...COMMAND_WRAP_FUNCTIONS,
      ...SOUND_FUNCTIONS,
      ...INFO_BAR_FUNCTIONS,
      ...NOTEPAD_FUNCTIONS,
      ...OUTPUT_FONT_FUNCTIONS,
      ...INPUT_FONT_FUNCTIONS,
      ...FUNCTION_MENU_FUNCTIONS,
      ...TITLE_FUNCTIONS,
      ...WINDOW_FUNCTIONS,
    ].map((n) => `world.${n}` as const),
  },
  { owner: "ui", done: UTILS_PAGE_FUNCTIONS.map((n) => `utils.${n}` as const) },
];

/** Stand-ins with the per-session registries' names and statuses, for checks
 * that have no session (their implementations are never called). */
export function sessionRegistryShapes(): WorldRegistry[] {
  return SESSION_REGISTRIES.map((r) => ({
    owner: r.owner,
    functions: Object.fromEntries(
      r.done.map((n) => [n, { status: "done", implementation: () => undefined }] as const),
    ),
  }));
}
