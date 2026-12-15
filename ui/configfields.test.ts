// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The configuration pages' field model without the DOM: each kind read from
// the engine's options, and the player's edits turned into only the options
// that changed, checked first, with text as bytes in the world's encoding.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ConfigField,
  fieldChanges,
  fieldName,
  type FontValue,
  missingOptions,
  readField,
} from "./configfields.ts";
import { asciiBytes, decodeBytes } from "./text.ts";

const t = asciiBytes;

const live = (f: Omit<ConfigField, "state">): ConfigField => ({ ...f, state: "live" });

const WRAP = live({
  key: "wrap_column",
  options: ["wrap_column"],
  label: "",
  group: "",
  kind: "number",
  min: 20,
  max: 500,
  accessibleName: "Wrap column",
});
const ECHO = live({
  key: "display_my_input",
  options: ["display_my_input"],
  label: "Echo My Input In:",
  group: "Output Window",
  kind: "flag",
});
const PREFIX = live({
  key: "speed_walk_prefix",
  options: ["speed_walk_prefix"],
  label: "",
  group: "",
  kind: "text",
  accessibleName: "Speed walk prefix",
});
const CONNECT_TEXT = live({
  key: "connect_text",
  options: ["connect_text"],
  label: "Connect Text. (Sent after connected):",
  group: "",
  kind: "multiline",
});
const STACK = live({
  key: "command_stack_character",
  options: ["command_stack_character"],
  label: "",
  group: "",
  kind: "text",
  maxLength: 1,
  accessibleName: "Command stack character",
});
const HANDLER = live({
  key: "on_world_open",
  options: ["on_world_open"],
  label: "Open:",
  group: "World Events",
  kind: "text",
  trim: true,
});
const LINK = live({
  key: "hyperlink_colour",
  options: ["hyperlink_colour"],
  label: "Custom link colour:",
  group: "Hyperlinks",
  kind: "colour",
});
const ECHO_COLOUR = live({
  key: "echo_colour",
  options: ["echo_colour"],
  label: "",
  group: "",
  kind: "choice",
  choices: ["(no change)", ...Array.from({ length: 16 }, (_, i) => `Custom${i + 1}`)],
  accessibleName: "Echo colour",
});
const NOTE_COLOUR = live({
  key: "note_text_colour",
  options: ["note_text_colour"],
  label: "Note Colour:",
  group: "",
  kind: "choice",
  choices: ["(no change)", ...Array.from({ length: 16 }, (_, i) => `Custom${i + 1}`)],
  choiceValues: [65535, ...Array.from({ length: 16 }, (_, i) => i)],
  otherChoice: 0,
});
const INPUT_FONT = live({
  key: "input_font_name",
  options: [
    "input_font_name",
    "input_font_height",
    "input_font_weight",
    "input_font_italic",
    "input_font_charset",
  ],
  label: "Change Font...",
  group: "Font",
  kind: "font",
  font: {
    name: "input_font_name",
    height: "input_font_height",
    weight: "input_font_weight",
    italic: "input_font_italic",
    charset: "input_font_charset",
  },
});
const STORED: ConfigField = {
  key: "line_information",
  options: ["line_information"],
  label: "Show Line Information",
  group: "",
  kind: "flag",
  state: "stored",
};
const FIXED_CONNECT: ConfigField = {
  key: "connect_method",
  options: ["connect_method"],
  label: "Connect:",
  group: "",
  kind: "choice",
  choices: ["No auto-connect", "MUSH", "Diku", "MXP"],
  state: "fixed",
  fixedValue: 0,
};
const FIXED_SITE: ConfigField = {
  key: "site",
  options: ["site"],
  label: "TCP/IP Address:",
  group: "",
  kind: "text",
  state: "fixed",
};

const ALL = [
  WRAP,
  ECHO,
  PREFIX,
  CONNECT_TEXT,
  STACK,
  HANDLER,
  LINK,
  ECHO_COLOUR,
  NOTE_COLOUR,
  INPUT_FONT,
  STORED,
  FIXED_CONNECT,
  FIXED_SITE,
];

const current = {
  wrap_column: 80,
  display_my_input: 1,
  speed_walk_prefix: t("#"),
  connect_text: t("connect %name%\r\nlook"),
  command_stack_character: t(";"),
  on_world_open: t("OnOpen"),
  hyperlink_colour: 0xff8000, // 0x00BBGGRR: red 0x00, green 0x80, blue 0xff
  echo_colour: 3,
  note_text_colour: 65535,
  input_font_name: t("FixedSys"),
  input_font_height: 12,
  input_font_weight: 400,
  input_font_italic: 0,
  input_font_charset: 1,
  line_information: 1,
  connect_method: 2,
  site: t("mud.example"),
};

const read = (f: ConfigField, options: Record<string, unknown> = current) => {
  const r = readField(options as typeof current, f, "windows-1252");
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
};

