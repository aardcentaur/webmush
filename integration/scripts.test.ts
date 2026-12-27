// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What scripts ask of the page and change on it, tested with the page and the
// engine together. This covers dialogs that wait for the player, the stop
// control, keys bound by scripts, the clipboard, titles, the info bar, what
// scripts can read about the page, and notepads.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { FilterAsk } from "../protocol/ask.ts";
import type { PageState } from "../protocol/startup.ts";
import { menuAnswer, msgboxAnswer, textAnswer } from "../ui/dialogs.ts";
import { filterChanged, filterChoice } from "../ui/filterpicker.ts";
import { infoBarView } from "../ui/infobar.ts";
import type { NotepadEvent } from "../ui/notepads.ts";
import { decodeBytes } from "../ui/text.ts";
import { PAGE, pluginFile, type Together, together, worldFile } from "./harness.ts";

const PLUGIN_ID = "a1b2c3d4e5f6a1b2c3d4e5f6";

/** A world that runs anything typed after "/" as Lua. `rest` goes inside `<muclient>`. */
const scriptedWorld = (rest = ""): string => worldFile({ attributes: 'script_prefix="/"', rest });

/** The files for a world that loads one plugin, which has `items` and `script`. */
function withPlugin(o: { items?: string; script?: string }): Record<string, string> {
  return {
    "worlds\\Example.mcl": scriptedWorld('<include name="example.xml" plugin="y" />'),
    "worlds\\plugins\\example.xml": pluginFile({ id: PLUGIN_ID, name: "Example_Plugin", ...o }),
  };
}

/** An alias that runs `script` when the player types `match`. */
const alias = (match: string, script: string): string =>
  `<aliases>
<alias name="${match}" enabled="y" match="${match}" send_to="12" sequence="100"><send>${script}</send></alias>
</aliases>`;

/** How each of the engine's waits ended, in order. */
const waitsEnded = (t: Together): string[] => t.engineSent("resumed").map((m) => m.status);

/** A WAVE file of eight silent 8-bit mono samples. */
function wave(): string {
  const u32 = (n: number): string =>
    String.fromCharCode(n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24);
  const u16 = (n: number): string => String.fromCharCode(n & 255, (n >> 8) & 255);
  const fmt = `fmt ${u32(16)}${u16(1)}${u16(1)}${u32(8000)}${u32(8000)}${u16(1)}${u16(8)}`;
  const data = `data${u32(8)}${"\x80".repeat(8)}`;
  return `RIFF${u32(4 + fmt.length + data.length)}WAVE${fmt}${data}`;
}

/** A 1 by 1 PNG, one opaque red pixel. */
const RED_PNG = atob(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
);

/**
 * Stands in for a notepad's text box on the page. Before the player types, it
 * draws any changes that are waiting, as a frame would.
 */
class TextBox {
  value = "";
  readonly #t: Together;
  readonly #id: number;

  constructor(t: Together, id: number) {
    this.#t = t;
    this.#id = id;
    t.core.notepads.attach(id, () => this.value);
  }

  /** Draws any changes that are waiting. */
  draw(): void {
    const work = this.#t.core.notepads.takeWork(this.#id);
    if (work?.kind === "set") this.value = work.value;
    else if (work?.kind === "append") this.value += work.text;
  }

  /** The player edits the text. `edit` takes the old text and returns the new. */
  type(edit: (value: string) => string): void {
    this.draw();
    this.value = edit(this.value);
    this.#t.core.notepads.typed(this.#id);
  }
}

/** The id of the notepad the page shows under `title`. */
function padId(t: Together, title: string): number {
  const pad = t.core.notepads.pads.find((p) => p.title === title);
  assert.ok(pad !== undefined, `no notepad titled ${title}`);
  return pad.id;
}

