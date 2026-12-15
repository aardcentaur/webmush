// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `SetClipboard` (methods_clipboard.cpp, and its Lua wrapper in
// lua_methods.cpp). MUSHclient joins the arguments into one string, puts it
// on the clipboard and returns nothing. A worker cannot reach the clipboard,
// so the text goes to the page, which writes it when it can; the script does
// not wait for that and learns nothing of it, as MUSHclient's script learns
// nothing when the clipboard cannot be opened. The text is the world's
// bytes, unchanged (MUSHclient converts from UTF-8 when the world is UTF-8;
// the page decodes it with the world's encoding).
//
// `GetClipboard` waits for the page's answer like a dialog (asks.ts).
//
// Made per session (`createClipboardRegistry`), because the text leaves
// through the engine's worker.

import type { ByteString } from "../../api/storage.ts";
import { done, type Registry, str } from "./common.ts";

/** The functions of `createClipboardRegistry`, by the name a script sees. */
export const CLIPBOARD_FUNCTIONS: readonly string[] = ["SetClipboard"];

/** `SetClipboard`, giving each text to `put` (the worker sends it to the page). */
export function createClipboardRegistry(put: (text: ByteString) => void): {
  readonly owner: string;
  readonly functions: Registry;
} {
  return {
    owner: "ui",
    functions: {
      "world.SetClipboard": done((_c, a) => {
        put(str(a[0]));
        return undefined;
      }),
    },
  };
}
