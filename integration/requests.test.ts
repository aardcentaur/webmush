// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The requests the page makes of the engine, tested with both running
// together. Some are answered late or cut short by a restart. Others report
// on plugins, complete a word, log a session or change macros. Echo off and
// the count of unseen lines are here too, although the engine sends those
// without being asked.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReplyMessage } from "../protocol/requests.ts";
import { textAnswer } from "../ui/dialogs.ts";
import { macroStep, macrosFrom } from "../ui/macros.ts";
import { asksCompletion, byteCaret, completionEdit, type LineState } from "../ui/tabcomplete.ts";
import { decodeBytes, encodeText } from "../ui/text.ts";
import { latin1, PAGE, pluginFile, type Together, together, worldFile } from "./harness.ts";

const ENCODING = "windows-1252";

/** Bytes from the engine as text. */
const text = (bytes: Uint8Array): string => decodeBytes(bytes, ENCODING);

/** The number of the first line in `file` that starts with `start`, counting from 1. */
const lineOf = (file: string, start: string): number =>
  file.split("\n").findIndex((l) => l.startsWith(start)) + 1;

/** The telnet bytes a MUD sends to turn echo off, and to turn it back on. */
const IAC_WILL_ECHO = [255, 251, 1];
const IAC_WONT_ECHO = [255, 252, 1];

/** Every count of unseen lines the engine sent the page, in order. */
const unseenTold = (t: Together): number[] =>
  t
    .engineSent("effect")
    .flatMap((m) => (m.effect.effect === "unseenLines" ? [m.effect.count] : []));

test("a request made while a script runs is answered once the script ends", async () => {
  const t = await together({
    files: {
      "worlds\\Example.mcl": worldFile({
        rest: `<triggers>
<trigger name="prompt" enabled="y" match="^\\d+hp " regexp="y" sequence="50"></trigger>
<trigger name="hp_low" enabled="y" match="^HP: (\\d+)$" regexp="y" sequence="100"></trigger>
</triggers>
<aliases>
<alias name="bigjob" enabled="y" match="bigjob" send_to="12" sequence="100"><send>utils.inputbox("How many?", "Big job", "")
Note("Big job done")</send></alias>
</aliases>`,
      }),
    },
  });
  await t.open();
  await t.connect();

  // The player opens the trigger list while the alias's script is waiting on its dialog.
  let reply: ReplyMessage<"listItems"> | null = null;
  const during: { answered: boolean; pending: number }[] = [];
  t.player = (_ask, t) => {
    void t.core.requests.request({ op: "listItems", type: "trigger", owner: null }).then((r) => {
      reply = r;
    });
    during.push({ answered: reply !== null, pending: t.core.requests.pendingCount });
    t.core.answerDialog(textAnswer("3", ENCODING));
  };
  await t.type("bigjob");
  assert.deepEqual(during, [{ answered: false, pending: 1 }], "the page carried on meanwhile");

  const listed = reply as ReplyMessage<"listItems"> | null;
  assert.ok(listed !== null && listed.outcome === "ok");
  // The triggers are listed in the order they are tried.
  assert.deepEqual(listed.result.names.map(text), ["prompt", "hp_low"]);
  assert.equal(t.core.requests.pendingCount, 0);
  // The script's last line reached the page before the reply did.
  const noted = t.fromEngine.findIndex(
    (m) =>
      m.kind === "lines" &&
      m.changes.some(
        (c) => (c.op === "open" || c.op === "finish") && text(c.line.text) === "Big job done",
      ),
  );
  const answered = t.fromEngine.findIndex((m) => m.kind === "reply" && m.id === listed.id);
  assert.ok(noted >= 0 && noted < answered, "the reply came after the script ended");

  // The reply to a change shows the item as the engine now has it.
  const disabled = await t.request({
    op: "enableItem",
    type: "trigger",
    owner: null,
    name: latin1("hp_low"),
    enabled: false,
  });
  assert.ok(disabled.outcome === "ok");
  assert.equal(disabled.result.item["enabled"], false);
  assert.equal(text(disabled.result.item["match"] as Uint8Array), "^HP: (\\d+)$");
});

