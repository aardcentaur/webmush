// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `Metaphone (Word, Length)` and `utils.metaphone (word, length)`: the Double
// Metaphone keys of a word. The keys come from MUSHclient's own Dmetaph.cpp,
// which is compiled into the WebAssembly module (vm/src/metaphone.cpp).

import { cString } from "../../core/text.ts";
import { done, lstr, num, type Registry, str, toLong, toShort } from "./common.ts";

export const METAPHONE_FUNCTIONS: Registry = {
  "world.Metaphone": done(
    (c, a) => c.host.metaphone(lstr(cString(str(a[0]))), toShort(num(a[1]))).joined,
  ),
  "utils.metaphone": done((c, a) => {
    const { primary, secondary } = c.host.metaphone(lstr(cString(str(a[0]))), toLong(num(a[1])));
    return [primary, secondary];
  }),
};
