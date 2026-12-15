// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The input line's features in the page's logic: macro keys and commands
// and what each macro type does (nothing at all while the line is masked);
// Paste to World and Send File's settings, question and progress words; the
// Shift+Tab menu's word, list and choice (no menu while masked, and none
// without a word before the caret, where Shift+Tab moves the focus); the
// input font; the state the page keeps; the About box's build license.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PageToEngine } from "../protocol/messages.ts";
import type { ItemFields } from "../protocol/requests.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { chooseItem, menuItems, NO_MATCHES, opensMenu, selectedFunction } from "./functionmenu.ts";
import { CommandHistory } from "./history.ts";
import { InputFontFiles, inputFontFrom, inputStyle } from "./inputfont.ts";
import { InputTools } from "./inputtools.ts";
import {
  MACRO_NAMES,
  macroForCommand,
  macroForKey,
  macroKeyLabel,
  macroKeyNote,
  macrosFrom,
  macroStep,
} from "./macros.ts";
import {
  aboutToSend,
  cannotSend,
  formProblem,
  progressText,
  sendFormFrom,
  sendSettings,
} from "./sendtext.ts";

const b = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const key = (
  code: string,
  mods: Partial<Record<"shift" | "ctrl" | "alt" | "meta", boolean>> = {},
) => ({
  code,
  key: "",
  shift: false,
  ctrl: false,
  alt: false,
  meta: false,
  ...mods,
});

function options(macros: Record<string, [number, string]>): ItemFields {
  const out: Record<string, Uint8Array | number> = {};
  for (const name of MACRO_NAMES) {
    const [type, send] = macros[name] ?? [1, ""];
    out[`macro:${name}`] = b(send);
    out[`macro_type:${name}`] = type;
  }
  return out;
}

const STATE = { masked: false, current: "", noHistory: false, worldName: "Testmud" };

test("macro keys: F1 to F12 with Shift or Ctrl (not Ctrl+F4), Alt with the letters of no menu", () => {
  assert.equal(MACRO_NAMES.length, 69);
  assert.equal(macroForKey(key("F2")), "F2");
  assert.equal(macroForKey(key("F12", { shift: true })), "F12+Shift");
  assert.equal(macroForKey(key("F6", { ctrl: true })), "F6+Ctrl");
  assert.equal(macroForKey(key("F4", { ctrl: true })), null, "Ctrl+F4 closes a window");
  assert.equal(macroForKey(key("F2", { ctrl: true, shift: true })), null);
  assert.equal(macroForKey(key("F2", { alt: true })), null);
  assert.equal(macroForKey(key("F13")), null);
  assert.equal(macroForKey(key("KeyA", { alt: true })), "Alt+A");
  // Alt+F is MUSHclient's File menu, Alt+C its Connection menu: no macros.
  assert.equal(macroForKey(key("KeyF", { alt: true })), null);
  assert.equal(macroForKey(key("KeyC", { alt: true })), null);
  assert.equal(macroForKey(key("KeyA", { alt: true, ctrl: true })), null, "AltGr is not Alt");
  assert.equal(macroForKey(key("KeyA")), null);
  assert.equal(macroForKey(key("F2", { meta: true })), null);
});

test("macro commands: DoCommand's names, the named ones needing the connection", () => {
  assert.deepEqual(macroForCommand("MacroF2"), { name: "F2", needsConnection: false });
  assert.deepEqual(macroForCommand("MacroShiftF6"), { name: "F6+Shift", needsConnection: false });
  assert.deepEqual(macroForCommand("MacroCtrlF1"), { name: "F1+Ctrl", needsConnection: false });
  assert.equal(macroForCommand("MacroCtrlF4"), null);
  assert.deepEqual(macroForCommand("AltZ"), { name: "Alt+Z", needsConnection: false });
  assert.equal(macroForCommand("AltV"), null, "AltV is a command with no macro");
  assert.deepEqual(macroForCommand("North"), { name: "north", needsConnection: true });
  assert.deepEqual(macroForCommand("Quit"), { name: "quit", needsConnection: true });
  assert.equal(macroForCommand("Find"), null);
});

