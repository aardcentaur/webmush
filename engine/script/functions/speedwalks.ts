// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Speedwalks, the command queue's delay, and the small command functions the
// core answers (methods_speedwalks.cpp, methods_commands.cpp,
// methods_info.cpp and their Lua wrappers in lua_methods.cpp):
// `EvaluateSpeedwalk`, `ReverseSpeedwalk`, `RemoveBacktracks`,
// `GetSpeedWalkDelay`, `SetSpeedWalkDelay`, `GetEchoInput`, `SetEchoInput`,
// `GetWorldID` and `SendPkt`.

import type { WorldArg } from "../../api/world.ts";
import { removeBacktracks, reverseSpeedwalk } from "../../core/text.ts";
import { bytes, luaNumberText } from "../bytes.ts";
import { bool, ctx, done, E, lstr, num, raise, type Registry, str, toShort } from "./common.ts";

/** A Lua value's type name, as `luaL_typename` gives it; "no value" for an absent argument. */
function typeName(v: WorldArg): string {
  if (v === undefined) return "no value";
  if (v === null) return "nil";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return "number";
  if (typeof v === "string" || v instanceof Uint8Array) return "string";
  if (v.kind === "table") return "table";
  return v.what === "lightuserdata"
    ? "userdata"
    : v.what === "cycle" || v.what === "deep"
      ? "table"
      : v.what;
}

export const SPEEDWALK_FUNCTIONS: Registry = {
  "world.EvaluateSpeedwalk": done((c, a) => lstr(ctx(c).s.core.evaluateSpeedwalk(str(a[0])))),
  // A static helper in MUSHclient: it needs no world.
  "world.ReverseSpeedwalk": done((_c, a) => lstr(reverseSpeedwalk(str(a[0])))),
  "world.RemoveBacktracks": done((c, a) => {
    const filler = ctx(c).s.core.model.options.getAlpha("speed_walk_filler") ?? "";
    return lstr(removeBacktracks(str(a[0]), filler));
  }),
  // `m_iSpeedWalkDelay` is a C `short`.
  "world.GetSpeedWalkDelay": done((c) =>
    toShort(ctx(c).s.core.model.options.getNumber("speed_walk_delay") ?? 0),
  ),
  "world.SetSpeedWalkDelay": done((c, a) => {
    ctx(c).s.core.setSpeedWalkDelay(toShort(num(a[0])));
  }),
  // `m_display_my_input`: the world option "display_my_input".
  "world.GetEchoInput": done(
    (c) => (ctx(c).s.core.model.options.getNumber("display_my_input") ?? 0) !== 0,
  ),
  "world.SetEchoInput": done((c, a) => {
    ctx(c).s.core.model.options.setNumber("display_my_input", bool(a[0]) ? 1 : 0);
  }),
  "world.GetWorldID": done((c) => lstr(ctx(c).s.core.model.options.getAlpha("id") ?? "")),
  // `L_SendPkt`: not connected is 30002 before the argument is even looked
  // at; connected, the argument is read whole (zero bytes included) by
  // `my_checklstring`, which takes a string or a number.
  "world.SendPkt": done((c, a) => {
    const { s } = ctx(c);
    if (!s.core.connected) return E.WorldClosed;
    const v = a[0];
    let data: Uint8Array;
    if (v instanceof Uint8Array) data = v.slice();
    else if (typeof v === "string") data = bytes(v);
    else if (typeof v === "number") data = bytes(luaNumberText(v));
    else return raise(`bad argument #1 to 'SendPkt' (string expected, got ${typeName(v)})`);
    return s.core.sendPacket(data);
  }),
};