test("each kind reads as the form shows it", () => {
  assert.equal(read(WRAP), "80");
  assert.equal(read(ECHO), true);
  assert.equal(read(PREFIX), "#");
  assert.equal(read(CONNECT_TEXT), "connect %name%\r\nlook");
  assert.equal(read(LINK), "#0080ff");
  assert.equal(read(ECHO_COLOUR), 3);
  assert.deepEqual(read(INPUT_FONT), {
    name: "FixedSys",
    height: "12",
    weight: "400",
    italic: false,
    charset: "1",
  });
  assert.equal(read(STORED), true);
  assert.equal(read(FIXED_SITE), "mud.example");
});

test("a choice whose option holds other values maps them, and shows unknown ones as its other choice", () => {
  assert.equal(read(NOTE_COLOUR), 0);
  assert.equal(read(NOTE_COLOUR, { ...current, note_text_colour: 0 }), 1);
  assert.equal(read(NOTE_COLOUR, { ...current, note_text_colour: 15 }), 16);
  assert.equal(read(NOTE_COLOUR, { ...current, note_text_colour: 200 }), 0);
  const r = readField({ ...current, echo_colour: 17 }, ECHO_COLOUR, "utf-8");
  assert.ok(
    !r.ok && /Echo colour: the engine gave 17, which is none of its choices/.test(r.problem),
  );
});

test("a fixed field with its own value shows that value, whatever the engine holds", () => {
  assert.equal(read(FIXED_CONNECT), 0);
  assert.equal(read(FIXED_CONNECT, {}), 0);
});

test("an option the engine did not give, or gave as the wrong kind, is an error to show", () => {
  const r = readField({}, WRAP, "utf-8");
  assert.ok(!r.ok);
  assert.equal(r.problem, "Wrap column: the engine did not give the option wrap_column.");
  assert.deepEqual(missingOptions({ ...current, speed_walk_prefix: 3 }, PREFIX), [
    "speed_walk_prefix",
  ]);
  assert.deepEqual(missingOptions({ ...current, wrap_column: t("80") }, WRAP), ["wrap_column"]);
  const { input_font_charset: _gone, ...noCharset } = current;
  assert.deepEqual(missingOptions(noCharset, INPUT_FONT), ["input_font_charset"]);
  assert.deepEqual(missingOptions(current, FIXED_CONNECT), []);
});

test("text is read in the world's encoding", () => {
  const options = { ...current, speed_walk_prefix: new Uint8Array([0xc3, 0xa9]) };
  assert.equal(read(PREFIX, options), "Ã©");
  const r = readField(options, PREFIX, "utf-8");
  assert.ok(r.ok && r.value === "é");
});

test("only what changed is sent: flags as 0 or 1, numbers, colours, choices", () => {
  const edits = {
    wrap_column: " 100 ",
    display_my_input: true,
    hyperlink_colour: "#0080ff",
    echo_colour: 4,
    speed_walk_prefix: "#",
  };
  assert.deepEqual(fieldChanges(ALL, current, edits, "utf-8"), {
    changes: { wrap_column: 100, echo_colour: 4 },
  });
  assert.deepEqual(
    fieldChanges(ALL, current, { display_my_input: false, hyperlink_colour: "#FF0000" }, "utf-8"),
    { changes: { display_my_input: 0, hyperlink_colour: 0x0000ff } },
  );
  assert.deepEqual(fieldChanges(ALL, current, {}, "utf-8"), { changes: {} });
});

test("a choice standing for other values sends the option's value", () => {
  assert.deepEqual(fieldChanges([NOTE_COLOUR], current, { note_text_colour: 3 }, "utf-8"), {
    changes: { note_text_colour: 2 },
  });
  assert.deepEqual(
    fieldChanges([NOTE_COLOUR], { note_text_colour: 5 }, { note_text_colour: 0 }, "utf-8"),
    { changes: { note_text_colour: 65535 } },
  );
  // A value no choice stands for is kept while the choice it shows as stays chosen.
  assert.deepEqual(
    fieldChanges([NOTE_COLOUR], { note_text_colour: 200 }, { note_text_colour: 0 }, "utf-8"),
    { changes: {} },
  );
});

test("stored and fixed fields are never sent", () => {
  const r = fieldChanges(
    ALL,
    current,
    { line_information: false, connect_method: 1, site: "elsewhere.example" },
    "utf-8",
  );
  assert.deepEqual(r, { changes: {} });
});

