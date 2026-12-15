// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's `tabComplete` request answered from the open world: its options,
// its output buffer and its plugins' `OnPluginTabComplete` (core/tab-complete.ts).

import type { Core } from "./api/core.ts";
import type { ByteString } from "./api/model.ts";
import type { Bytes } from "../protocol/envelope.ts";
import { tabComplete } from "./core/tab-complete.ts";

const asString = (b: Bytes): ByteString => {
  let s = "";
  for (const c of b) s += String.fromCharCode(c);
  return s;
};

const asBytes = (s: ByteString): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** The buffer's lines from the newest back, as MUSHclient walks its line list. */
function* newestFirst(core: Core): Iterable<ByteString> {
  for (let n = core.buffer.count(); n >= 1; n--) {
    const line = core.buffer.line(n);
    if (line !== undefined) yield line.text;
  }
}

/**
 * The completed line and caret, or null. Run inside a task, as plugins are
 * called. While the MUD has echo off nothing is completed, whatever the page
 * sent: what is typed then is a password.
 */
export function answerTabComplete(
  core: Core,
  line: Bytes,
  caret: number,
): { readonly line: Uint8Array; readonly caret: number } | null {
  if (core.facts.noEcho) return null;
  const o = core.model.options;
  const done = tabComplete({
    line: asString(line),
    caret: Math.max(0, Math.min(Math.trunc(caret), line.length)),
    defaults: o.getAlpha("tab_completion_defaults") ?? "",
    lines: newestFirst(core),
    maxLines: o.getNumber("tab_completion_lines") ?? 200,
    lowerCase: o.getNumber("lower_case_tab_completion") === 1,
    space: o.getNumber("tab_completion_space") === 1,
    plugins: (word) => core.pluginTabComplete(word),
  });
  return done === null ? null : { line: asBytes(done.line), caret: done.caret };
}