test("a script's input box pauses the page until the player answers", async () => {
  const t = await together({
    files: withPlugin({
      items: alias(
        "setname",
        `Note ("Name set to " .. tostring (utils.inputbox ("Your character's name?", "Example plugin", "")))`,
      ),
    }),
  });
  await t.open();
  await t.connect();
  let asked = 0;
  t.player = (ask, h) => {
    asked++;
    assert.equal(ask.request.type, "inputbox");
    assert.equal(ask.from.plugin?.id, PLUGIN_ID);
    assert.equal(h.core.view.paused, ask.id);
    h.core.answerDialog(textAnswer("Bilbo", h.core.view.encoding));
    assert.equal(h.core.view.dialog, null, "the dialog closes once answered");
    assert.equal(h.core.view.paused, ask.id, "still paused until the engine resumes");
  };
  await t.type("setname");
  assert.equal(asked, 1);
  assert.equal(t.core.view.paused, null);
  assert.deepEqual(waitsEnded(t), ["answered"]);
  assert.equal(t.lines().at(-1), "Name set to Bilbo");
});

test("a script gets nil when the player dismisses its list box", async () => {
  const t = await together({
    files: withPlugin({
      items: alias(
        "pick",
        `local key = utils.listbox ("Pick a color", "Example plugin", { r = "red", [2] = "green" }, 2)
Note (key == nil and "Nothing picked" or "Picked " .. tostring (key))`,
      ),
    }),
  });
  await t.open();
  await t.connect();
  const asked: string[] = [];
  t.player = (ask, h) => {
    const r = ask.request;
    asked.push(r.type);
    assert.ok(r.type === "listbox");
    assert.deepEqual(r.choices.map((c) => decodeBytes(c.value, "windows-1252")).sort(), [
      "green",
      "red",
    ]);
    h.core.answerDialog({ status: "cancelled" });
  };
  await t.type("pick");
  assert.deepEqual(asked, ["listbox"]);
  assert.deepEqual(waitsEnded(t), ["cancelled"]);
  assert.equal(t.core.view.paused, null);
  assert.equal(t.lines().at(-1), "Nothing picked");
});

test("stopping a script that is waiting on a message box closes the box and disables its alias", async () => {
  const t = await together({
    files: withPlugin({
      items: `<aliases>
<alias name="confirm" enabled="y" match="confirm" script="on_confirm" sequence="100" />
</aliases>`,
      script: `function on_confirm ()
  utils.msgbox ("Really?", "Example plugin", "yesno", "?")
  Note ("after the box")
end`,
    }),
  });
  await t.open();
  await t.connect();
  const asked: string[] = [];
  t.player = (ask, h) => {
    asked.push(ask.request.type);
    h.core.stop(true);
    assert.equal(h.core.view.dialog, null, "stopping closes the dialog");
    assert.equal(h.core.view.paused, ask.id);
  };
  await t.type("confirm");
  assert.deepEqual(asked, ["msgbox"]);
  assert.deepEqual(waitsEnded(t), ["stopped"]);
  assert.equal(t.core.view.paused, null);
  assert.deepEqual(
    t.core.view.notices.map((n) => n.text),
    [
      "Stopped plugin “Example_Plugin”, alias “confirm”.",
      "Disabled plugin “Example_Plugin”, alias “confirm” because it was stopped.",
    ],
  );
  assert.ok(!t.lines().includes("after the box"), "the script did not go on");
  // The alias is off, so the same words now go to the MUD.
  await t.type("confirm");
  assert.match(t.sentToMud(), /confirm\r\n$/);
});

