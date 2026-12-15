// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The ANSI Colour and Custom Colour pages' rules: each button's effect on
// the colours as MUSHclient's page code has it, its question, the adjusting
// buttons' lists in and out of the engine, the changes sent, the names, the
// swatches' letters and accessible names; and the colour lists of the
// Commands and Scripts pages naming the custom colours.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adjustInput,
  adjustOutput,
  ANSI_COLUMN,
  ANSI_SWITCHES,
  BLANK_NAME,
  BUTTONS,
  type ColourButton,
  colourChanges,
  type ColourSet,
  coloursFileDialog,
  coloursFileStart,
  columnLabel,
  CUSTOM_COLUMN,
  DEFAULT_BOLD,
  DEFAULT_CUSTOM_TEXT,
  DEFAULT_NORMAL,
  messageBoxes,
  nameEdit,
  nameFieldName,
  QUESTIONS,
  suggestedColoursName,
  swatchChange,
  swatchName,
  swatchText,
  swatchTextColour,
} from "./colourpages.ts";
import { configPage, pageFields, withCustomColourNames } from "./configpages.ts";

/** Sixteen distinct colours for each table, so a move shows. */
const SET: ColourSet = {
  normal: [1, 2, 3, 4, 5, 6, 7, 8],
  bold: [11, 12, 13, 14, 15, 16, 17, 18],
  customText: Array.from({ length: 16 }, (_, i) => 100 + i),
  customBack: Array.from({ length: 16 }, (_, i) => 200 + i),
};

const next = (b: ColourButton, random: () => number = () => 0.5) => {
  const e = BUTTONS[b].effect;
  assert.equal(e.kind, "set", b);
  return e.kind === "set" ? e.next(SET, random) : {};
};

test("swap: normal with bold (ANSI), text with background (custom)", () => {
  assert.deepEqual(next("ansiSwap"), { normal: SET.bold, bold: SET.normal });
  assert.deepEqual(next("customSwap"), { customText: SET.customBack, customBack: SET.customText });
});

test("ANSI colours...: MUSHclient's ANSI defaults; Defaults...: its custom colours, backgrounds black", () => {
  assert.deepEqual(next("ansiColours"), { normal: DEFAULT_NORMAL, bold: DEFAULT_BOLD });
  // RGB (128, 0, 0) is red; RGB (192, 192, 192) white; RGB (255, 128, 128) custom 1.
  assert.equal(DEFAULT_NORMAL[1], 0x000080);
  assert.equal(DEFAULT_NORMAL[7], 0xc0c0c0);
  assert.equal(DEFAULT_BOLD[0], 0x808080);
  assert.equal(DEFAULT_CUSTOM_TEXT[0], 0x8080ff);
  assert.equal(DEFAULT_CUSTOM_TEXT[15], 0xff0000);
  assert.deepEqual(next("customDefaults"), {
    customText: DEFAULT_CUSTOM_TEXT,
    customBack: new Array(16).fill(0),
  });
});

test("Copy to custom...: normal into 1 to 8, bold into 9 to 16, black backgrounds; no names", () => {
  const n = next("copyToCustom");
  assert.deepEqual(n, {
    customText: [...SET.normal, ...SET.bold],
    customBack: new Array(16).fill(0),
  });
  assert.equal("normal" in n || "bold" in n, false);
});

test("Random...: every colour of the page's tables random, 24 bits each", () => {
  let k = 0;
  const seq = [0, 0.5, 0.999999999, 0.25];
  const random = () => seq[k++ % seq.length] ?? 0;
  const a = next("ansiRandom", random);
  assert.equal(a.normal?.length, 8);
  assert.equal(a.bold?.length, 8);
  assert.deepEqual(
    [a.normal?.[0], a.bold?.[0], a.normal?.[1], a.bold?.[1]],
    [0, 0x800000, 0xffffff, 0x400000],
  );
  assert.equal("customText" in a, false);
  const c = next("customRandom", () => 1);
  assert.equal(c.customText?.length, 16);
  assert.equal(c.customBack?.length, 16);
  assert.ok(
    c.customText?.every((x) => x === 0xffffff),
    "never past 24 bits",
  );
});

