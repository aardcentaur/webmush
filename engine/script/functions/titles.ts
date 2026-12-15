// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `SetTitle` and `SetMainTitle` (methods_output.cpp): the world window's
// title and the main window's. MUSHclient keeps each (`m_strWindowTitle`,
// `m_strMainWindowTitle`, read back with `GetInfo` 88 and 89) and redraws
// the titles; an empty one goes back to the usual title. Here the page shows
// them: the main title as the browser tab's title while the world is open,
// the world window's title as the tooltip of the world's name in the bar;
// both are forgotten when the world closes, as MUSHclient's go with its
// world. Both take their arguments joined into one string and return
// nothing.
//
// Made per session (`createTitleRegistry`), because the titles leave through
// the engine's worker.

import type { ByteString } from "../../api/storage.ts";
import type { Effect } from "../../../protocol/session.ts";
import { bytes } from "../bytes.ts";
import { done, type Registry, str } from "./common.ts";

/** The functions of `createTitleRegistry`, by the name a script sees. */
export const TITLE_FUNCTIONS: readonly string[] = ["SetTitle", "SetMainTitle"];

/** The two titles as the world's scripts last set them; "" until then. */
export class Titles {
  /** `m_strWindowTitle` (`GetInfo (88)`). */
  title: ByteString = "";
  /** `m_strMainWindowTitle` (`GetInfo (89)`). */
  mainTitle: ByteString = "";
}

/** `SetTitle` and `SetMainTitle`, kept in `titles` and sent to the page with `post`. */
export function createTitleRegistry(deps: {
  readonly titles: Titles;
  readonly post: (effect: Effect) => void;
}): { readonly owner: string; readonly functions: Registry } {
  return {
    owner: "ui",
    functions: {
      "world.SetTitle": done((_c, a) => {
        deps.titles.title = str(a[0]);
        deps.post({ effect: "title", title: bytes(deps.titles.title) });
        return undefined;
      }),
      "world.SetMainTitle": done((_c, a) => {
        deps.titles.mainTitle = str(a[0]);
        deps.post({ effect: "mainTitle", title: bytes(deps.titles.mainTitle) });
        return undefined;
      }),
    },
  };
}