test("a filter picker runs the script's own filter each time the player types in it", async () => {
  const t = await together({
    files: withPlugin({
      items: alias(
        "wield",
        `utils.menufontsize (14)
local function keep (filter, key, value)
  return string.find (value:lower (), filter, 1, true) ~= nil
end
local key = utils.filterpicker ({ s = "Sword", [2] = "axe", l = "Longsword" }, "Choose a weapon", "", false, keep)
Note ("Wielding " .. tostring (key))`,
      ),
    }),
  });
  await t.open();
  const rounds: FilterAsk[] = [];
  const indexOf = (r: FilterAsk, value: string): number =>
    r.choices.findIndex((c) => decodeBytes(c.value, "windows-1252") === value);
  t.player = (ask, h) => {
    const r = ask.request;
    assert.ok(r.type === "filter");
    rounds.push(r);
    if (r.round === 0) {
      assert.equal(h.core.view.menuFontSize, 14);
      h.core.answerDialog(filterChanged("sw", h.core.view.encoding));
    } else h.core.answerDialog(filterChoice(indexOf(r, "Longsword")));
  };
  await t.type("wield");
  assert.equal(rounds.length, 2);
  const [first, second] = rounds as [FilterAsk, FilterAsk];
  assert.equal(decodeBytes(first.title, "windows-1252"), "Choose a weapon");
  assert.equal(first.round, 0);
  assert.deepEqual([...(first.shown ?? [])].sort(), [0, 1, 2]);
  assert.equal(second.round, 1);
  assert.equal(decodeBytes(second.filter, "windows-1252"), "sw");
  assert.deepEqual(
    [...(second.shown ?? [])].sort(),
    [indexOf(second, "Sword"), indexOf(second, "Longsword")].sort(),
  );
  assert.deepEqual(waitsEnded(t), ["answered", "answered"]);
  assert.equal(t.core.view.dialog, null);
  assert.equal(t.lines().at(-1), "Wielding l");
});

test("scripts can color the output and the page, flash and raise the window, move a toolbar and show a menu by the input line", async () => {
  const t = await together({
    files: {
      "worlds\\Example.mcl": scriptedWorld(
        alias("pick", `Note ("Chose " .. Menu ("west|east|north|east", "nor"))`),
      ),
    },
  });
  await t.open();
  const windows = (): string[] => t.env.controlled.filter((c) => c.startsWith("window "));
  const before = windows().length;
  await t.type("/SetBackgroundColour (0x332211)");
  await t.type("/SetFrameBackgroundColour (0x404040)");
  await t.type("/FlashIcon ()");
  await t.type("/ActivateClient ()");
  await t.type("/SetToolBarPosition (4, false, 2, 0, 0)");
  assert.deepEqual(windows().slice(before), [
    'window {"op":"outputBackground","colour":3351057}',
    'window {"op":"frameBackground","colour":4210752}',
    'window {"op":"flash"}',
    'window {"op":"activate"}',
    'window {"op":"toolbar","which":4,"float":false,"side":2,"top":0,"left":0}',
  ]);
  let asked = 0;
  t.player = (ask, h) => {
    asked++;
    const r = ask.request;
    assert.ok(r.type === "menu");
    assert.equal(ask.from.plugin, null);
    assert.equal(r.place, "input");
    assert.equal(r.selected, 2);
    assert.deepEqual(
      r.entries.map((e) => (e.type === "item" ? decodeBytes(e.label, "windows-1252") : e.type)),
      ["east", "north", "west"],
    );
    h.core.answerDialog(menuAnswer(2));
  };
  await t.type("pick");
  assert.equal(asked, 1);
  assert.deepEqual(waitsEnded(t), ["answered"]);
  assert.equal(t.lines().at(-1), "Chose north");
});

test("a plugin's keys run its scripts from when the world opens until it closes", async () => {
  const t = await together({
    files: withPlugin({
      script: `Accelerator ("F9", "say hello")
AcceleratorTo ("Ctrl+F5", "Note ('pressed') SetClipboard ('copied ', 42)", 12)`,
    }),
  });
  await t.open();
  assert.deepEqual(
    t.core.view.accelerators.map((a) => [a.key, a.plugin]),
    [
      ["F9", PLUGIN_ID],
      ["Ctrl+F5", PLUGIN_ID],
    ],
  );
  assert.equal(t.core.pressAccelerator("Ctrl+F6"), false, "a key no script bound is left alone");
  assert.equal(t.core.pressAccelerator("Ctrl+F5"), true);
  await t.settle();
  assert.equal(t.lines().at(-1), "pressed");
  assert.deepEqual(t.env.clipboard, ["copied 42"]);
  t.core.closeWorld();
  await t.settle();
  assert.deepEqual(t.core.view.accelerators, []);
});

