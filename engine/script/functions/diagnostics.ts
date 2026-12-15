// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `Debug` (world_debug.cpp), `TranslateDebug` and `TranslateGerman`
// (methods_utilities.cpp), and `GetInternalCommandsList`
// (methods_commands.cpp).
//
// `Debug` writes, as notes, one of its listings of the client's state, and
// returns nil. Built here are those of things WebMUSH has: "arrays",
// "variables" (the calling owner's), "internal_commands", "ansi",
// "custom_colours" (or "custom_colors"), "options", "alpha_options", and,
// for an empty or unknown command, the list of commands. Variables are
// listed in name order (MUSHclient lists them in its hash table's order).
// The other commands MUSHclient has ("colours", "colours256", "entities",
// "server_entities", "elements", "server_elements", "actions", "commands",
// "aliases", "triggers", "global_options", "option_info",
// "included_options", "plugins", "info", "summary") raise as a part not
// built yet.
//
// `TranslateDebug` calls `Debug` in MUSHclient's localisation script, which
// WebMUSH does not have: it returns 1, MUSHclient's answer when there is no
// such script.

import type { ByteString, OwnerId } from "../../api/model.ts";
import type { NoteStyle } from "../../api/core.ts";
import type { ScriptSession } from "../session.ts";
import { arraysOf } from "./arrays.ts";
import { MUSHCLIENT_COMMANDS } from "./command-ids.ts";
import {
  ctx,
  currentNoteStyle,
  done,
  lstr,
  raise,
  type Registry,
  str,
  stringArray,
} from "./common.ts";

const ENDLINE = "\r\n";
const BLACK = 0x000000;
const WHITE = 0xffffff;
const OPT_PASSWORD = 0x4;
const OPT_PLUGIN_CANNOT_READ = 0x100000;

const ANSI_NAMES = ["Black", "Red", "Green", "Yellow", "Blue", "Magenta", "Cyan", "White"];

const COMMANDS = [
  "actions",
  "aliases",
  "alpha_options",
  "ansi",
  "arrays",
  "colours (or colors)",
  "colours256 (or colors256)",
  "commands",
  "custom_colours (or custom_colors)",
  "entities",
  "global_options",
  "included_options",
  "info",
  "internal_commands",
  "options",
  "option_info",
  "plugins",
  "server_elements",
  "server_entities",
  "summary",
  "triggers",
  "variables",
];

const NOT_BUILT = new Set([
  "colours",
  "colors",
  "colours256",
  "colors256",
  "entities",
  "server_entities",
  "elements",
  "server_elements",
  "actions",
  "commands",
  "aliases",
  "triggers",
  "global_options",
  "option_info",
  "included_options",
  "plugins",
  "info",
  "summary",
]);

/** `FixUpGerman`: umlauts and sharp s written out in ASCII. */
export function fixUpGerman(s: ByteString): ByteString {
  return s
    .replaceAll("\xfc", "ue")
    .replaceAll("\xdc", "Ue")
    .replaceAll("\xe4", "ae")
    .replaceAll("\xc4", "Ae")
    .replaceAll("\xf6", "oe")
    .replaceAll("\xd6", "Oe")
    .replaceAll("\xdf", "ss");
}

/** `PLURAL`: "" for one, "s" otherwise. */
const plural = (n: number): string => (n === 1 ? "" : "s");

/** `%Ns` (right-aligned) and `%-Ns` (left-aligned) of `printf`. */
const right = (s: string, n: number): string => s.padStart(n);
const left = (s: string, n: number): string => s.padEnd(n);

function noteIn(s: ScriptSession, text: ByteString, style: NoteStyle): void {
  if (text.length > 0) s.core.tell(text, style);
}

function note(s: ScriptSession, text: ByteString): void {
  s.core.tell(text + ENDLINE, currentNoteStyle(s));
}

function coloured(s: ScriptSession, fore: number, back: number): NoteStyle {
  return { ...currentNoteStyle(s), fore, back };
}