test("when the script engine fails, pending requests come back as restarted and the page says what was lost", async () => {
  const t = await together({
    killable: true,
    files: {
      "worlds\\Example.mcl": worldFile({
        rest: `<triggers>
<trigger name="deep_recursion" enabled="y" match="The ground gives way." send_to="12" sequence="100"><send>local function nest() local ok, e = pcall(nest) if not ok then error(e, 0) end end
nest()
Note("survived")</send></trigger>
</triggers>
<aliases>
<alias name="bigjob" enabled="y" match="bigjob" sequence="100"><send>look</send></alias>
</aliases>`,
      }),
    },
  });
  await t.open();
  const wire = await t.connect();

  // The line that fires the trigger arrives before the two requests.
  const outcomes: string[] = [];
  wire.receive("The ground gives way.\r\n");
  void t.core.requests
    .request({ op: "getItem", type: "alias", owner: null, name: latin1("bigjob") })
    .then((r) => outcomes.push(`${r.op} ${r.outcome}`));
  void t.core.requests
    .request({ op: "saveWorld" })
    .then((r) => outcomes.push(`${r.op} ${r.outcome}`));
  t.pump();
  assert.match(t.core.view.restarting ?? "", /deep_recursion.*reloading/);
  assert.ok(!t.lines().includes("survived"), "the script did not end");

  // The MUD's lines still show while the world reloads.
  wire.receive("The rain falls.\r\n");
  t.pump();
  assert.equal(t.lines().at(-1), "The rain falls.");
  assert.notEqual(t.core.view.restarting, null);

  await t.until("the world is loaded again", () => t.core.view.restarting === null);
  assert.deepEqual(outcomes, ["getItem restarted", "saveWorld restarted"]);
  assert.equal(t.core.requests.pendingCount, 0);
  assert.equal(wire.state, "connected");
  // The page shows what was lost until the player dismisses it. The debug log
  // keeps it.
  assert.match(t.core.view.restarted ?? "", /^The world is loaded again\./);
  assert.match(t.core.view.restarted ?? "", /trigger “deep_recursion” was disabled/);
  assert.ok(t.core.view.log.some((l) => /^The world is loaded again\./.test(l.text)));
  assert.equal(
    t.core.view.notices[0]?.text,
    "Disabled the world's trigger “deep_recursion” because it was running when the engine failed.",
  );
  const trigger = await t.request({
    op: "getItem",
    type: "trigger",
    owner: null,
    name: latin1("deep_recursion"),
  });
  assert.ok(trigger.outcome === "ok");
  assert.equal(trigger.result.item["enabled"], false);

  // The player saves again, and this time the engine answers.
  const saved = await t.request({ op: "saveWorld" });
  assert.equal(saved.outcome, "ok");
  t.core.dismissRestarted();
  assert.equal(t.core.view.restarted, null);
});