test("a script's titles show until the world closes, and scripts can read what the page reports", async () => {
  const t = await together({
    files: withPlugin({
      script: `function OnPluginLoseFocus () Note ("focus lost") end`,
    }),
  });
  await t.open();
  await t.type(`/SetMainTitle ("Example - fighting") SetTitle ("Example (main)")`);
  assert.equal(t.core.view.mainTitle, "Example - fighting");
  assert.equal(t.core.view.title, "Example (main)");

  const full: PageState = {
    ...PAGE,
    frame: { width: 800, height: 430 },
    window: { width: 1280, height: 760 },
    fullScreen: false,
    bars: {
      status: { width: 1280, height: 31 },
      main: { width: 0, height: 0 },
      game: { width: 0, height: 0 },
      activity: { width: 0, height: 0 },
    },
    fixedFont: { name: "Menlo", points: 11 },
    keys: 9,
  };
  const report = async (page: PageState): Promise<void> => {
    t.core.updatePageState(page);
    await t.settle();
  };
  const read = async (lua: string): Promise<string | undefined> => {
    await t.type(`/Note (${lua})`);
    return t.lines().at(-1);
  };
  // Shift is held.
  await report(full);
  assert.equal(
    await read(
      `GetInfo (71) .. " " .. GetInfo (243) .. " " .. GetInfo (250) .. " " .. GetInfo (294)`,
    ),
    "Menlo 11 1280 9",
  );
  // The mouse is over the output.
  await report({ ...full, keys: 0, mouse: { x: 312, y: 140 } });
  assert.equal(
    await read(`GetInfo (283) .. "," .. GetInfo (284) .. " " .. GetInfo (294)`),
    "312,140 0",
  );
  // The player holds Ctrl and clicks a word.
  await t.type(`/Note ("look at the sword")`);
  const line = t.env.output.order.at(-1);
  assert.ok(line !== undefined);
  assert.equal(t.env.output.text(line), "look at the sword");
  const clicked: PageState = {
    ...full,
    keys: 0,
    mouse: { x: 312, y: 140 },
    menuPoint: { line, offset: 14 },
  };
  await report(clicked);
  assert.equal(await read(`"[" .. GetInfo (86) .. "]"`), "[sword]");
  // The page loses the focus and the mouse leaves the output.
  await report({ ...clicked, focused: false, mouse: { x: -1, y: -1 } });
  assert.equal(t.lines().at(-1), "focus lost");
  assert.equal(await read(`GetInfo (283) .. "," .. GetInfo (284)`), "-1,-1");
  assert.equal(t.pageSent("pageState").length, 4, "each change is reported once");

  t.core.closeWorld();
  await t.settle();
  assert.equal(t.core.view.mainTitle, "");
  assert.equal(t.core.view.title, "");
});

