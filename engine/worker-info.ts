// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The figures MUSHclient's Info page shows for the open world
// (`LoadPrefsP15`), as numbers for the page to format. Each is worked out as
// the engine's `GetInfo` selector for the same figure works it out, so a
// script and the page agree:
//
// - items are the world's own (MUSHclient counts the document's maps, not
//   the plugins'), with the sums of their match and fire counts;
// - the time connected adds the past connections' whole seconds to this
//   one's (`m_tsConnectDuration` plus the time since connecting);
// - the address is the one the proxy told for the latest connection, as
//   `GetInfo (61)` gives it; while none is told the page shows the address
//   entered in the world (its site) where a script is given 0.0.0.0,
//   since the page has a person to inform rather than a script expecting
//   an address;
// - MUSHclient's memory figure is the sizes of its own C++ objects, which an
//   engine in a browser has not got: the buffer's text bytes and its style
//   runs are given instead, as what can be counted truthfully.

import type { RequestTypes } from "../protocol/requests.ts";
import type { Core } from "./api/core.ts";

export type WorldInfo = RequestTypes["worldInfo"]["result"];

/** The connect phase MUSHclient calls `eConnectConnectedToMud` (`GetInfo (227)`). */
const CONNECTED = 9;

export function worldInfo(core: Core): WorldInfo {
  const f = core.facts;
  const model = core.model;
  const buffer = core.buffer;
  let bufferBytes = 0;
  let styles = 0;
  for (let i = 1; i <= buffer.count(); i++) {
    const line = buffer.line(i);
    if (line === undefined) continue;
    bufferBytes += line.text.length;
    styles += line.runs.length;
  }
  const sum = (items: readonly { readonly matched: number }[]): number =>
    items.reduce((t, i) => t + i.matched, 0);
  const triggers = model.triggers.ordered();
  const connected = f.connectPhase === CONNECTED;
  return {
    // The address the proxy told, else the address entered in the world (its
    // site as it is: a name or an address, or empty).
    address: f.mudAddress ?? model.options.getAlpha("site") ?? "",
    lines: buffer.count(),
    maxLines: model.options.getNumber("max_output_lines") ?? 0,
    bufferBytes,
    styles,
    connected,
    connectTime: f.connectTime,
    connectedSeconds: f.connectedBefore + f.connectDuration,
    triggers: model.triggers.names().length,
    triggersMatched: sum(triggers),
    triggerSeconds: triggers.reduce((t, i) => t + i.matchTime, 0) / 1000,
    aliases: model.aliases.names().length,
    aliasesMatched: sum(model.aliases.ordered()),
    timers: model.timers.names().length,
    timersFired: sum(model.timers.ordered()),
    bytesReceived: f.bytesReceived,
    bytesSent: f.bytesSent,
    compressing: f.compressing,
    mccpVersion: f.mccpVersion,
    compressedBytes: f.compressedBytes,
    uncompressedBytes: f.uncompressedBytes,
    compressionSeconds: f.compressionMs / 1000,
  };
}
