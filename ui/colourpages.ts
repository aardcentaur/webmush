// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's ANSI Colour and Custom Colour pages as rules without the
// DOM: their words (each from MUSHclient's own page), and what each button
// does to the world's colours, as MUSHclient's page code does it
// (`CPrefsP5` and `CPrefsP3`). Lighter, darker, more and less colour and
// invert are the engine's `AdjustColour`, asked through a request, so the
// page holds no copy of that arithmetic; swapping, the defaults, copying to
// the custom colours and random colours are worked out here. Every change
// is saved at once. The ANSI page's Load... and Save... of a colours file
// open the file dialog with MUSHclient's title, file type and extension
// (`Set_Up_Set_Strings` for colours); the engine reads and writes the file.

import type { ColourAdjustment, ColourChange, WorldColours } from "../protocol/requests.ts";
import type { BrowseSpec, ConfigField } from "./configfields.ts";

// ---------------------------------------------------------------------------
// Words

/** The message boxes' title. */
export const BOX_TITLE = "MUSHclient";

export const ANSI_CAPTION = "ANSI colours";
export const CUSTOM_CAPTION = "Custom Colours";

/** The labels beside the eight rows of the ANSI page, black first. */
export const ANSI_ROW_LABELS: readonly string[] = [
  "Black:",
  "Red:",
  "Green:",
  "Yellow:",
  "Blue:",
  "Magenta:",
  "Cyan:",
  "White:",
];

/** The ANSI colours' names, for the swatches' accessible names. */
const ANSI_NAMES: readonly string[] = ANSI_ROW_LABELS.map((l) => l.slice(0, -1));

export const WORDS = {
  normal: "Normal",
  bold: "Bold",
  background: "B = Normal Background",
  text: "T = Normal Text",
  swap: "<- Swap ->",
  lighter: "Lighter",
  darker: "Darker",
  ansiColours: "ANSI colours...",
  moreColour: "More colour",
  lessColour: "Less colour",
  copyToCustom: "Copy to custom...",
  invert: "Invert",
  random: "Random...",
  defaults: "Defaults...",
  customName: "Custom colour name",
  textBackground: "text/background",
  comparison: "ANSI Colours for this world (for comparison)",
  comparisonNote: "Use the ANSI Colour configuration tab to change the ANSI colours",
} as const;

/** MUSHclient's questions before the buttons that ask one. */
export const QUESTIONS = {
  ansiDefaults: "Reset all colours to the ANSI defaults?",
  random: "Make all colours random?",
  copyToCustom: "Copy all 16 colours to the custom colours?",
  customDefaults: "Reset all custom colours to MUSHclient defaults?",
} as const;

/** MUSHclient's refusal of an empty name (its fields of one to 30 characters). */
export const BLANK_NAME = "This field may not be blank";

/** The longest custom colour name MUSHclient's page takes. */
export const NAME_MAX = 30;

/** The two ticks on the ANSI page: one the engine acts on, one it only keeps. */
export const ANSI_SWITCHES: readonly ConfigField[] = [
  {
    key: "custom_16_is_default_colour",
    options: ["custom_16_is_default_colour"],
    label: "Use Custom Colour 16 as default",
    group: "",
    kind: "flag",
    state: "live",
  },
  {
    key: "use_default_colours",
    options: ["use_default_colours"],
    label: "Override with default colours",
    group: "",
    kind: "flag",
    state: "stored",
  },
];

// ---------------------------------------------------------------------------
// Swatches

/** A colour table of the world's colours. */
export type ColourTable = ColourChange["table"];

/** The world's colours without the names: what the buttons change. */
export interface ColourSet {
  readonly normal: readonly number[];
  readonly bold: readonly number[];
  readonly customText: readonly number[];
  readonly customBack: readonly number[];
}

/** The colours of a `worldColours` result. */
export function colourSet(c: WorldColours): ColourSet {
  return {
    normal: [...c.normal],
    bold: [...c.bold],
    customText: [...c.customText],
    customBack: [...c.customBack],
  };
}

/**
 * The letter MUSHclient draws on a swatch: B on the normal black (the
 * normal background) and T on the normal white (the normal text) of the
 * ANSI colours, the custom colour's number on each custom swatch.
 */
export function swatchText(table: ColourTable, index: number): string {
  if (table === "normal") return index === 0 ? "B" : index === 7 ? "T" : "";
  if (table === "bold") return "";
  return String(index + 1);
}