test("text crosses as bytes in UTF-8 and in Windows-1252", () => {
  const utf8 = fieldChanges([PREFIX], current, { speed_walk_prefix: "é" }, "utf-8");
  assert.ok("changes" in utf8);
  assert.deepEqual(utf8.changes["speed_walk_prefix"], new Uint8Array([0xc3, 0xa9]));
  const cp = fieldChanges([PREFIX], current, { speed_walk_prefix: "é€" }, "windows-1252");
  assert.ok("changes" in cp);
  const bytes = cp.changes["speed_walk_prefix"];
  assert.deepEqual(bytes, new Uint8Array([0xe9, 0x80]));
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(decodeBytes(bytes, "windows-1252"), "é€");
  // A character Windows-1252 cannot hold is written as "?", as Windows writes it.
  const lost = fieldChanges([PREFIX], current, { speed_walk_prefix: "→" }, "windows-1252");
  assert.ok("changes" in lost);
  assert.deepEqual(lost.changes["speed_walk_prefix"], t("?"));
  // Round trip: what was read and not changed is not sent back.
  const shown = readField({ speed_walk_prefix: new Uint8Array([0xff, 0xfe]) }, PREFIX, "utf-8");
  assert.ok(shown.ok);
  assert.deepEqual(
    fieldChanges(
      [PREFIX],
      { speed_walk_prefix: new Uint8Array([0xff, 0xfe]) },
      {
        speed_walk_prefix: shown.value,
      },
      "utf-8",
    ),
    { changes: {} },
  );
});

test("multi-line text keeps its line breaks; one-line text refuses them", () => {
  const r = fieldChanges([CONNECT_TEXT], current, { connect_text: "a\r\nb" }, "utf-8");
  assert.ok("changes" in r);
  assert.deepEqual(r.changes["connect_text"], t("a\r\nb"));
  assert.deepEqual(fieldChanges([PREFIX], current, { speed_walk_prefix: "a\nb" }, "utf-8"), {
    problem: "Speed walk prefix: give one line, with no line breaks.",
  });
});

test("text MUSHclient trims is trimmed, and its length limit is kept", () => {
  assert.deepEqual(fieldChanges([HANDLER], current, { on_world_open: "  OnOpen " }, "utf-8"), {
    changes: {},
  });
  const r = fieldChanges([HANDLER], current, { on_world_open: " Start " }, "utf-8");
  assert.ok("changes" in r);
  assert.deepEqual(r.changes["on_world_open"], t("Start"));
  assert.deepEqual(fieldChanges([STACK], current, { command_stack_character: ";;" }, "utf-8"), {
    problem: "Command stack character: give at most one character.",
  });
  // One character that is two bytes in UTF-8 is too long for a one-byte option.
  assert.ok("problem" in fieldChanges([STACK], current, { command_stack_character: "é" }, "utf-8"));
});

test("a number outside MUSHclient's range, or not whole, is refused with a plain sentence", () => {
  for (const v of ["19", "501", "80.5", "", "wide", "1e2"]) {
    assert.deepEqual(
      fieldChanges([WRAP], current, { wrap_column: v }, "utf-8"),
      {
        problem: "Wrap column: give a whole number from 20 to 500.",
      },
      v,
    );
  }
});

test("a value of the wrong kind is refused with a plain sentence", () => {
  const cases: [ConfigField, Record<string, unknown>, string][] = [
    [ECHO, { display_my_input: "yes" }, "Echo My Input In: give on or off."],
    [WRAP, { wrap_column: 100 }, "Wrap column: give a whole number from 20 to 500."],
    [PREFIX, { speed_walk_prefix: 3 }, "Speed walk prefix: give text."],
    [ECHO_COLOUR, { echo_colour: 17 }, "Echo colour: choose one of the 17 choices."],
    [ECHO_COLOUR, { echo_colour: "2" }, "Echo colour: choose one of the 17 choices."],
    [LINK, { hyperlink_colour: "blue" }, "Custom link colour: give a colour as #rrggbb."],
    [INPUT_FONT, { input_font_name: "Courier" }, "Change Font: give a font."],
  ];
  for (const [f, edits, problem] of cases) {
    assert.deepEqual(
      fieldChanges([f], current, edits as Record<string, never>, "utf-8"),
      { problem },
      f.key,
    );
  }
});

test("a font sends only the parts that changed, each checked", () => {
  const base: FontValue = {
    name: "FixedSys",
    height: "12",
    weight: "400",
    italic: false,
    charset: "1",
  };
  assert.deepEqual(
    fieldChanges(
      [INPUT_FONT],
      current,
      {
        input_font_name: { ...base, name: " Dina ", italic: true },
      },
      "utf-8",
    ),
    { changes: { input_font_name: t("Dina"), input_font_italic: 1 } },
  );
  assert.deepEqual(
    fieldChanges([INPUT_FONT], current, { input_font_name: { ...base, height: "0" } }, "utf-8"),
    { problem: "Change Font: give a size from 1 to 1000 points." },
  );
  assert.deepEqual(
    fieldChanges([INPUT_FONT], current, { input_font_name: { ...base, name: "" } }, "utf-8"),
    { problem: "Change Font: give the font's name." },
  );
});

test("a field's name in sentences: its own name, else its label without the colon or dots", () => {
  assert.equal(fieldName(WRAP), "Wrap column");
  assert.equal(fieldName(HANDLER), "Open");
  assert.equal(fieldName(INPUT_FONT), "Change Font");
});
