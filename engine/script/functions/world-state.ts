// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Small pieces of the world's state the core keeps (methods_colours.cpp,
// methods_xml.cpp, methods_tracing.cpp, methods_output.cpp, methods_info.cpp,
// methods_defaults.cpp,
// methods_utilities.cpp and their Lua wrappers in lua_methods.cpp): custom
// colour names and colours, the ANSI colours, custom entities and XML entities, tracing,
// bookmarks, option values (current, default, as loaded), the world's
// notes, the time spent in scripts, ResetIP and the modified flag.

import { GLOBAL_ENTITIES } from "../xml/tables.ts";
import { bool, ctx, done, E, lstr, num, type Registry, str, toLong, toShort } from "./common.ts";

/** `MAX_CUSTOM`: the custom colours scripts can reach. */
const MAX_CUSTOM = 16;

const GLOBAL = new Map(GLOBAL_ENTITIES);

/**
 * `CXMLparser::Get_XML_Entity` on a new parser (so with no entities of a
 * document): `#nnn` or `#xhh` gives one byte (9, or 32 to 255), a name is
 * looked up among the built-in entities; anything else is an error, which
 * `GetXMLEntity` turns into an empty string.
 */
export function xmlEntity(name: string): string {
  if (name[0] === "#") {
    let r = 0;
    if (name[1] === "x") {
      for (let i = 2; i < name.length; i++) {
        const c = name[i] ?? "";
        if (!/[0-9a-fA-F]/.test(c)) return "";
        let d = c.toUpperCase().charCodeAt(0);
        if (d >= 65) d -= 7;
        if ((r & 0xf0) !== 0) return "";
        r = (r << 4) + d - 48;
      }
    } else {
      for (let i = 1; i < name.length; i++) {
        const c = name.charCodeAt(i);
        if (c < 48 || c > 57) return "";
        r = (Math.imul(r, 10) + (c - 48)) | 0;
      }
    }
    if (r !== 9 && (r < 32 || r > 255)) return "";
    return String.fromCharCode(r);
  }
  return GLOBAL.get(name) ?? "";
}

/**
 * `GetCurrentValue` and its pair (methods_defaults.cpp): numbers and text by
 * the option's kind; nil for an unknown option or one a plugin may not read.
 */
function optionValue(which: "current" | "default" | "loaded") {
  return done((c, a) => {
    const { s, owner } = ctx(c);
    const v = s.core.model.options.valueOf(str(a[0]), which, owner !== null);
    return typeof v === "string" ? lstr(v) : v;
  });
}

export const WORLD_STATE_FUNCTIONS: Registry = {
  // ------------------------------------------------------------ custom colours
  "world.GetCustomColourName": done((c, a) => {
    const i = toShort(num(a[0]));
    if (i < 1 || i > MAX_CUSTOM) return lstr("");
    return lstr(ctx(c).s.core.model.customNames[i - 1] ?? "");
  }),
  "world.SetCustomColourName": done((c, a) => {
    const i = toShort(num(a[0]));
    const name = str(a[1]);
    if (i < 1 || i > MAX_CUSTOM) return E.OptionOutOfRange;
    if (name.length === 0) return E.NoNameSpecified;
    if (name.length > 30) return E.InvalidObjectLabel;
    ctx(c).s.core.setCustomColour(i - 1, { name });
    return E.OK;
  }),
  "world.SetCustomColourText": done((c, a) => {
    const i = toShort(num(a[0]));
    if (i < 1 || i > MAX_CUSTOM) return;
    ctx(c).s.core.setCustomColour(i - 1, { text: toLong(num(a[1])) });
  }),
  "world.SetCustomColourBackground": done((c, a) => {
    const i = toShort(num(a[0]));
    if (i < 1 || i > MAX_CUSTOM) return;
    ctx(c).s.core.setCustomColour(i - 1, { back: toLong(num(a[1])) });
  }),

  // The ANSI colours: an index outside 1 to 8 does nothing; the colour is
  // kept as 24 bits. MUD output decoded afterwards is drawn in it.
  "world.SetNormalColour": done((c, a) => {
    const i = toShort(num(a[0]));
    if (i < 1 || i > 8) return;
    ctx(c).s.core.setAnsiColour(false, i - 1, toLong(num(a[1])));
  }),
  "world.SetBoldColour": done((c, a) => {
    const i = toShort(num(a[0]));
    if (i < 1 || i > 8) return;
    ctx(c).s.core.setAnsiColour(true, i - 1, toLong(num(a[1])));
  }),

  // ------------------------------------------------------------ entities
  "world.GetEntity": done((c, a) => lstr(ctx(c).s.core.entity(str(a[0])) ?? "")),
  "world.SetEntity": done((c, a) => {
    ctx(c).s.core.setEntity(str(a[0]), str(a[1]));
  }),
  "world.GetXMLEntity": done((_c, a) => lstr(xmlEntity(str(a[0])))),

  // ------------------------------------------------------------ tracing
  "world.GetTrace": done((c) => ctx(c).s.core.tracing),
  // The Lua form sets the flag directly, without the "Trace on" note.
  "world.SetTrace": done((c, a) => {
    ctx(c).s.core.setTrace(bool(a[0]));
  }),
  "world.TraceOut": done((c, a) => {
    ctx(c).s.core.trace(str(a[0]));
  }),

  // ------------------------------------------------------------ option values
  "world.GetCurrentValue": optionValue("current"),
  "world.GetDefaultValue": optionValue("default"),
  "world.GetLoadedValue": optionValue("loaded"),

  // ------------------------------------------------------------ the rest
  "world.Bookmark": done((c, a) => {
    ctx(c).s.core.bookmark(toLong(num(a[0])), bool(a[1]));
  }),
  // `m_notes`: the world option "notes".
  "world.GetNotes": done((c) => lstr(ctx(c).s.core.model.options.getAlpha("notes") ?? "")),
  "world.SetNotes": done((c, a) => {
    ctx(c).s.core.model.options.setAlpha("notes", str(a[0]));
  }),
  // `m_iScriptTimeTaken`: seconds spent in every script of the world, its
  // own and its plugins' (those loaded now).
  "world.GetScriptTime": done((c) => {
    const { s } = ctx(c);
    let total = s.scripts.scriptTime(null);
    for (const p of s.core.model.plugins) total += s.scripts.scriptTime(p.id);
    return total;
  }),
  // A page cannot look names up: every lookup fails, which MUSHclient
  // answers with an empty list (nil) and an empty name.
  "world.GetHostAddress": {
    status: "stubbed",
    returns: null,
    reason: "a browser page cannot look host names up",
  },
  "world.GetHostName": {
    status: "stubbed",
    returns: lstr(""),
    reason: "a browser page cannot look addresses up",
  },
  // Forgets the addresses looked up for the MUD and the proxy. WebMUSH's
  // connection is made by the proxy, which looks the name up itself every
  // time; what is forgotten is the address it told for the last connection,
  // so `GetInfo (61)` gives 0.0.0.0 again until the next one.
  "world.ResetIP": done((c) => {
    ctx(c).s.core.resetAddress();
  }),
  // The document's modified flag, set or cleared as asked (true when no
  // argument is given).
  "world.SetChanged": done((c, a) => {
    ctx(c).s.core.setModified(bool(a[0]));
  }),
};