/** `CColourButton::DrawItem`: white text on a dark colour, black on a light one. */
export function swatchTextColour(rgb: number): "white" | "black" {
  const sum = (rgb & 0xff) + ((rgb >>> 8) & 0xff) + ((rgb >>> 16) & 0xff);
  return sum < 128 * 3 ? "white" : "black";
}

/**
 * A swatch's name for screen readers (MUSHclient's swatches carry no words
 * but their letter): the ANSI colours as "Normal Black" and "Bold Black",
 * the custom colours as "Custom colour 1 text" and "Custom colour 1
 * background".
 */
export function swatchName(table: ColourTable, index: number): string {
  switch (table) {
    case "normal":
      return `${WORDS.normal} ${ANSI_NAMES[index] ?? ""}`;
    case "bold":
      return `${WORDS.bold} ${ANSI_NAMES[index] ?? ""}`;
    case "customText":
      return `Custom colour ${index + 1} text`;
    case "customBack":
      return `Custom colour ${index + 1} background`;
  }
}

/** A custom colour name field's name for screen readers. */
export function nameFieldName(index: number): string {
  return `${WORDS.customName} ${index + 1}`;
}

// ---------------------------------------------------------------------------
// Changes

/** The changes that make `before` into `after`, only where a colour differs. */
export function colourChanges(before: ColourSet, after: Partial<ColourSet>): ColourChange[] {
  const out: ColourChange[] = [];
  for (const table of ["normal", "bold", "customText", "customBack"] as const) {
    const next = after[table];
    if (next === undefined) continue;
    next.forEach((rgb, i) => {
      if (before[table][i] !== rgb) out.push({ table, which: i + 1, rgb });
    });
  }
  return out;
}

/** One swatch set to a colour. */
export function swatchChange(table: ColourTable, index: number, rgb: number): ColourChange {
  return { table, which: index + 1, rgb: rgb & 0xffffff };
}

/**
 * A custom colour's name as typed: trimmed at both ends, as MUSHclient
 * trims it; an empty one is refused with MUSHclient's words.
 */
export function nameEdit(typed: string): { readonly name: string } | { readonly problem: string } {
  const name = typed.trim();
  return name === "" ? { problem: BLANK_NAME } : { name };
}

// ---------------------------------------------------------------------------
// The buttons

/** MUSHclient's `SetDefaultAnsiColours`, `0x00BBGGRR`. */
export const DEFAULT_NORMAL: readonly number[] = [
  0x000000, 0x000080, 0x008000, 0x008080, 0x800000, 0x800080, 0x808000, 0xc0c0c0,
];
export const DEFAULT_BOLD: readonly number[] = [
  0x808080, 0x0000ff, 0x00ff00, 0x00ffff, 0xff0000, 0xff00ff, 0xffff00, 0xffffff,
];

/** MUSHclient's `SetDefaultCustomColours`: these texts, every background black. */
export const DEFAULT_CUSTOM_TEXT: readonly number[] = [
  0x8080ff, 0x80ffff, 0x80ff80, 0xffff80, 0xff8000, 0xc080ff, 0x0000ff, 0xc08000, 0xff00ff,
  0x404080, 0x4080ff, 0x808000, 0x804000, 0x8000ff, 0x008000, 0xff0000,
];

/** The custom colours' names in a new world. */
export const DEFAULT_CUSTOM_NAMES: readonly string[] = Array.from(
  { length: 16 },
  (_, i) => `Custom${i + 1}`,
);

/** Every button of the two pages. */
export type ColourButton =
  // ANSI colours
  | "normalLighter"
  | "normalDarker"
  | "boldLighter"
  | "boldDarker"
  | "ansiSwap"
  | "ansiColours"
  | "ansiLighter"
  | "ansiDarker"
  | "ansiMoreColour"
  | "ansiLessColour"
  | "copyToCustom"
  | "ansiInvert"
  | "ansiRandom"
  // Custom colours
  | "customSwap"
  | "customDefaults"
  | "customLighter"
  | "customDarker"
  | "customMoreColour"
  | "customLessColour"
  | "customInvert"
  | "customRandom";

/**
 * What a button does: the engine's `AdjustColour` on some tables (in
 * MUSHclient's order), or new colours worked out here from the colours as
 * they are and a source of random numbers in [0, 1).
 */
export type ButtonEffect =
  | {
      readonly kind: "adjust";
      readonly method: ColourAdjustment;
      readonly tables: readonly ColourTable[];
    }
  | {
      readonly kind: "set";
      readonly next: (c: ColourSet, random: () => number) => Partial<ColourSet>;
    };

