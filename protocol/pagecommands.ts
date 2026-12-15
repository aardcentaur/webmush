// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon, MIT licence.

// Page to engine: one of MUSHclient's menu commands that acts on something
// the engine owns, chosen by the player on the page. The engine carries it
// out as it does the same name given to `DoCommand`, so a script and the
// player reach one implementation and the page keeps no copy of the state:
//
// - `InfoBar` (View > Info Bar, `ID_VIEW_INFOBAR`): shows the info bar if it
//   is hidden and hides it if it is shown. The engine sends the bar's state
//   back as the `infoBar` effect, which is what the page's control shows.
// - `NotesWorkArea` (`ID_EDIT_NOTESWORKAREA`): a new, empty notepad, in front,
//   titled "Notepad: <world name>" in the world's input font and colours as
//   MUSHclient's world view makes it; with no world open, an untitled one in
//   the default font, as its main window makes it. (MUSHclient first offers
//   the world's existing notepads to switch to; here each command makes a new
//   one, and the notepad panel's tabs are the way to switch.)
// - `WrapOutput` (Game > Wrap Output, `ID_GAME_WRAPLINES`): turns the world's
//   `wrap` option over; the `wrapOutput` effect carries the new value back.
// - `NoCommandEcho` (Display > No Command Echo, `ID_DISPLAY_NOCOMMANDECHO`):
//   while echo is off for either cause (the MUD's or the player's) turns it
//   on again, clearing both; otherwise turns the player's cause on, which
//   stops only the echo and the history. The `noEcho` effect carries the
//   new state back.

import type { MessageBase } from "./envelope.ts";
import { envelopeFields } from "./envelope.ts";
import * as s from "./schema.ts";

/** The menu commands the page may ask the engine to carry out. */
export const PAGE_COMMANDS = ["InfoBar", "NotesWorkArea", "WrapOutput", "NoCommandEcho"] as const;
export type PageCommand = (typeof PAGE_COMMANDS)[number];

export interface PageCommandMessage extends MessageBase<"pageCommand"> {
  readonly command: PageCommand;
}

export const pageCommandSchema = s.object({
  ...envelopeFields("pageCommand"),
  command: s.oneOf(...PAGE_COMMANDS),
});

export const pageCommandsAgree: [s.Equal<s.Infer<typeof pageCommandSchema>, PageCommandMessage>] = [
  true,
];