test("a script can move the cursor, open a web page, edit the input line, select and scroll the output, play a sound and set an image", async () => {
  const t = await together({
    files: {
      "worlds\\Example.mcl": scriptedWorld(`<triggers>
<trigger enabled="y" match="A bell rings." send_to="12" sequence="100"><send>
SetCursor (10)
OpenBrowser ("https://example.org/help")
Note (PasteCommand ("goblin") .. "|" .. GetCommand () .. "|" .. table.concat (GetCommandList (0), ","))
SetCommandSelection (10, 5)
local n
for i = GetLinesInBufferCount (), 1, -1 do
  if GetLineInfo (i, 1) == "hello world" then n = i break end
end
SetSelection (n, n, 1, 6)
SetScroll (-1, false)
DoCommand ("Pageup")
PlaySound (1, "ding.wav", false, -6, 0)
SetBackgroundImage ("red.png", 12)
</send></trigger>
</triggers>`),
      "sounds\\ding.wav": wave(),
      "red.png": RED_PNG,
    },
  });
  await t.open();
  await t.connect();
  // Send more lines than fit in the output, so that there is something to scroll.
  await t.mud(Array.from({ length: 40 }, (_, i) => `line ${i + 1}\r\n`).join(""));
  await t.mud("hello world\r\n");
  const hello = t.env.output.order.at(-1);
  assert.ok(hello !== undefined);
  assert.equal(t.env.output.text(hello), "hello world");
  await t.type("look");
  // The player types a line and selects its last word.
  t.env.line = { text: "kill orc", start: 5, end: 8 };
  t.core.commandLineChanged();
  await t.settle();
  // The player scrolls up to the first line, which pauses the view.
  t.core.updatePageState({ ...PAGE, scroll: { top: 0, frozen: true, atEnd: false } });
  await t.settle();

  await t.mud("A bell rings.\r\n");
  assert.equal(
    t.lines().at(-1),
    "orc|kill goblin|look",
    "the script read the line the page reported",
  );
  assert.deepEqual(t.env.controlled, [
    "image background 0 none",
    "image foreground 0 none",
    "cursor move",
    "open https://example.org/help opened",
    'line "kill goblin" 11 11',
    'line "kill goblin" 5 9 backward',
    `select ${hello}:0 ${hello}:5`,
    "scroll -1 false",
    "menu Pageup",
    "image background 12 png 70",
  ]);
  assert.deepEqual(
    t.env.played.map((x) => x.split(" ").slice(0, 3).join(" ")),
    ["play 1 52"],
  );
  // The page reports the line once a frame, so the script's two changes arrive as one.
  const reported = (): unknown[] =>
    t.pageSent("commandLine").map((m) => {
      const { version: _version, kind: _kind, text, history, ...rest } = m;
      return {
        text: decodeBytes(text, "windows-1252"),
        ...rest,
        ...(history === undefined
          ? {}
          : { history: history.map((h) => decodeBytes(h, "windows-1252")) }),
      };
    });
  assert.deepEqual(reported(), [
    { text: "kill orc", selectionStart: 5, selectionEnd: 8, history: ["look"] },
    { text: "kill goblin", selectionStart: 5, selectionEnd: 9, backward: true },
  ]);

  // The player clicks in the line and presses End.
  t.env.line = { text: "kill goblin", start: 11, end: 11, focused: true };
  t.core.commandLineChanged(true);
  // The output reports the selection the script made, and the sound ends by itself.
  t.core.selectionChanged({ start: { line: hello, offset: 0 }, end: { line: hello, offset: 5 } });
  t.core.soundEnded(1);
  await t.settle();
  assert.deepEqual(reported().at(-1), {
    text: "kill goblin",
    selectionStart: 11,
    selectionEnd: 11,
    focused: true,
    keyed: true,
  });
  // A script can see that nothing is selected in the input line, what is
  // selected in the output, and that the sound has stopped.
  await t.type(
    `/Note (GetInfo (236) .. " " .. GetInfo (237) .. " " .. GetSelectionStartColumn () .. "-" .. GetSelectionEndColumn () .. " " .. GetSoundStatus (1))`,
  );
  assert.equal(t.lines().at(-1), "12 0 1-6 0");
});