export interface ButtonRule {
  readonly label: string;
  /** MUSHclient's question first, answered Yes or No; null when it asks none. */
  readonly question: string | null;
  readonly effect: ButtonEffect;
}

const ANSI: readonly ColourTable[] = ["normal", "bold"];
const CUSTOM: readonly ColourTable[] = ["customText", "customBack"];

const adjust = (method: ColourAdjustment, tables: readonly ColourTable[]): ButtonEffect => ({
  kind: "adjust",
  method,
  tables,
});

/** `genrand () * (double) 0x1000000`: a colour of 24 random bits. */
const randomColour = (random: () => number): number =>
  Math.min(0xffffff, Math.floor(random() * 0x1000000));

/** The buttons' rules, each as MUSHclient's handler for it does. */
export const BUTTONS: Readonly<Record<ColourButton, ButtonRule>> = {
  // OnNormalLighter, OnNormalDarker, OnBoldLighter, OnBoldDarker.
  normalLighter: { label: WORDS.lighter, question: null, effect: adjust("lighter", ["normal"]) },
  normalDarker: { label: WORDS.darker, question: null, effect: adjust("darker", ["normal"]) },
  boldLighter: { label: WORDS.lighter, question: null, effect: adjust("lighter", ["bold"]) },
  boldDarker: { label: WORDS.darker, question: null, effect: adjust("darker", ["bold"]) },
  // OnSwap: the normal colours become the bold ones and the bold the normal.
  ansiSwap: {
    label: WORDS.swap,
    question: null,
    effect: { kind: "set", next: (c) => ({ normal: [...c.bold], bold: [...c.normal] }) },
  },
  // OnAnsiColours: SetDefaultAnsiColours, after its question.
  ansiColours: {
    label: WORDS.ansiColours,
    question: QUESTIONS.ansiDefaults,
    effect: { kind: "set", next: () => ({ normal: [...DEFAULT_NORMAL], bold: [...DEFAULT_BOLD] }) },
  },
  // OnAllLighter and OnAllDarker: the normal colours, then the bold ones.
  ansiLighter: { label: WORDS.lighter, question: null, effect: adjust("lighter", ANSI) },
  ansiDarker: { label: WORDS.darker, question: null, effect: adjust("darker", ANSI) },
  ansiMoreColour: { label: WORDS.moreColour, question: null, effect: adjust("moreColour", ANSI) },
  ansiLessColour: { label: WORDS.lessColour, question: null, effect: adjust("lessColour", ANSI) },
  // OnCopyToCustom: the normal colours into custom 1 to 8, the bold into 9
  // to 16, every background black; the names stay.
  copyToCustom: {
    label: WORDS.copyToCustom,
    question: QUESTIONS.copyToCustom,
    effect: {
      kind: "set",
      next: (c) => ({
        customText: [...c.normal, ...c.bold],
        customBack: new Array<number>(16).fill(0),
      }),
    },
  },
  ansiInvert: { label: WORDS.invert, question: null, effect: adjust("invert", ANSI) },
  // OnRandom: every normal and bold colour random, after its question.
  ansiRandom: {
    label: WORDS.random,
    question: QUESTIONS.random,
    effect: {
      kind: "set",
      next: (c, random) => {
        const normal: number[] = [];
        const bold: number[] = [];
        for (let i = 0; i < c.normal.length; i++) {
          normal.push(randomColour(random));
          bold.push(randomColour(random));
        }
        return { normal, bold };
      },
    },
  },
  // CPrefsP3::OnSwap: each custom colour's text and background change places.
  customSwap: {
    label: WORDS.swap,
    question: null,
    effect: {
      kind: "set",
      next: (c) => ({ customText: [...c.customBack], customBack: [...c.customText] }),
    },
  },
  // OnDefaults: SetDefaultCustomColours (the colours; the names stay), after its question.
  customDefaults: {
    label: WORDS.defaults,
    question: QUESTIONS.customDefaults,
    effect: {
      kind: "set",
      next: () => ({
        customText: [...DEFAULT_CUSTOM_TEXT],
        customBack: new Array<number>(16).fill(0),
      }),
    },
  },
  customLighter: { label: WORDS.lighter, question: null, effect: adjust("lighter", CUSTOM) },
  customDarker: { label: WORDS.darker, question: null, effect: adjust("darker", CUSTOM) },
  customMoreColour: {
    label: WORDS.moreColour,
    question: null,
    effect: adjust("moreColour", CUSTOM),
  },
  customLessColour: {
    label: WORDS.lessColour,
    question: null,
    effect: adjust("lessColour", CUSTOM),
  },
  customInvert: { label: WORDS.invert, question: null, effect: adjust("invert", CUSTOM) },
  customRandom: {
    label: WORDS.random,
    question: QUESTIONS.random,
    effect: {
      kind: "set",
      next: (c, random) => {
        const customText: number[] = [];
        const customBack: number[] = [];
        for (let i = 0; i < c.customText.length; i++) {
          customText.push(randomColour(random));
          customBack.push(randomColour(random));
        }
        return { customText, customBack };
      },
    },
  },
};

