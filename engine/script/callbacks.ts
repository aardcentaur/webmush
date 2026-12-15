// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The miniwindow engine's view of the scripts (`miniwinScripts`). Hotspot
// and mouse callbacks go through the core's `callFunction`, which runs the
// function with its owner current and handles every way it can end as for
// any plugin callback (the player told, the callback or plugin switched
// off, the task abandoned if the module dies).

import type { MiniwinScripts } from "../api/miniwin.ts";
import type { ByteString, OwnerId } from "../api/model.ts";
import { bytes } from "./bytes.ts";
import type { ScriptSession } from "./session.ts";

/** The miniwindow engine's view of the scripts, on a session. */
export function miniwinScripts(
  session: () => ScriptSession,
  submit: (run: () => void) => void,
): MiniwinScripts {
  const ownerOf = (id: ByteString): OwnerId => (id === "" ? null : id);
  return {
    submit,
    plugin(id) {
      if (id === "") return "enabled";
      const p = session().core.model.plugin(id);
      if (p === undefined) return "absent";
      return p.enabled ? "enabled" : "disabled";
    },
    has(id, name) {
      return session().scripts.has(ownerOf(id), name);
    },
    call(id, name, args) {
      return session().core.callFunction(ownerOf(id), name, args);
    },
    mouseMoved(x, y, window) {
      const s = session();
      for (const p of [...s.core.model.plugins]) {
        if (!p.enabled || !s.scripts.has(p.id, "OnPluginMouseMoved")) continue;
        s.core.callFunction(p.id, "OnPluginMouseMoved", [x, y, bytes(window)]);
      }
    },
  };
}