test("scripts can write to, clear and hide the info bar, and it keeps its text when the world closes", async () => {
  const t = await together({ files: { "worlds\\Example.mcl": scriptedWorld() } });
  await t.open();
  const bar = () => infoBarView(t.core.view.infoBar, t.core.view.encoding);
  assert.equal(bar().visible, false);
  await t.type(
    `/ShowInfoBar (true) InfoFont ("Arial", 12, 1) InfoColour ("purple") Info ("Example MUD") ` +
      `InfoFont ("Arial", 10, 0) InfoColour ("black") Info ("  HP: ") ` +
      `InfoFont ("Webdings", 10, 0) InfoColour ("darkgreen") Info ("gggg")`,
  );
  assert.equal(t.engineSent("effect").filter((m) => m.effect.effect === "infoBar").length, 1);
  const shown = bar();
  assert.equal(shown.visible, true);
  assert.equal(shown.background, "#c0c0c0");
  assert.deepEqual(
    shown.spans.map((s) => [s.text, s.fontFamily.split(",")[0], s.fontSize, s.color, s.fontWeight]),
    [
      ["Example MUD", '"Arial"', "12pt", "#800080", "bold"],
      ["  HP: ", '"Arial"', "10pt", "#000000", "normal"],
      ["gggg", '"Webdings"', "10pt", "#006400", "normal"],
    ],
  );
  // The bar takes up room under the input line, and the page reports its size.
  t.core.updatePageState({
    ...PAGE,
    output: { ...PAGE.output, height: 379 },
    infoBar: { width: 800, height: 21 },
  });
  await t.settle();
  await t.type(`/Note (GetInfo (258) .. "x" .. GetInfo (257))`);
  assert.equal(t.lines().at(-1), "800x21");

  await t.type("/InfoClear ()");
  assert.deepEqual(bar().spans, []);
  assert.equal(bar().visible, true);
  await t.type("/ShowInfoBar (false)");
  assert.equal(bar().visible, false);

  await t.type(`/SetOption ("output_font_height", 12)`);
  assert.equal(t.core.view.outputFont?.points, 12);

  // The bar belongs to the program, not the world, so it keeps its text when the world closes.
  await t.type(`/Info ("kept")`);
  const effects = t.engineSent("effect").length;
  t.core.closeWorld();
  await t.settle();
  assert.equal(t.core.view.worldText, "No world open.");
  assert.equal(t.core.view.outputFont, null, "the world's font goes with it");
  assert.ok(
    t
      .engineSent("effect")
      .slice(effects)
      .every((m) => m.effect.effect !== "infoBar"),
    "closing the world sends nothing about the bar",
  );
  assert.equal(bar().visible, false);
  assert.deepEqual(
    bar().spans.map((s) => s.text),
    ["kept"],
  );
});

test("a script's new notepad comes to the front and gets a hundred appends at once, and a trigger's notepad stays behind", async () => {
  const t = await together({
    files: {
      "worlds\\Example.mcl": scriptedWorld(`<triggers>
<trigger name="tells" enabled="y" match="tell: *" send_to="5" sequence="100"><send>%0</send></trigger>
</triggers>`),
    },
  });
  await t.open();
  const pads = t.core.notepads;
  const events: NotepadEvent[] = [];
  pads.listen((e) => events.push(e));
  const appends = (): number =>
    t.engineSent("notepad").flatMap((m) => m.changes.filter((c) => c.op === "append")).length;

  await t.type(`/SendToNotepad ('Review', 'one\\r\\n')`);
  const review = padId(t, "Review");
  assert.equal(pads.front, review);
  await t.type(`/for i = 1, 100 do AppendToNotepad ('Review', 'x') end`);
  assert.equal(pads.pad(review)?.text, `one\r\n${"x".repeat(100)}`);
  assert.equal(appends(), 1, "appends made in one turn arrive together");

  await t.type(
    `/NotepadColour ('Review', 'white', 'navy') NotepadFont ('Review', 'Courier New', 10, 1) NotepadReadOnly ('Review')`,
  );
  const look = pads.pad(review)?.look;
  assert.deepEqual(
    [look?.readOnly, look?.font.name, look?.font.size, look?.font.weight],
    [true, "Courier New", 10, 700],
  );
  assert.deepEqual([look?.textColour, look?.backColour], [0xffffff, 0x800000]);

  // Titles match in any case, and the notepad gets the keyboard.
  events.length = 0;
  await t.type(`/ActivateNotepad ('review')`);
  assert.deepEqual(events, [{ kind: "front", id: review, focus: true }]);

  await t.type(`/Simulate ('tell: hello\\r\\n')`);
  assert.deepEqual(
    pads.pads.map((n) => [n.title, n.text]),
    [
      ["Review", `one\r\n${"x".repeat(100)}`],
      ["Trigger: tells", "tell: hello\r\n"],
    ],
  );
  assert.equal(pads.front, review, "a notepad made by appending stays behind");
});