/** The colours an adjusting button sends to the engine: its tables' colours, one after another. */
export function adjustInput(c: ColourSet, tables: readonly ColourTable[]): number[] {
  return tables.flatMap((t) => [...c[t]]);
}

/** The engine's adjusted list put back into the tables it came from. */
export function adjustOutput(
  c: ColourSet,
  tables: readonly ColourTable[],
  adjusted: readonly number[],
): Partial<ColourSet> {
  const out: { -readonly [K in ColourTable]?: number[] } = {};
  let at = 0;
  for (const t of tables) {
    const n = c[t].length;
    out[t] = adjusted.slice(at, at + n);
    at += n;
  }
  return out;
}

/** The ANSI page's buttons below the swatches, beside each other: under Normal, under Bold. */
export const ANSI_UNDER_NORMAL: readonly ColourButton[] = ["normalLighter", "normalDarker"];
export const ANSI_UNDER_BOLD: readonly ColourButton[] = ["boldLighter", "boldDarker"];

/** The ANSI page's two buttons that load and save a colours file. */
export type ColourFileButton = "loadColours" | "saveColours";

/** Their labels, MUSHclient's own. */
export const FILE_BUTTONS: Readonly<Record<ColourFileButton, string>> = {
  loadColours: "Load...",
  saveColours: "Save...",
};

/** The ANSI page's column of buttons, in MUSHclient's order. */
export const ANSI_COLUMN: readonly (ColourButton | ColourFileButton)[] = [
  "ansiColours",
  "loadColours",
  "saveColours",
  "ansiLighter",
  "ansiDarker",
  "ansiMoreColour",
  "ansiLessColour",
  "copyToCustom",
  "ansiInvert",
  "ansiRandom",
];

/** The Custom Colour page's column of buttons, in MUSHclient's order. */
export const CUSTOM_COLUMN: readonly ColourButton[] = [
  "customDefaults",
  "customLighter",
  "customDarker",
  "customMoreColour",
  "customLessColour",
  "customInvert",
  "customRandom",
];

/** A column button's label. */
export function columnLabel(b: ColourButton | ColourFileButton): string {
  return b === "loadColours" || b === "saveColours" ? FILE_BUTTONS[b] : BUTTONS[b].label;
}

// ---------------------------------------------------------------------------
// Colours files

/**
 * The file dialog Load... (open) and Save... (save) show: MUSHclient's
 * title, file type and default extension for a colours file.
 */
export function coloursFileDialog(save: boolean): BrowseSpec {
  return {
    title: "Colour file name",
    save,
    defaultExtension: "mcc",
    filters: [{ label: "MUSHclient colours (*.mcc)", extensions: ["mcc"] }],
  };
}

/**
 * The name the dialog suggests: the world's name and " colours"; for
 * saving without the characters `Save_Set` takes out (`<>"|?:#%;/\`).
 */
export function suggestedColoursName(worldName: string, save: boolean): string {
  const name = `${worldName} colours`;
  return save ? name.replace(/[<>"|?:#%;/\\]/g, "") : name;
}

/**
 * Where the dialog starts, as the path the file chooser is given: the
 * folder the last colours file was chosen in (MUSHclient's dialogs share
 * the folder last browsed), else `firstFolder`, with the suggested name.
 */
export function coloursFileStart(
  lastPath: string | null,
  firstFolder: string,
  worldName: string,
  save: boolean,
): string {
  const at = lastPath === null ? -1 : lastPath.lastIndexOf("\\");
  const folder = lastPath === null || at < 0 ? firstFolder : lastPath.slice(0, at + 1);
  return `${folder}${suggestedColoursName(worldName, save)}`;
}

/** An engine refusal of a colours file shown as MUSHclient shows it: one message box a line. */
export function messageBoxes(message: string): string[] {
  return message.split("\n").filter((m) => m !== "");
}