test("what each macro type does: replace (asking about typing), send now, insert; quit asks", () => {
  const macros = macrosFrom(
    options({
      F2: [1, "score"],
      F3: [0, "tell bob "],
      F4: [2, "smile"],
      quit: [1, "QUIT"],
    }),
    "windows-1252",
  );
  const h = new CommandHistory();
  assert.deepEqual(macroStep(macros, "F2", STATE, h), {
    kind: "send",
    text: "score",
    history: true,
  });
  assert.deepEqual(macroStep(macros, "F2", { ...STATE, noHistory: true }, h), {
    kind: "send",
    text: "score",
    history: false,
  });
  assert.deepEqual(macroStep(macros, "F3", STATE, h), {
    kind: "line",
    outcome: { kind: "set", text: "tell bob ", selectAll: false },
  });
  // Typing would be replaced: asked first, as the history keys ask.
  h.typed();
  const asked = macroStep(macros, "F3", { ...STATE, current: "half typed" }, h);
  assert.ok(asked.kind === "line" && asked.outcome.kind === "confirm");
  assert.deepEqual(macroStep(macros, "F4", STATE, h), { kind: "insert", text: "smile" });
  assert.deepEqual(macroStep(macros, "quit", STATE, h), {
    kind: "ask",
    question: "Quit from Testmud?",
    text: "QUIT",
  });
  // An empty macro does nothing, so the key is left to the browser.
  assert.deepEqual(macroStep(macros, "F5", STATE, h), { kind: "none" });
});

test("while the line is masked for a password no macro does anything, of any type", () => {
  const macros = macrosFrom(
    options({ F2: [1, "score"], F3: [0, "tell bob "], F4: [2, "smile"], quit: [1, "QUIT"] }),
    "windows-1252",
  );
  const h = new CommandHistory();
  h.masked = true;
  for (const name of ["F2", "F3", "F4", "quit"]) {
    assert.deepEqual(macroStep(macros, name, { ...STATE, masked: true, current: "pw" }, h), {
      kind: "none",
    });
  }
});

test("the macros list: keys named as people write them, and the keys a browser may reserve", () => {
  assert.equal(macroKeyLabel("F2+Shift"), "Shift+F2");
  assert.equal(macroKeyLabel("Alt+A"), "Alt+A");
  assert.equal(macroKeyLabel("north"), "north (command)");
  assert.match(macroKeyNote("F11") ?? "", /full screen/);
  assert.equal(macroKeyNote("F5"), null, "a page can take F5 from the browser");
  assert.match(macroKeyNote("Alt+S") ?? "", /Firefox/);
  assert.deepEqual(macrosFrom(null, "windows-1252"), []);
});

test("paste and send-file settings: the world's options for each, MUSHclient's defaults otherwise", () => {
  const o: ItemFields = {
    paste_preamble: b("@pre"),
    paste_line_preamble: b("> "),
    paste_delay: 250,
    paste_delay_per_lines: 5,
    paste_echo: 1,
    confirm_on_paste: 0,
    send_to_world_file_postamble: b("@post"),
    send_file_commented_softcode: 1,
  };
  const paste = sendFormFrom(o, "paste", "windows-1252");
  assert.equal(paste.confirm, false);
  assert.deepEqual(
    [paste.form.preamble, paste.form.linePreamble, paste.form.delay, paste.form.perLines],
    ["@pre", "> ", 250, 5],
  );
  assert.equal(paste.form.echo, true);
  const file = sendFormFrom(o, "file", "windows-1252");
  assert.equal(file.confirm, true, "confirm_on_send is on by default");
  assert.equal(file.form.postamble, "@post");
  assert.equal(file.form.commentedSoftcode, true);
  assert.equal(file.form.perLines, 1);
  const settings = sendSettings(paste.form, "windows-1252");
  assert.deepEqual([...settings.preamble], [...b("@pre")]);
});