test("the page reports a plugin that does not load and a world file's warning, and requests give the same details", async () => {
  const world = worldFile({
    rest: `<triggers>
<trigger enabled="y" match="a(b" regexp="y" sequence="100"></trigger>
</triggers>
<include name="example.xml" plugin="y" />
<include name="broken.xml" plugin="y" />`,
  });
  const broken = pluginFile({
    id: "b1b2c3d4e5f6a1b2c3d4e5f6",
    name: "Broken",
    script: `local t = {}
-- The next line does not parse.
t x = 1`,
  });
  const t = await together({
    files: {
      "worlds\\Example.mcl": world,
      "worlds\\plugins\\example.xml": pluginFile({
        id: "a1b2c3d4e5f6a1b2c3d4e5f6",
        name: "Example_Plugin",
        script: `pcall(GetFrame, "x")
pcall(GetFrame, "y")`,
      }),
      "worlds\\plugins\\broken.xml": broken,
    },
  });
  await t.open();
  assert.equal(t.core.view.world.state, "open");
  const scriptLine = lineOf(broken, "<script>");
  const triggerLine = lineOf(world, "<trigger ");

  // The notice includes the loader's report.
  const notLoaded = t.core.view.notices.find((n) => n.kind === "pluginNotLoaded");
  assert.match(
    notLoaded?.text ?? "",
    /^The plugin worlds\\plugins\\broken\.xml did not load: \[string "Plugin: Broken"\]:3:/,
  );
  assert.ok(
    notLoaded?.detail?.includes(
      `broken.xml, line ${scriptLine}: Error parsing script (Cannot load)`,
    ),
    notLoaded?.detail ?? "",
  );
  // The world file's warning gets its own notice.
  const warned = t.core.view.notices.find((n) => n.kind === "worldWarnings");
  assert.match(
    warned?.text ?? "",
    /^The world file C:\\MUSHclient\\worlds\\Example\.mcl gave 1 warning/,
  );
  assert.ok(warned?.detail?.includes(`Example.mcl, line ${triggerLine}: `), warned?.detail ?? "");
  assert.match(warned?.detail ?? "", /missing \) at offset 3.* \(trigger not loaded\)$/);

  // The plugin list includes the file that did not load, and each plugin's language.
  const list = await t.request({ op: "listPlugins" });
  assert.ok(list.outcome === "ok");
  assert.deepEqual(
    list.result.plugins.map((p) => [p.id, text(p.name), p.enabled, text(p.language)]),
    [["a1b2c3d4e5f6a1b2c3d4e5f6", "Example_Plugin", true, "lua"]],
  );
  assert.deepEqual(
    list.result.notLoaded.map((r) => [text(r.file), text(r.failure?.message ?? latin1(""))]),
    [["C:\\MUSHclient\\worlds\\plugins\\broken.xml", "Error parsing script"]],
  );
  assert.equal(
    text(list.result.worldWarnings?.file ?? latin1("")),
    "C:\\MUSHclient\\worlds\\Example.mcl",
  );

  // Trying to install the broken file again fails with the same report.
  const again = await t.request({
    op: "installPlugin",
    file: latin1("worlds\\plugins\\broken.xml"),
  });
  assert.ok(again.outcome === "error");
  assert.equal(again.error.code, "rejected");
  assert.match(again.error.message, /^The plugin was not loaded: .*Error parsing script\)\.$/);
  assert.equal(again.error.load?.failure?.line, scriptLine);
  assert.match(text(again.error.load?.warnings[0]?.message ?? latin1("")), /'=' expected near 'x'/);

  // Calls to missing functions are counted separately for each plugin.
  const coverage = await t.request({ op: "apiCoverage" });
  assert.ok(coverage.outcome === "ok");
  assert.deepEqual(coverage.result.missing, [{ name: "GetFrame", calls: 2 }]);
  assert.deepEqual(
    coverage.result.byOwner.map((o) => [o.owner, text(o.name), o.missing]),
    [["a1b2c3d4e5f6a1b2c3d4e5f6", "Example_Plugin", [{ name: "GetFrame", calls: 2 }]]],
  );

  // A pattern can be tried on a line. One that does not compile is refused.
  const matched = await t.request({
    op: "testPattern",
    type: "trigger",
    fields: { match: latin1("You see *."), regexp: false, ignore_case: false, multi_line: false },
    line: latin1("You see a cat."),
  });
  assert.ok(matched.outcome === "ok");
  assert.equal(matched.result.matched, true);
  assert.deepEqual(matched.result.wildcards.map(text), ["You see a cat.", "a cat"]);
  const refused = await t.request({
    op: "testPattern",
    type: "alias",
    fields: { match: latin1("^go (\\w+"), regexp: true, ignore_case: false },
    line: latin1("go north"),
  });
  assert.ok(refused.outcome === "error");
  assert.deepEqual(refused.error.pattern, { message: "missing )", offset: 8 });
  assert.match(refused.error.message, /does not compile: missing \) at offset 8\.$/);
});

test("the notice for a plugin that did not load names the module and the file its script could not find", async () => {
  const t = await together({
    files: {
      "worlds\\Example.mcl": worldFile({ rest: `<include name="gizmo.xml" plugin="y" />` }),
      // The timer's routine would have come from the missing module.
      "worlds\\plugins\\gizmo.xml": pluginFile({
        id: "c00000000000000000000001",
        name: "Gizmo",
        items: `<timers>
<timer name="tick" enabled="y" second="5" script="gizmo_tick" />
</timers>`,
        script: `package.path = "C:\\\\MUSHclient\\\\worlds\\\\plugins\\\\gizmo_lib\\\\?.lua;" .. package.path
local ok = pcall(require, "gizmo_core")
local f = io.open("gizmo_lib\\\\palette.txt", "r")`,
      }),
    },
  });
  await t.open();
  assert.equal(t.core.view.world.state, "open");
  const n = t.core.view.notices.find((x) => x.kind === "pluginNotLoaded");
  assert.ok(n !== undefined);
  assert.match(
    n.text,
    /^The plugin worlds\\plugins\\gizmo\.xml did not load: Could not find all required script routines/,
  );
  assert.equal(
    n.missing,
    "The module “gizmo_core”, looked for first in C:\\MUSHclient\\worlds\\plugins\\gizmo_lib\\\n" +
      "C:\\MUSHclient\\gizmo_lib\\palette.txt (asked for as gizmo_lib\\palette.txt)",
  );
});