/** `ShowAnsiColour`: the name on the colour, the colour on black, white on the colour. */
function showAnsiColour(s: ScriptSession, name: string, colour: number): void {
  const label = left(name, 24) + " ";
  const sum = (colour & 0xff) + ((colour >> 8) & 0xff) + ((colour >> 16) & 0xff);
  const textColour = sum < 128 * 3 ? WHITE : BLACK;
  const normal = s.colours().normal;
  noteIn(s, label, coloured(s, textColour, colour));
  noteIn(s, label, coloured(s, colour, normal[0] ?? BLACK));
  noteIn(s, label, coloured(s, normal[7] ?? WHITE, colour));
  note(s, "");
}

function debug(s: ScriptSession, owner: OwnerId, command: ByteString): boolean {
  const model = s.core.model;
  const asPlugin = owner !== null;
  switch (command) {
    case "ansi": {
      note(
        s,
        `${left(" Name", 24)} ${left(" On normal background", 24)} ${left(
          " Under normal text",
          24,
        )}`,
      );
      note(s, "------------------------ ------------------------ ------------------------ ");
      const { normal, bold } = s.colours();
      for (let i = 0; i < 8; i++) {
        showAnsiColour(s, ` Normal #${i + 1} (${ANSI_NAMES[i]})`, normal[i] ?? 0);
      }
      for (let i = 0; i < 8; i++) {
        showAnsiColour(s, ` Bold   #${i + 1} (${ANSI_NAMES[i]})`, bold[i] ?? 0);
      }
      return true;
    }
    case "custom_colours":
    case "custom_colors":
      for (let i = 0; i < 16; i++) {
        const label = ` Custom #${right(String(i + 1), 2)} (${model.customNames[i] ?? ""})`;
        const style = coloured(s, model.customText[i] ?? 0, model.customBack[i] ?? 0);
        s.core.tell(label + ENDLINE, style);
      }
      return true;
    case "options":
      for (const spec of model.options.numericSpecs) {
        if (asPlugin && (spec.flags & OPT_PLUGIN_CANNOT_READ) !== 0) continue;
        const v = model.options.getNumber(spec.name) ?? 0;
        note(s, `${right(spec.name, 35)} = ${Math.trunc(v)}`);
      }
      return true;
    case "alpha_options":
      for (const spec of model.options.alphaSpecs) {
        if ((spec.flags & OPT_PASSWORD) !== 0) continue;
        if (asPlugin && (spec.flags & OPT_PLUGIN_CANNOT_READ) !== 0) continue;
        note(s, `${right(spec.name, 35)} = ${model.options.getAlpha(spec.name) ?? ""}`);
      }
      return true;
    case "variables": {
      const o = model.owner(owner);
      const names = o?.variables.names() ?? [];
      for (const name of names) note(s, `${left(name, 10)} = ${o?.variables.get(name) ?? ""}`);
      note(s, `${names.length} variable${plural(names.length)}.`);
      return true;
    }
    case "arrays": {
      const arrays = arraysOf(s, owner);
      const names = arrays.keys();
      const contents = arrays.values();
      for (let i = 0; i < names.length; i++) {
        note(s, `Array: "${names[i]}"`);
        const array = contents[i]!;
        const keys = array.keys();
        const values = array.values();
        for (let k = 0; k < keys.length; k++) note(s, `  Key "${keys[k]}" = "${values[k]}"`);
      }
      note(s, `${names.length} array${plural(names.length)}.`);
      return true;
    }
    case "internal_commands":
      for (const name of MUSHCLIENT_COMMANDS) note(s, name);
      note(
        s,
        `${MUSHCLIENT_COMMANDS.length} internal command${plural(MUSHCLIENT_COMMANDS.length)}.`,
      );
      return true;
    default:
      if (NOT_BUILT.has(command)) return false;
      note(s, "----- Debug commands available -----");
      for (const name of COMMANDS) note(s, name);
      return true;
  }
}

export const DIAGNOSTIC_FUNCTIONS: Registry = {
  "world.Debug": done((c, a) => {
    const { s, owner } = ctx(c);
    const command = str(a[0]);
    if (!debug(s, owner, command)) {
      return raise(`Debug ("${command}") is not implemented in WebMUSH yet`);
    }
    return null;
  }),
  "world.TranslateDebug": done(() => 1),
  "world.TranslateGerman": done((_c, a) => lstr(fixUpGerman(str(a[0])))),
  "world.GetInternalCommandsList": done(() => stringArray(MUSHCLIENT_COMMANDS)),
};
