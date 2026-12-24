// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The page's colour requests: the open world's ANSI and custom colours with
// the custom colours' names; changes to them made through the same core
// calls the world functions use (`SetNormalColour`, `SetBoldColour`,
// `SetCustomColourText`, `SetCustomColourBackground`,
// `SetCustomColourName`), so MUD output decoded afterwards is drawn in them
// as after a script's change; a list of colours put through
// `AdjustColour`, which changes nothing; and the ANSI Colour page's Save...
// and Load... of a colours file, which MUSHclient writes and reads with the
// world file's own XML code, limited to the `<colours>` section.

import type {
  ColourAdjustment,
  ColourChange,
  ColourNameChange,
  RequestError,
  WorldColours,
} from "../protocol/requests.ts";
import type { Core, NoteStyle } from "./api/core.ts";
import type { LoaderDirectories } from "./api/loader.ts";
import type { ByteString } from "./api/model.ts";
import type { Storage } from "./api/storage.ts";
import type { VmHost } from "./api/vm.ts";
import {
  ADJUST_DARKER,
  ADJUST_INVERT,
  ADJUST_LESS_COLOUR,
  ADJUST_LIGHTER,
  ADJUST_MORE_COLOUR,
} from "./script/functions/colour-adjust.ts";
import { bytes, text } from "./script/bytes.ts";
import { describeColours } from "./script/world-model.ts";
import { loadColours } from "./script/xml/loader.ts";
import { saveColours } from "./script/xml/writer.ts";
import { isError } from "./storage/errors.ts";
import { fromInstall } from "./storage/transfer.ts";

/** A request's outcome: its result, or why it failed. */
type Answer<T> = { readonly ok: T } | { readonly error: RequestError };

const refuse = (message: string): { error: RequestError } => ({
  error: { code: "rejected", message },
});

/** `SetCustomColourName`'s longest name. */
const MAX_NAME = 30;

/** The open world's colours and custom colour names, as the protocol carries them. */
export function worldColours(core: Core): WorldColours {
  const m = core.model;
  return {
    normal: [...m.ansiNormal],
    bold: [...m.ansiBold],
    customText: [...m.customText],
    customBack: [...m.customBack],
    customNames: m.customNames.map((n) => bytes(n)),
  };
}

/** How many colours each table holds. */
const TABLE_SIZE: Readonly<Record<ColourChange["table"], number>> = {
  normal: 8,
  bold: 8,
  customText: 16,
  customBack: 16,
};

/**
 * Changes colours and names, every one checked before any is made; the
 * world is marked changed. Returns every colour as the engine now holds it.
 */
export function setColours(
  core: Core,
  colours: readonly ColourChange[],
  names: readonly ColourNameChange[],
): Answer<WorldColours> {
  for (const c of colours) {
    const size = TABLE_SIZE[c.table];
    if (!Number.isInteger(c.which) || c.which < 1 || c.which > size) {
      return refuse(`There is no ${c.table} colour ${c.which}: give 1 to ${size}.`);
    }
    if (!Number.isInteger(c.rgb) || c.rgb < 0 || c.rgb > 0xffffff) {
      return refuse(`${c.rgb} is not a colour: give a whole number from 0 to 0xFFFFFF.`);
    }
  }
  const named: { which: number; name: string }[] = [];
  for (const n of names) {
    if (!Number.isInteger(n.which) || n.which < 1 || n.which > 16) {
      return refuse(`There is no custom colour ${n.which}: give 1 to 16.`);
    }
    const name = text(n.name);
    if (name.length === 0) return refuse("A custom colour's name may not be empty.");
    if (name.length > MAX_NAME) {
      return refuse(`A custom colour's name may be at most ${MAX_NAME} characters.`);
    }
    named.push({ which: n.which, name });
  }
  for (const c of colours) {
    const i = c.which - 1;
    if (c.table === "normal") core.setAnsiColour(false, i, c.rgb);
    else if (c.table === "bold") core.setAnsiColour(true, i, c.rgb);
    else if (c.table === "customText") core.setCustomColour(i, { text: c.rgb });
    else core.setCustomColour(i, { back: c.rgb });
  }
  for (const n of named) core.setCustomColour(n.which - 1, { name: n.name });
  if (colours.length > 0 || names.length > 0) core.setModified(true);
  return { ok: worldColours(core) };
}

/** `AdjustColour`'s method numbers by the protocol's names. */
const METHOD: Readonly<Record<ColourAdjustment, number>> = {
  invert: ADJUST_INVERT,
  lighter: ADJUST_LIGHTER,
  darker: ADJUST_DARKER,
  lessColour: ADJUST_LESS_COLOUR,
  moreColour: ADJUST_MORE_COLOUR,
};