test("the question, the checks, and the progress in words", () => {
  assert.equal(
    aboutToSend(b("a\r\nbb\n"), "Testmud"),
    "About to send: 6 characters, 2 lines to Testmud.",
  );
  assert.equal(aboutToSend(b("x"), "W"), "About to send: 1 character, 1 line to W.");
  const form = sendFormFrom(null, "paste", "utf-8").form;
  assert.equal(formProblem(form), null);
  assert.match(formProblem({ ...form, delay: 10001 }) ?? "", /0 to 10000/);
  assert.match(formProblem({ ...form, perLines: 0 }) ?? "", /1 to 100000/);
  assert.equal(cannotSend({ connected: true, masked: false }), null);
  assert.match(cannotSend({ connected: false, masked: false }) ?? "", /not connected/);
  assert.match(cannotSend({ connected: true, masked: true }) ?? "", /not to be shown/);
  const p = { effect: "sendProgress", source: "paste", sent: 10, total: 20, reason: null } as const;
  assert.equal(progressText({ ...p, state: "sending" }), "Pasting to the world: 10 of 20 lines…");
  assert.equal(
    progressText({ ...p, state: "cancelled" }),
    "Pasting to the world: cancelled after 10 of 20 lines.",
  );
  assert.match(
    progressText({ ...p, source: "file", state: "stopped", reason: "The world closed." }),
    /^Sending the file to the world: stopped after 10 of 20 lines\. The world closed\.$/,
  );
});

test("the Shift+Tab menu's word: around the caret, or a selection; world. taken out", () => {
  assert.deepEqual(selectedFunction("/world.no", 9, 9), { word: "no", start: 1, end: 9 });
  assert.deepEqual(selectedFunction("Note (x)", 2, 2), { word: "note", start: 0, end: 4 });
  assert.equal(selectedFunction("say  ", 5, 5), null);
  assert.deepEqual(selectedFunction(" ColourNote ", 0, 12), {
    word: "colournote",
    start: 1,
    end: 11,
  });
  assert.equal(selectedFunction("a.b", 0, 3), null, "a selection must be letters and digits");
  // Shift+Tab opens it only with a word character just before the caret.
  assert.equal(opensMenu("say ", 4, 4, false), null);
  assert.equal(opensMenu("", 0, 0, false), null);
  assert.equal(opensMenu("note", 0, 0, false), null, "at the start: the focus moves");
  assert.deepEqual(opensMenu("note", 4, 4, false), { word: "note", start: 0, end: 4 });
  assert.equal(opensMenu("note", 4, 4, true), null, "never while masked");
});

test("the Shift+Tab menu's list: filtered by the word, sorted, with argument lists; choosing one", () => {
  const offered = {
    functions: [
      { name: "Note", args: "( Message )" },
      { name: "NoteColour", args: "( )" },
      { name: "Send", args: "( Message )" },
    ],
    lua: { functions: ["next", "notify_me"], tables: ["sendto.notepad"] },
    extra: [b("notes.mine")],
  };
  const items = menuItems(offered, "no", "windows-1252");
  assert.deepEqual(
    items.map((i) => i.name),
    ["Note", "NoteColour", "notes.mine", "notify_me"],
  );
  assert.deepEqual(menuItems(offered, "zz", "windows-1252"), []);
  assert.equal(NO_MATCHES, "(no matches)");
  assert.deepEqual(
    menuItems({ ...offered, lua: null }, "n", "windows-1252").map((i) => i.name),
    ["Note", "NoteColour", "notes.mine"],
  );
  const word = selectedFunction("/world.no", 9, 9)!;
  assert.deepEqual(chooseItem("/world.no", word, items[0]!), {
    value: "/Note ( Message )",
    caret: 7,
  });
  // A bracket already there: no argument list.
  const w2 = selectedFunction("/no(1)", 3, 3)!;
  assert.deepEqual(chooseItem("/no(1)", w2, items[0]!), { value: "/Note(1)", caret: 5 });
  // A Lua function gets "( )"; a name scripts added gets nothing.
  const lua = menuItems(offered, "notify", "windows-1252")[0]!;
  assert.deepEqual(chooseItem("notify", { word: "notify", start: 0, end: 6 }, lua), {
    value: "notify_me ( )",
    caret: 11,
  });
  const extra = menuItems(offered, "notes", "windows-1252")[0]!;
  assert.deepEqual(chooseItem("notes", { word: "notes", start: 0, end: 5 }, extra), {
    value: "notes.mine",
    caret: 10,
  });
});