test("typing in a notepad reaches scripts, goes before text appended at the same time, and is lost if the text is replaced", async () => {
  const t = await together({ files: { "worlds\\Example.mcl": scriptedWorld() } });
  await t.open();
  const pads = t.core.notepads;
  const read = async (lua: string): Promise<string | undefined> => {
    await t.type(`/Note (${lua})`);
    return t.lines().at(-1);
  };
  await t.type(`/AppendToNotepad ('Notes', 'ab')`);
  const id = padId(t, "Notes");
  const box = new TextBox(t, id);

  // The player presses Enter between the two letters.
  box.type((v) => `${v.slice(0, 1)}\n${v.slice(1)}`);
  await t.settle();
  assert.equal(await read(`GetNotepadLength ('Notes')`), "4");
  assert.equal(pads.pad(id)?.text, "a\r\nb");

  // A script appends, and the player types at the end before the page hears of it.
  t.core.sendCommand(`/AppendToNotepad ('Notes', 'CD')`);
  box.type((v) => `${v}!`);
  await t.settle();
  assert.equal(await read(`(string.gsub (GetNotepadText ('Notes'), '\\r\\n', '|'))`), "a|b!CD");
  assert.equal(pads.pad(id)?.text, "a\r\nb!CD");

  // A script replaces the text, and the player deletes a letter before the page hears of it.
  t.core.sendCommand(`/ReplaceNotepad ('Notes', 'fresh')`);
  box.type((v) => v.slice(1));
  await t.settle();
  assert.deepEqual(
    t
      .pageSent("notepadAction")
      .map(({ action: a }) =>
        a.op === "edit" ? [a.revision, a.start, a.end, decodeBytes(a.text, "windows-1252")] : a.op,
      ),
    [
      [1, 1, 1, "\r\n"],
      [1, 4, 4, "!"],
      [2, 0, 1, ""],
    ],
    "each edit gives the bytes it changed and the revision it was based on",
  );
  assert.equal(pads.pad(id)?.text, "fresh", "the replacement wins over the typing");
  assert.deepEqual(pads.takeWork(id), { kind: "set", value: "fresh", caret: "end" });
  assert.equal(await read(`GetNotepadText ('Notes')`), "fresh");
});

test("a script closing a changed notepad asks whether and where to save it, and the player can close one without saving", async () => {
  const t = await together({ files: { "worlds\\Example.mcl": scriptedWorld() } });
  await t.open();
  const pads = t.core.notepads;
  await t.type(`/SendToNotepad ('Draft', 'text')`);
  assert.deepEqual(
    pads.pads.map((p) => p.title),
    ["Draft"],
  );

  const asked: string[] = [];
  t.player = (ask, h) => {
    const r = ask.request;
    const enc = h.core.view.encoding;
    assert.equal(ask.from.plugin, null);
    if (r.type === "msgbox") {
      asked.push(`${r.buttons} ${decodeBytes(r.message, enc)}`);
      h.core.answerDialog(msgboxAnswer("yes"));
    } else if (r.type === "file") {
      asked.push(`file ${r.save} ${decodeBytes(r.defaultName, enc)}`);
      h.core.answerDialog(textAnswer("draft.txt", enc));
    } else assert.fail(`an unexpected ${r.type} dialog`);
  };
  await t.type(`/Note (CloseNotepad ('Draft', true))`);
  assert.deepEqual(asked, ["yesnocancel Save changes to Draft?", "file true Draft"]);
  assert.deepEqual(waitsEnded(t), ["answered", "answered"]);
  assert.equal(t.lines().at(-1), "1");
  assert.deepEqual(pads.pads, []);
  await t.type(`/local f = io.open ("draft.txt") Note (f and f:read ("*a") or "no file")`);
  assert.equal(t.lines().at(-1), "text", "the notepad was saved where the player said");

  await t.type(`/SendToNotepad ('Scratch', 'more')`);
  const scratch = padId(t, "Scratch");
  // The page asks its own question first, because the notepad has unsaved text.
  assert.deepEqual(pads.closeStep(scratch), { kind: "ask", name: "Scratch" });
  // The player chooses No.
  pads.close(scratch, null);
  await t.settle();
  assert.deepEqual(pads.pads, []);
  assert.deepEqual(waitsEnded(t), ["answered", "answered"], "the engine asked nothing more");
});
