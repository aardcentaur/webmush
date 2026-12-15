// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The built-in mapper's functions (methods_mapping.cpp, and the Lua-only
// `GetMapping`, `SetMapping`, `GetRemoveMapReverses`, `SetRemoveMapReverses`
// of lua_methods.cpp) and the colour map's (`MapColour`, `GetMapColour`,
// `MapColourList`, methods_colours.cpp). Both are the world's, kept by the
// core (engine/core/mapper.ts, engine/core/colour-map.ts), whoever calls.

import type { ByteString } from "../../api/model.ts";
import { ctx, done, E, lstr, num, type Registry, str, toLong } from "./common.ts";

/** `_tcspbrk (text, "{}()/\\")`: a byte a map item may not hold. */
function badMapText(s: ByteString): boolean {
  return /[{}()/\\]/.test(s);
}

export const MAPPING_FUNCTIONS: Registry = {
  // A move and its reverse, as `direction/reverse`; not both empty.
  "world.AddToMapper": done((c, a) => {
    const direction = str(a[0]);
    const reverse = str(a[1]);
    if (badMapText(direction) || badMapText(reverse)) return E.BadMapItem;
    if (direction === "" && reverse === "") return E.BadMapItem;
    ctx(c).s.core.mapper.add(`${direction}/${reverse}`);
    return E.OK;
  }),
  "world.AddMapperComment": done((c, a) => {
    const comment = str(a[0]);
    if (badMapText(comment)) return E.BadMapItem;
    ctx(c).s.core.mapper.add(`{${comment}}`);
    return E.OK;
  }),
  "world.GetMappingCount": done((c) => ctx(c).s.core.mapper.items.length),
  "world.GetMappingItem": done((c, a) => {
    const items = ctx(c).s.core.mapper.items;
    const i = toLong(num(a[0]));
    return i < 0 || i >= items.length ? null : lstr(items[i]!);
  }),
  "world.GetMappingString": done((c) => lstr(ctx(c).s.core.mapper.speedwalk(false))),
  "world.DeleteLastMapItem": done((c) => (ctx(c).s.core.mapper.removeLast() ? E.OK : E.NoMapItems)),
  "world.DeleteAllMapItems": done((c) => (ctx(c).s.core.mapper.clear() ? E.OK : E.NoMapItems)),
  "world.EnableMapping": done((c, a) => {
    ctx(c).s.core.mapper.enabled = a[0] === true;
  }),
  "world.GetMapping": done((c) => ctx(c).s.core.mapper.enabled),
  "world.SetMapping": done((c, a) => {
    ctx(c).s.core.mapper.enabled = a[0] === true;
  }),
  "world.GetRemoveMapReverses": done((c) => ctx(c).s.core.mapper.removeReverses),
  "world.SetRemoveMapReverses": done((c, a) => {
    ctx(c).s.core.mapper.removeReverses = num(a[0]) !== 0;
  }),

  // The colour map: both colours are C longs, kept as Windows' unsigned
  // COLORREF; `GetMapColour` gives a long back (so -1 stays -1), and
  // `MapColourList` (Lua) the unsigned numbers.
  "world.MapColour": done((c, a) => {
    ctx(c).s.core.colourMap.set(toLong(num(a[0])), toLong(num(a[1])));
  }),
  "world.GetMapColour": done((c, a) => ctx(c).s.core.colourMap.translate(toLong(num(a[0]))) | 0),
  "world.MapColourList": done((c) => ({
    kind: "table",
    array: [],
    keyed: ctx(c)
      .s.core.colourMap.entries()
      .map(([k, v]) => [k, v] as const),
  })),
};
