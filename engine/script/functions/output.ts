// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Writing to the output and sending (methods_noting.cpp,
// methods_sending.cpp, methods_commands.cpp and their Lua wrappers in
// lua_methods.cpp): notes in the world's note colours, the note colour
// functions, hyperlinks, AnsiNote's own escape-sequence reader, the send
// family, Execute, Simulate and the command queue. Writing and sending go
// through the core, which runs whatever MUSHclient runs before returning.

import type { WorldArg, WorldContext } from "../../api/world.ts";
import type { ScriptSession } from "../session.ts";
import { defaultColourTables } from "../../net/colours.ts";
import { parseColour } from "../xml/loader.ts";
import {
  bool,
  ctx,
  currentNoteStyle,
  done,
  noteBack,
  noteColours,
  noteFore,
  notesToRgb,
  noteTextColour,
  num,
  type Registry,
  SAMECOLOUR,
  str,
  toShort,
} from "./common.ts";

const ENDLINE = "\r\n";
const HILITE = 0x0001;
const UNDERLINE = 0x0002;
const BLINK = 0x0004;
const INVERSE = 0x0008;

/** `Tell` in the current note colours. */
function tell(s: ScriptSession, text: string): void {
  if (text.length === 0) return;
  s.core.tell(text, currentNoteStyle(s));
}

/** `Note`. */
function note(s: ScriptSession, text: string): void {
  tell(s, text.endsWith(ENDLINE) ? text : text + ENDLINE);
}

/** `SetColour`: a name or #rrggbb into a colour; empty leaves it alone. */
function setColour(name: string, current: number): number {
  return parseColour(name) ?? current;
}

/** `ColourTell`: the note colours changed for the text, then put back. */
function colourTell(s: ScriptSession, fore: string, back: string, text: string): void {
  const n = noteColours(s);
  const saved = { inRgb: n.inRgb, fore: n.fore, back: n.back };
  notesToRgb(s);
  n.fore = setColour(fore, n.fore);
  n.back = setColour(back, n.back);
  tell(s, text);
  if (saved.inRgb) {
    n.fore = saved.fore;
    n.back = saved.back;
  } else n.inRgb = false;
}

function colourNote(s: ScriptSession, fore: string, back: string, text: string): void {
  colourTell(s, fore, back, text.endsWith(ENDLINE) ? text : text + ENDLINE);
}

/** `SetNoteColourFore`: notes become RGB, keeping the background they had. */
function setNoteFore(s: ScriptSession, colour: number): void {
  notesToRgb(s);
  noteColours(s).fore = colour & 0xffffff;
}

function setNoteBack(s: ScriptSession, colour: number): void {
  notesToRgb(s);
  noteColours(s).back = colour & 0xffffff;
}