/** Each colour put through `AdjustColour` with the method, in order. */
export function adjustColours(
  host: VmHost,
  colours: readonly number[],
  method: ColourAdjustment,
): number[] {
  const m = METHOD[method];
  return colours.map((c) => host.adjustColour(c, m));
}

// ---------------------------------------------------------------------------
// Colours files (`Save_Set` and `Load_Set` for colours, evaluate.cpp)

/** MUSHclient's message when the colours file cannot be written. */
export const CANNOT_CREATE = "Unable to create the requested file";
/** MUSHclient's message for a file that is not MUSHclient's XML. */
export const NO_XML_SIGNATURE = "File does not have a valid MUSHclient XML signature.";
/** MUSHclient's message for a file that could not be opened or read. */
export const cannotRead = (path: ByteString): string => `Unable to open or read ${path}`;
/** MUSHclient's message for a file that did not load. */
export const notInFormat = (path: ByteString): string =>
  `The file ${path} is not in the correct format`;

/** LoadError's colours for a loader warning written to the output (stdafx.h). */
const WARNING_TITLE: NoteStyle = { fore: 0x0045ff, back: 0x000000, flags: 0 };
const WARNING_LINE: NoteStyle = { fore: 0x87b8de, back: 0x000000, flags: 0 };

/**
 * Save... on the ANSI Colour page: the world's colours, alone, written as
 * MUSHclient's colours file at `name` (full, or relative to the install
 * folder). A file already there is left alone unless `replace` says to
 * replace it, so the page can ask first, as the save dialog asks. The
 * date is written unless the world's `omit_date_from_save_files` is set.
 */
export function saveColoursFile(
  core: Core,
  storage: Storage,
  name: ByteString,
  replace: boolean,
  now: number,
): Answer<{ saved: boolean; path: ByteString }> {
  const full = fromInstall(storage, name);
  if (isError(full)) return { error: { code: "failed", message: CANNOT_CREATE } };
  if (!replace) {
    const st = storage.stat(full);
    if (!isError(st) && st.kind === "file") return { ok: { saved: false, path: full } };
  }
  const omitDate = (core.model.options.getNumber("omit_date_from_save_files") ?? 0) !== 0;
  const data = saveColours(describeColours(core.model), { now: omitDate ? null : new Date(now) });
  const written = storage.writeFile(full, data);
  if (written !== undefined) return { error: { code: "failed", message: CANNOT_CREATE } };
  return { ok: { saved: true, path: full } };
}

/**
 * Load... on the ANSI Colour page: the file at `name` read as MUSHclient
 * reads a colours file (`Load_World_XML` with the colours mask), each
 * colour and name it holds put into the world through the calls the world
 * functions use, its warnings written to the output as `LoadError` writes
 * them, and the world marked changed whatever happened, as `Load_Set`
 * marks it. A refusal carries MUSHclient's message boxes, one a line.
 */
export function loadColoursFile(
  core: Core,
  storage: Storage,
  name: ByteString,
  dirs: Partial<LoaderDirectories>,
): Answer<WorldColours> {
  const full = fromInstall(storage, name);
  const path = isError(full) ? name : full;
  const r = isError(full)
    ? null
    : loadColours(full, {
        readFile: (p) => {
          const f = storage.readFile(p);
          return f instanceof Uint8Array ? f : null;
        },
        dirs,
      });
  if (r !== null) {
    for (const col of r.colours.custom) {
      const change: { text?: number; back?: number; name?: ByteString } = {};
      if (col.text !== undefined) change.text = col.text;
      if (col.back !== undefined) change.back = col.back;
      if (col.name !== undefined) change.name = col.name;
      core.setCustomColour(col.seq - 1, change);
    }
    for (const [bold, list] of [
      [false, r.colours.normal],
      [true, r.colours.bold],
    ] as const) {
      for (const col of list) {
        if (col.rgb !== undefined) core.setAnsiColour(bold, col.seq - 1, col.rgb);
      }
    }
    for (const w of r.warnings) {
      core.note(`[WARNING] ${w.file}`, WARNING_TITLE);
      core.note(`Line ${String(w.line).padStart(4)}: ${w.message} (${w.type})`, WARNING_LINE);
    }
  }
  core.setModified(true);
  switch (r?.outcome ?? "unreadable") {
    case "ok":
      return { ok: worldColours(core) };
    case "unreadable":
      return { error: { code: "failed", message: cannotRead(path) } };
    case "not-xml":
      return refuse(`${NO_XML_SIGNATURE}\n${notInFormat(path)}`);
    default:
      return refuse(notInFormat(path));
  }
}