test("the input font: the world's, drawn at its size; its file asked once, its answer logged", () => {
  const f = inputFontFrom({
    effect: "inputFont",
    name: b("Dina "),
    points: 10,
    weight: 700,
    italic: true,
  });
  assert.deepEqual(f, { name: "Dina", points: 10, weight: 700, italic: true });
  assert.deepEqual(inputStyle(f, "monospace"), {
    family: '"Dina", monospace',
    sizePx: 13,
    weight: "700",
    style: "italic",
  });
  assert.equal(inputStyle({ ...f, name: "" }, "monospace"), null);
  const files = new InputFontFiles();
  assert.deepEqual(files.wants(f, true), []);
  assert.deepEqual(files.wants(f, false), [{ bold: true, italic: false }]);
  assert.deepEqual(files.wants(f, false), [], "asked once");
  const step = files.received(
    {
      version: 1,
      kind: "fontFile",
      family: b("Dina"),
      bold: true,
      italic: false,
      answer: {
        kind: "file",
        path: b("C:\\Windows\\Fonts\\dina.ttf"),
        data: b("x"),
        format: "truetype",
      },
    },
    f,
  );
  assert.equal(step.register?.family, "Dina");
  assert.match(step.log ?? "", /input font "Dina".*dina\.ttf/);
  assert.equal(files.take().length, 1);
  const other = files.received(
    {
      version: 1,
      kind: "fontFile",
      family: b("Other"),
      bold: false,
      italic: false,
      answer: { kind: "none" },
    },
    f,
  );
  assert.deepEqual(
    other,
    { register: null, log: null },
    "another font's answer is not the input's",
  );
});

test("the page's state: sending, Cancel and the packet switch post their messages; a closed world resets them", () => {
  const posted: PageToEngine[] = [];
  const t = new InputTools((m) => posted.push(m));
  t.send("paste", b("one\ntwo"), sendSettings(sendFormFrom(null, "paste", "utf-8").form, "utf-8"));
  assert.ok(t.sending);
  t.cancel();
  t.setDebugPackets(true);
  assert.deepEqual(
    posted.map((m) =>
      m.kind === "sendToWorld"
        ? `send ${m.action.op}`
        : m.kind === "debugPackets"
          ? `debug ${m.on}`
          : m.kind,
    ),
    ["send start", "send cancel", "debug true"],
  );
  t.onEffect({
    effect: "sendProgress",
    source: "paste",
    state: "done",
    sent: 2,
    total: 2,
    reason: null,
  });
  assert.equal(t.sending, false);
  t.onEffect({ effect: "inputFont", name: b("Dina"), points: 10, weight: 0, italic: false });
  t.worldChanged();
  assert.deepEqual([t.inputFont, t.debugPackets], [null, false]);
});

test("a send-now macro from the page: origin macro, into the history unless asked not; nothing while echo is off", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.sendMacro("score", true);
  core.sendMacro("inventory", false);
  const sent = env
    .take()
    .flatMap((m) =>
      m.kind === "command" ? [[String.fromCharCode(...m.text), m.origin, m.secret ?? false]] : [],
    );
  assert.deepEqual(sent, [
    ["score", "macro", false],
    ["inventory", "macro", false],
  ]);
  assert.deepEqual(core.history.entries, ["score"]);
  core.onEffect({ effect: "noEcho", on: true });
  env.take();
  core.sendMacro("score", true);
  assert.deepEqual(
    env.take().filter((m) => m.kind === "command"),
    [],
  );
  // The input tools' effects reach their state.
  core.onEffect({ effect: "inputFont", name: b("Dina"), points: 9, weight: 0, italic: false });
  assert.equal(core.inputTools.inputFont?.name, "Dina");
  core.onEffect({
    effect: "sendProgress",
    source: "file",
    state: "sending",
    sent: 1,
    total: 3,
    reason: null,
  });
  assert.ok(core.inputTools.sending);
});