test("Tab completes a word from the output, and the engine knows when the view is back at the end", async () => {
  const t = await together({
    files: { "worlds\\Example.mcl": worldFile({ attributes: `script_prefix="/"` }) },
  });
  await t.open();
  await t.connect();
  await t.mud(`A goblin snarls at you.\r\n${"The wind howls.\r\n".repeat(40)}`);

  /** The player presses Tab with the caret at the end of `value`. */
  const tab = async (value: string) => {
    const asked: LineState = {
      value,
      selectionStart: value.length,
      selectionEnd: value.length,
      masked: false,
    };
    const key = { key: "Tab", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
    assert.equal(asksCompletion(key, asked), true);
    const reply = await t.request({
      op: "tabComplete",
      line: encodeText(value, ENCODING),
      caret: byteCaret(value, value.length, ENCODING),
    });
    assert.ok(reply.outcome === "ok");
    const completion = reply.result.completion;
    return completion === null ? null : completionEdit(asked, asked, completion, ENCODING);
  };
  // The page replaces the word with the completion.
  assert.deepEqual(await tab("kill gob"), { start: 5, end: 8, text: "goblin", caret: 11 });
  // Nothing matches, so the line is left alone.
  assert.equal(await tab("kill zz"), null);

  /** The scroll position as a script sees it. */
  const position = async (): Promise<string | undefined> => {
    await t.type("/Note(GetInfo(296))");
    return t.lines().at(-1);
  };
  // The player has scrolled back, so the view is paused before the end.
  t.core.updatePageState({ ...PAGE, scroll: { top: 120, frozen: true, atEnd: false } });
  assert.equal(await position(), "120");
  // Once the view is back at the end, a script gets the last position, whatever
  // pixel position the page reports.
  const end = t.lines().length * PAGE.font.lineHeight - PAGE.output.height;
  t.core.updatePageState({ ...PAGE, scroll: { top: 131, frozen: false, atEnd: true } });
  assert.equal(await position(), String(end));
  assert.notEqual(end, 131);
  // The same state is not sent twice.
  t.core.updatePageState({ ...PAGE, scroll: { top: 131, frozen: false, atEnd: true } });
  await t.settle();
  assert.deepEqual(
    t.pageSent("pageState").map((m) => m.page.scroll),
    [
      { top: 120, frozen: true, atEnd: false },
      { top: 131, frozen: false, atEnd: true },
    ],
  );
});

test("the player logs a session to a file, changes wrap and echo from the menu, and reads the log back", async () => {
  const t = await together();
  await t.open();
  const view = t.core.view;
  const log = (): [boolean, string] => [view.logFile.open, text(view.logFile.path)];
  const FILE = "C:\\MUSHclient\\logs\\Example MUD log.txt";
  assert.deepEqual(log(), [false, ""]);
  assert.equal(view.wrap, true);

  // The dialog opens with the world's log options and the file name it would use.
  const start = await t.request({ op: "logSession" });
  assert.ok(start.outcome === "ok");
  const s = start.result;
  assert.deepEqual(
    [text(s.name), s.raw, s.append, s.worldName, s.output, s.commands, s.notes, text(s.preamble)],
    [FILE, false, false, true, true, false, false, ""],
  );
  const open = (name: string, lines: number, preamble: string) =>
    t.request({
      op: "openLog",
      name: latin1(name),
      append: false,
      lines,
      linesThen: s.lines,
      worldName: s.worldName,
      preamble: latin1(preamble),
      output: true,
      commands: true,
      notes: false,
      replace: false,
    });
  const opened = await open(FILE, s.lines, "Tonight's raid");
  assert.ok(opened.outcome === "ok");
  assert.deepEqual([opened.result.opened, text(opened.result.path)], [true, FILE]);
  assert.deepEqual(log(), [true, FILE]);

  await t.connect();
  t.core.pageCommand("WrapOutput");
  await t.settle();
  assert.equal(view.wrap, false);
  // Turning echo off from the menu ticks the menu item, but the input line does
  // not treat what is typed as a password.
  t.core.pageCommand("NoCommandEcho");
  await t.settle();
  assert.deepEqual([view.noEcho, view.playerNoEcho, t.core.commandEchoOff], [false, true, true]);
  t.core.pageCommand("NoCommandEcho");
  await t.settle();
  assert.deepEqual([view.noEcho, view.playerNoEcho, t.core.commandEchoOff], [false, false, false]);

  const closed = await t.request({ op: "closeLog" });
  assert.equal(closed.outcome, "ok");
  assert.deepEqual(log(), [false, FILE]);

  // An existing file is not replaced without asking.
  const again = await open(FILE, 0, "");
  assert.ok(again.outcome === "ok");
  assert.deepEqual([again.result.opened, text(again.result.path)], [false, FILE]);
  assert.deepEqual(log(), [false, FILE]);
  // A file that cannot be opened is refused in MUSHclient's words.
  const nowhere = await open("nowhere\\x.txt", 0, "");
  assert.ok(nowhere.outcome === "error");
  assert.equal(nowhere.error.code, "failed");
  assert.equal(nowhere.error.message, 'Unable to open log file "nowhere\\x.txt"');

  // The download setting is off, so the page does not ask for the log when the connection closes.
  t.core.disconnect();
  await t.settle();
  assert.equal(view.connectionText, "Disconnected (code 1000).");
  assert.equal(view.logToDownload, null);
  assert.equal(t.core.requests.pendingCount, 0);
  // The player can still ask to download the file.
  const file = await t.request({ op: "exportFile", path: view.logFile.path });
  assert.ok(file.outcome === "ok");
  assert.equal(text(file.result.name), "Example MUD log.txt");
  assert.match(text(file.result.data), /^Tonight's raid\r\nExample MUD - /);
});

test("the player changes and saves the world's macros, and a send-now macro goes into the history", async () => {
  const t = await together();
  await t.open();
  await t.connect();

  // The Macros tab reads the world's macros among its options.
  const got = await t.request({ op: "getOptions", owner: null });
  assert.ok(got.outcome === "ok");
  const before = macrosFrom(got.result.options, ENCODING);
  assert.equal(before.length, 69);
  assert.deepEqual(
    before.find((m) => m.name === "F5"),
    { name: "F5", type: 1, send: "" },
  );
  assert.deepEqual(
    before.find((m) => m.name === "north"),
    { name: "north", type: 1, send: "north" },
  );

  // F5 will replace the command line with "look", and F2 will send "score" right away.
  const set = await t.request({
    op: "setOptions",
    owner: null,
    options: {
      "macro:F5": latin1("look"),
      "macro_type:F5": 0,
      "macro:F2": latin1("score"),
      "macro_type:F2": 1,
    },
  });
  assert.ok(set.outcome === "ok");
  const macros = macrosFrom(set.result.options, ENCODING);
  assert.deepEqual(
    macros.find((m) => m.name === "F5"),
    { name: "F5", type: 0, send: "look" },
  );
  assert.deepEqual(
    macros.find((m) => m.name === "north"),
    { name: "north", type: 1, send: "north" },
  );
  const saved = await t.request({ op: "saveWorld" });
  assert.equal(saved.outcome, "ok");
  const written = await t.request({ op: "readFile", path: latin1("worlds\\Example.mcl") });
  assert.ok(written.outcome === "ok");
  assert.match(text(written.result.data), /<macro name="F5"\s+type="replace"/);
  assert.deepEqual(t.core.history.entries, []);

  // The player presses F2.
  const step = macroStep(
    macros,
    "F2",
    { masked: false, current: "", noHistory: false, worldName: "Example MUD" },
    t.core.history,
  );
  assert.deepEqual(step, { kind: "send", text: "score", history: true });
  assert.ok(step.kind === "send");
  t.core.sendMacro(step.text, step.history);
  await t.settle();
  assert.deepEqual(t.core.history.entries, ["score"]);
  assert.equal(t.sentToMud(), "score\r\n");
  // The page reports the macro's line in its history. The input line has not changed.
  const told = t.pageSent("commandLine").at(-1);
  assert.equal(text(told?.text ?? latin1("?")), "");
  assert.deepEqual(told?.history?.map(text), ["score"]);
});

test("a password typed while the MUD has echo off is sent, but never shown or kept in the history", async () => {
  const t = await together();
  await t.open();
  await t.connect();
  await t.mud(new Uint8Array([...latin1("Password: "), ...IAC_WILL_ECHO]));
  assert.equal(t.core.view.noEcho, true);

  await t.type("s3cret");
  assert.equal(t.pageSent("command").at(-1)?.secret, true);
  assert.ok(t.sentToMud().endsWith("s3cret\r\n"));
  assert.deepEqual(t.core.history.entries, [], "the password is not kept");
  assert.ok(!t.lines().some((l) => l.includes("s3cret")), "the password is not echoed");

  await t.mud(new Uint8Array(IAC_WONT_ECHO));
  assert.equal(t.core.view.noEcho, false);
  // With echo back on, typed lines are kept and echoed again.
  await t.type("look");
  assert.equal(t.pageSent("command").at(-1)?.secret, undefined);
  assert.deepEqual(t.core.history.entries, ["look"]);
  assert.ok(t.lines().includes("look"));

  t.core.disconnect();
  await t.settle();
  assert.deepEqual(t.core.history.entries, ["look"]);
});

test("if a password is sent before the page knows echo is off, the engine tells the page to forget it", async () => {
  const t = await together({ hideTyping: true });
  await t.open();
  const wire = await t.connect();

  // The player presses Enter before the page has heard that echo is off.
  wire.receive(new Uint8Array([...latin1("Password: "), ...IAC_WILL_ECHO]));
  t.core.sendCommand("s3cret");
  assert.equal(t.core.view.noEcho, false);
  assert.deepEqual(t.core.history.entries, ["s3cret"], "the page does not know yet");
  assert.equal(t.pageSent("command").at(-1)?.secret, undefined);

  // The line was not marked secret, but the engine knows that echo is off and
  // tells the page to forget it.
  await t.settle();
  assert.equal(t.core.view.noEcho, true);
  assert.deepEqual(
    t
      .engineSent("effect")
      .map((m) => m.effect.effect)
      .filter((e) => e === "noEcho" || e === "forgetCommand"),
    ["noEcho", "forgetCommand"],
  );
  assert.deepEqual(t.core.history.entries, [], "forgotten");
  assert.ok(wire.sentBytes().length > 0 && t.sentToMud().endsWith("s3cret\r\n"));
  assert.ok(!t.lines().some((l) => l.includes("s3cret")), "the password is not echoed");
  // The page reports its line and its history without the password.
  const told = t.pageSent("commandLine").at(-1);
  assert.equal(text(told?.text ?? latin1("?")), "");
  assert.deepEqual(told?.history, []);

  // The input line is masked now. When the password is typed again it is marked
  // secret, so there is nothing to forget.
  await t.type("s3cret");
  assert.equal(t.pageSent("command").at(-1)?.secret, true);
  assert.deepEqual(t.core.history.entries, []);
  assert.equal(t.engineSent("effect").filter((m) => m.effect.effect === "forgetCommand").length, 1);

  await t.mud(new Uint8Array(IAC_WONT_ECHO));
  assert.equal(t.core.view.noEcho, false);
  assert.deepEqual(t.core.history.entries, []);
  assert.ok(!t.lines().some((l) => l.includes("s3cret")));
});

test("lines that arrive while the player is in another tab are counted for the tab's icon until they come back", async () => {
  const t = await together({
    files: {
      "worlds\\Example.mcl": worldFile({
        rest: `<timers>
<timer enabled="y" second="5.00" send_to="12" one_shot="y"><send>SetUnseenLines(150)</send></timer>
</timers>`,
      }),
    },
  });
  await t.open();
  await t.connect();
  await t.mud("A line the player sees.\r\n");
  assert.equal(t.core.view.unseenLines, 0);

  // The player switches to another tab.
  t.core.updatePageState({ ...PAGE, focused: false });
  await t.settle();
  await t.mud("The first unseen line.\r\n");
  assert.equal(t.core.view.unseenLines, 1, "the first change is sent right away");

  // The engine waits a little between counts, so a burst of lines is sent as one.
  for (let i = 0; i < 3; i++) {
    await t.mud("More.\r\n".repeat(12));
    assert.equal(t.core.view.unseenLines, 1);
  }
  await t.advance(250);
  assert.equal(t.core.view.unseenLines, 37);

  // A script sets the count.
  await t.advance(5000);
  assert.equal(t.core.view.unseenLines, 150);
  assert.deepEqual(unseenTold(t), [1, 37, 150]);

  // The player comes back to the tab.
  await t.advance(250);
  t.core.updatePageState({ ...PAGE, focused: true });
  await t.settle();
  assert.equal(t.core.view.unseenLines, 0);
  assert.deepEqual(unseenTold(t), [1, 37, 150, 0]);
});