test("the adjusting buttons: AdjustColour's method on MUSHclient's tables", () => {
  const adjusting: [ColourButton, string, string[]][] = [
    ["normalLighter", "lighter", ["normal"]],
    ["normalDarker", "darker", ["normal"]],
    ["boldLighter", "lighter", ["bold"]],
    ["boldDarker", "darker", ["bold"]],
    // OnAllLighter is OnNormalLighter then OnBoldLighter.
    ["ansiLighter", "lighter", ["normal", "bold"]],
    ["ansiDarker", "darker", ["normal", "bold"]],
    ["ansiMoreColour", "moreColour", ["normal", "bold"]],
    ["ansiLessColour", "lessColour", ["normal", "bold"]],
    ["ansiInvert", "invert", ["normal", "bold"]],
    ["customLighter", "lighter", ["customText", "customBack"]],
    ["customDarker", "darker", ["customText", "customBack"]],
    ["customMoreColour", "moreColour", ["customText", "customBack"]],
    ["customLessColour", "lessColour", ["customText", "customBack"]],
    ["customInvert", "invert", ["customText", "customBack"]],
  ];
  for (const [b, method, tables] of adjusting) {
    const e = BUTTONS[b].effect;
    assert.deepEqual(e, { kind: "adjust", method, tables }, b);
    assert.equal(BUTTONS[b].question, null, b);
  }
  // The list sent: the tables' colours in order; the answer put back where each came from.
  const input = adjustInput(SET, ["customText", "customBack"]);
  assert.equal(input.length, 32);
  assert.deepEqual(input.slice(0, 16), SET.customText);
  const out = adjustOutput(
    SET,
    ["normal", "bold"],
    Array.from({ length: 16 }, (_, i) => 900 + i),
  );
  assert.deepEqual(out.normal, [900, 901, 902, 903, 904, 905, 906, 907]);
  assert.deepEqual(out.bold, [908, 909, 910, 911, 912, 913, 914, 915]);
  assert.equal(out.customText, undefined);
});

test("MUSHclient's questions: before ANSI colours..., Random..., Copy to custom... and Defaults... only", () => {
  const asking = (Object.keys(BUTTONS) as ColourButton[]).filter(
    (b) => BUTTONS[b].question !== null,
  );
  assert.deepEqual(asking.sort(), [
    "ansiColours",
    "ansiRandom",
    "copyToCustom",
    "customDefaults",
    "customRandom",
  ]);
  assert.equal(BUTTONS.ansiColours.question, "Reset all colours to the ANSI defaults?");
  assert.equal(BUTTONS.ansiRandom.question, "Make all colours random?");
  assert.equal(BUTTONS.customRandom.question, QUESTIONS.random);
  assert.equal(BUTTONS.copyToCustom.question, "Copy all 16 colours to the custom colours?");
  assert.equal(BUTTONS.customDefaults.question, "Reset all custom colours to MUSHclient defaults?");
});

test("the buttons' words and order, as MUSHclient's pages have them", () => {
  assert.deepEqual(ANSI_COLUMN.map(columnLabel), [
    "ANSI colours...",
    "Load...",
    "Save...",
    "Lighter",
    "Darker",
    "More colour",
    "Less colour",
    "Copy to custom...",
    "Invert",
    "Random...",
  ]);
  assert.deepEqual(
    CUSTOM_COLUMN.map((b) => BUTTONS[b].label),
    ["Defaults...", "Lighter", "Darker", "More colour", "Less colour", "Invert", "Random..."],
  );
  assert.equal(BUTTONS.ansiSwap.label, "<- Swap ->");
  assert.equal(BUTTONS.customSwap.label, "<- Swap ->");
  // The custom colour 16 tick is live; Override with default colours is kept only.
  assert.deepEqual(
    ANSI_SWITCHES.map((f) => [f.key, f.label, f.state]),
    [
      ["custom_16_is_default_colour", "Use Custom Colour 16 as default", "live"],
      ["use_default_colours", "Override with default colours", "stored"],
    ],
  );
});