/** `AnsiNote`: text with ESC [ ... m sequences, as MUSHclient 5.04 and later read it. */
function ansiNote(s: ScriptSession, text: string): void {
  const n = noteColours(s);
  const saved = { inRgb: n.inRgb, fore: n.fore, back: n.back, style: n.style };
  const colours = s.colours();
  const xterm = defaultColourTables().xterm;
  let normalFore = noteFore(s);
  let normalBack = noteBack(s);
  let boldFore = noteFore(s);
  const NONE = 0,
    ESC = 1,
    CODE = 2,
    F256 = 3,
    F256X = 4,
    B256 = 5,
    B256X = 6;
  const F24R = 7,
    F24G = 8,
    F24B = 9,
    B24R = 10,
    B24G = 11,
    B24B = 12;
  let state = NONE;
  n.style = 0;
  let code = 0;
  let start = 0;
  const rgbOf = (r: number, g: number, b: number) =>
    (r & 0xff) | ((g & 0xff) << 8) | ((b & 0xff) << 16);
  for (let p = 0; p < text.length; ) {
    const c = text[p++] as string;
    if (c === "\x00") break;
    if (c === "\x1b") {
      // the block before, with the ESC itself, as MUSHclient writes it
      tell(s, text.slice(start, p));
      state = ESC;
    } else if (c === "[") {
      if (state === ESC) {
        state = CODE;
        code = 0;
      } else state = NONE;
    } else if (c >= "0" && c <= "9") {
      if (state !== NONE && state !== ESC) code = code * 10 + (c.charCodeAt(0) - 48);
    } else if (c === ";" || c === ":" || c === "m") {
      switch (state) {
        case CODE:
          switch (code) {
            case 0:
              n.style = 0;
              normalFore = colours.normal[7] ?? 0;
              normalBack = colours.normal[0] ?? 0;
              boldFore = colours.bold[7] ?? 0;
              setNoteFore(s, normalFore);
              setNoteBack(s, normalBack);
              break;
            case 1:
              setNoteFore(s, boldFore);
              n.style |= HILITE;
              break;
            case 7:
              n.style |= INVERSE;
              break;
            case 3:
            case 5:
            case 6:
              n.style |= BLINK;
              break;
            case 4:
              n.style |= UNDERLINE;
              break;
            case 22:
              setNoteFore(s, normalFore);
              n.style &= ~HILITE;
              break;
            case 27:
              n.style &= ~INVERSE;
              break;
            case 23:
            case 25:
              n.style &= ~BLINK;
              break;
            case 24:
              n.style &= ~UNDERLINE;
              break;
            case 38:
              state = F256;
              break;
            case 48:
              state = B256;
              break;
            default:
              if (code >= 30 && code <= 37) {
                normalFore = colours.normal[code - 30] ?? 0;
                boldFore = colours.bold[code - 30] ?? 0;
                setNoteFore(s, (n.style & HILITE) !== 0 ? boldFore : normalFore);
              } else if (code >= 40 && code <= 47) {
                normalBack = colours.normal[code - 40] ?? 0;
                setNoteBack(s, normalBack);
              }
          }
          code = 0;
          break;
        case F256:
          state = code === 5 ? F256X : code === 2 ? F24R : CODE;
          code = 0;
          break;
        case F256X:
          normalFore = xterm[code & 0xff] ?? 0;
          boldFore = normalFore;
          setNoteFore(s, normalFore);
          code = 0;
          state = CODE;
          break;
        case F24R:
          normalFore = rgbOf(code, 0, 0);
          boldFore = normalFore;
          setNoteFore(s, normalFore);
          state = F24G;
          code = 0;
          break;
        case F24G:
          normalFore = rgbOf(normalFore & 0xff, code, 0);
          boldFore = normalFore;
          setNoteFore(s, normalFore);
          state = F24B;
          code = 0;
          break;
        case F24B:
          normalFore = rgbOf(normalFore & 0xff, (normalFore >> 8) & 0xff, code);
          boldFore = normalFore;
          setNoteFore(s, normalFore);
          state = CODE;
          code = 0;
          break;
        case B256:
          state = code === 5 ? B256X : code === 2 ? B24R : CODE;
          code = 0;
          break;
        case B256X:
          normalBack = xterm[code & 0xff] ?? 0;
          setNoteBack(s, normalBack);
          state = CODE;
          code = 0;
          break;
        case B24R:
          normalBack = rgbOf(code, 0, 0);
          setNoteBack(s, normalBack);
          state = B24G;
          code = 0;
          break;
        case B24G:
          normalBack = rgbOf(normalBack & 0xff, code, 0);
          setNoteBack(s, normalBack);
          state = B24B;
          code = 0;
          break;
        case B24B:
          normalBack = rgbOf(normalBack & 0xff, (normalBack >> 8) & 0xff, code);
          setNoteBack(s, normalBack);
          state = CODE;
          code = 0;
          break;
        default:
          break;
      }
      if (state !== NONE && c === "m") {
        start = p;
        state = NONE;
      }
    }
  }
  note(s, text.slice(start));
  if (saved.inRgb) {
    n.fore = saved.fore;
    n.back = saved.back;
  } else n.inRgb = false;
  n.style = saved.style;
}

/** `Hyperlink_Helper`. */
function hyperlink(
  s: ScriptSession,
  action: string,
  text: string,
  hint: string,
  textColour: string,
  backColour: string,
  url: boolean,
  noUnderline: boolean,
): void {
  if (action.length === 0) return;
  const fore = setColour(
    textColour,
    s.core.model.options.getNumber("hyperlink_colour") ?? 0x0080ff,
  );
  const back = setColour(backColour, noteBack(s));
  s.core.tell(text.length > 0 ? text : action, {
    fore,
    back,
    flags: noUnderline ? 0 : UNDERLINE,
    link: {
      action: bytesOf(action),
      hint: bytesOf(hint.length === 0 ? action : hint),
      type: url ? "url" : "send",
    },
  });
}

