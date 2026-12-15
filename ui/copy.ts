// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The text a copy of selected output gives, as MUSHclient builds it
// (`CMUSHView::GetSelection` in mushview.cpp): the selected part of the first
// line, every line between whole, and the selected part of the last line;
// a line ending follows a line only if that line ended with a real line
// ending from the MUD, so a long line the engine wrapped comes back as one
// line, and the last line selected gets no ending. MUSHclient writes CR LF
// there; the page writes LF and leaves the system's convention to the
// browser's clipboard.

/** The selected text of one line, in order, and whether the line ended. */
export interface CopiedPiece {
  readonly text: string;
  readonly ended: boolean;
}

export function copyText(pieces: readonly CopiedPiece[]): string {
  let out = "";
  pieces.forEach((p, i) => {
    out += p.text;
    if (p.ended && i < pieces.length - 1) out += "\n";
  });
  return out;
}