test("the changes sent: only colours that differ, numbered from 1", () => {
  assert.deepEqual(colourChanges(SET, { normal: [1, 2, 99, 4, 5, 6, 7, 8] }), [
    { table: "normal", which: 3, rgb: 99 },
  ]);
  assert.deepEqual(colourChanges(SET, { customBack: [...SET.customBack] }), []);
  assert.equal(colourChanges(SET, next("ansiSwap")).length, 16);
  assert.equal(colourChanges(SET, next("customSwap")).length, 32);
  assert.deepEqual(swatchChange("customBack", 15, 0x1abcdef), {
    table: "customBack",
    which: 16,
    rgb: 0xabcdef,
  });
});

test("a name: trimmed, and an empty one refused in MUSHclient's words", () => {
  assert.deepEqual(nameEdit("  Danger  "), { name: "Danger" });
  assert.deepEqual(nameEdit("   "), { problem: BLANK_NAME });
  assert.equal(BLANK_NAME, "This field may not be blank");
});

test("the swatches: MUSHclient's letters and text colour; their accessible names", () => {
  assert.equal(swatchText("normal", 0), "B");
  assert.equal(swatchText("normal", 7), "T");
  assert.equal(swatchText("normal", 3), "");
  assert.equal(swatchText("bold", 0), "");
  assert.equal(swatchText("customText", 0), "1");
  assert.equal(swatchText("customBack", 15), "16");
  assert.equal(swatchTextColour(0x000000), "white");
  assert.equal(swatchTextColour(0x7f7f7f), "white");
  assert.equal(swatchTextColour(0x808080), "black");
  assert.equal(swatchName("normal", 0), "Normal Black");
  assert.equal(swatchName("bold", 7), "Bold White");
  assert.equal(swatchName("customText", 0), "Custom colour 1 text");
  assert.equal(swatchName("customBack", 15), "Custom colour 16 background");
  assert.equal(nameFieldName(4), "Custom colour name 5");
});

test("the Commands and Scripts pages' colour lists name the custom colours", () => {
  const names = Array.from({ length: 16 }, (_, i) => `Name${i + 1}`);
  const echo = (id: "commands" | "scripts", key: string) =>
    pageFields(withCustomColourNames(configPage(id), names)).find((f) => f.key === key)?.choices;
  assert.deepEqual(echo("commands", "echo_colour"), ["(no change)", ...names]);
  // MUSHclient's note colour list starts "(default)".
  assert.deepEqual(echo("scripts", "note_text_colour"), ["(default)", ...names]);
  // Before the names are read: a new world's.
  const plain = pageFields(configPage("commands")).find((f) => f.key === "echo_colour")?.choices;
  assert.equal(plain?.[1], "Custom1");
  assert.equal(plain?.[16], "Custom16");
  // A page with no such list, or without sixteen names, is left as it is.
  assert.equal(withCustomColourNames(configPage("output"), names), configPage("output"));
  assert.equal(withCustomColourNames(configPage("commands"), ["x"]), configPage("commands"));
});

test("the colours file dialog: MUSHclient's title, file type and extension, open for Load and save for Save", () => {
  for (const save of [false, true]) {
    assert.deepEqual(coloursFileDialog(save), {
      title: "Colour file name",
      save,
      defaultExtension: "mcc",
      filters: [{ label: "MUSHclient colours (*.mcc)", extensions: ["mcc"] }],
    });
  }
});

test("the suggested name: the world's and ' colours', without Save_Set's forbidden characters for saving", () => {
  assert.equal(suggestedColoursName("Amethyst", true), "Amethyst colours");
  assert.equal(suggestedColoursName('A<b>"c|d?e:f#g%h;i/j\\k', true), "Abcdefghijk colours");
  assert.equal(suggestedColoursName("a:b", false), "a:b colours");
  assert.equal(
    coloursFileStart(null, "C:\\MUSHclient\\worlds\\", "Amethyst", true),
    "C:\\MUSHclient\\worlds\\Amethyst colours",
  );
  assert.equal(
    coloursFileStart("C:\\MUSHclient\\mine\\x.mcc", "C:\\MUSHclient\\worlds\\", "W", false),
    "C:\\MUSHclient\\mine\\W colours",
  );
});

test("a refusal's lines are message boxes, one each", () => {
  assert.deepEqual(messageBoxes("one\ntwo"), ["one", "two"]);
  assert.deepEqual(messageBoxes("Unable to create the requested file"), [
    "Unable to create the requested file",
  ]);
});