function bytesOf(t: string): Uint8Array {
  const out = new Uint8Array(t.length);
  for (let i = 0; i < t.length; i++) out[i] = t.charCodeAt(i) & 0xff;
  return out;
}

const withSession = (
  f: (s: ScriptSession, args: readonly WorldArg[], c: WorldContext) => unknown,
) =>
  done((c, args) => {
    const { s } = ctx(c);
    return f(s, args, c) as never;
  });

export const OUTPUT_FUNCTIONS: Registry = {
  "world.Note": withSession((s, a) => void note(s, str(a[0]))),
  "world.Tell": withSession((s, a) => void tell(s, str(a[0]))),
  "world.ColourNote": withSession((s, a, c) => {
    const n = c.argumentCount;
    for (let i = 0; i < n; i += 3) {
      if (i + 3 < n) colourTell(s, str(a[i]), str(a[i + 1]), str(a[i + 2]));
      else colourNote(s, str(a[i]), str(a[i + 1]), str(a[i + 2]));
    }
  }),
  "world.ColourTell": withSession((s, a, c) => {
    for (let i = 0; i < c.argumentCount; i += 3) {
      colourTell(s, str(a[i]), str(a[i + 1]), str(a[i + 2]));
    }
  }),
  "world.AnsiNote": withSession((s, a) => void ansiNote(s, str(a[0]))),
  "world.Hyperlink": withSession(
    (s, a) =>
      void hyperlink(
        s,
        str(a[0]),
        str(a[1]),
        str(a[2]),
        str(a[3]),
        str(a[4]),
        bool(a[5]),
        bool(a[6]),
      ),
  ),
  "world.NoteHr": withSession((s) => void s.core.noteHr()),
  "world.NoteStyle": withSession((s, a) => {
    noteColours(s).style = toShort(num(a[0])) & 0x0f;
  }),
  "world.GetNoteStyle": withSession((s) => noteColours(s).style & 0x0f),
  "world.GetNoteColour": withSession((s) => {
    if (noteColours(s).inRgb) return -1;
    const i = noteTextColour(s);
    return i === SAMECOLOUR ? 0 : i + 1;
  }),
  "world.SetNoteColour": withSession((s, a) => {
    const v = toShort(num(a[0]));
    if (v >= 0 && v <= 16) {
      // m_iNoteTextColour is the world option; 0 means "same colour"
      s.core.model.options.setNumber("note_text_colour", v === 0 ? SAMECOLOUR : v - 1);
      noteColours(s).inRgb = false;
    }
  }),
  "world.GetNoteColourFore": withSession((s) => noteFore(s)),
  "world.GetNoteColourBack": withSession((s) => noteBack(s)),
  "world.SetNoteColourFore": withSession((s, a) => void setNoteFore(s, num(a[0]))),
  "world.SetNoteColourBack": withSession((s, a) => void setNoteBack(s, num(a[0]))),
  "world.NoteColourRGB": withSession((s, a) => {
    const n = noteColours(s);
    n.inRgb = true;
    n.fore = num(a[0]) & 0xffffff;
    n.back = num(a[1]) & 0xffffff;
  }),
  "world.NoteColourName": withSession((s, a) => {
    notesToRgb(s);
    const n = noteColours(s);
    n.fore = setColour(str(a[0]), n.fore);
    n.back = setColour(str(a[1]), n.back);
  }),

  // sending
  "world.Send": withSession((s, a) => s.core.send(str(a[0]))),
  "world.SendNoEcho": withSession((s, a) => s.core.sendNoEcho(str(a[0]))),
  "world.SendImmediate": withSession((s, a) => s.core.sendImmediate(str(a[0]))),
  "world.SendPush": withSession((s, a) => s.core.sendPush(str(a[0]))),
  "world.SendSpecial": withSession((s, a) =>
    s.core.sendSpecial(str(a[0]), bool(a[1]), bool(a[2]), bool(a[3]), bool(a[4])),
  ),
  "world.LogSend": withSession((s, a) => s.core.logSend(str(a[0]))),
  "world.Execute": withSession((s, a) => s.core.execute(str(a[0]))),
  "world.Simulate": withSession((s, a) => void s.core.simulate(str(a[0]))),
  "world.Queue": withSession((s, a) => s.core.queue(str(a[0]), bool(a[1]))),
  "world.DiscardQueue": withSession((s) => s.core.discardQueue()),
};
