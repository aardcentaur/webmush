// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The log file against MUSHclient's source: methods_logging.cpp (`OpenLog`,
// `CloseLog`, `WriteLog`, `FlushLog`), doc.cpp (`WriteToLog`, `LogCommand`,
// `FormatTime`, the automatic log in `ConnectionEstablished`), worldsock.cpp
// (`OnClose`), ProcessPreviousLine.cpp (lines and notes,
// `LogLineInHTMLcolour`) and timers.cpp (`CheckTimers`).

import assert from "node:assert/strict";
import { test } from "node:test";
import { fixHtml, strftime } from "./logging.ts";
import { harness } from "./testing.test.ts";

/** A local time, so the expectations do not depend on the machine's time zone. */
const LOCAL = new Date(2026, 11, 8, 15, 4, 5).getTime();

function file(h: ReturnType<typeof harness>, path = "harness.log"): string {
  return h.logWriter.files.get(path) ?? "";
}

test("strftime as Windows' C library: names, numbers, '#' drops zeros, unknown conversions give nothing", () => {
  assert.equal(strftime(LOCAL, "%A, %B %d, %Y, %#I:%M %p"), "Tuesday, December 08, 2026, 3:04 PM");
  assert.equal(strftime(LOCAL, "%a %b %H:%M:%S %y %j"), "Tue Dec 15:04:05 26 342");
  assert.equal(strftime(LOCAL, "%#d/%#m %I %%"), "8/12 03 %");
  assert.equal(strftime(LOCAL, "%x %X"), "12/8/2026 3:04:05 PM");
  assert.equal(strftime(LOCAL, "%#x"), "Tuesday, December 8, 2026");
  assert.equal(strftime(LOCAL, "%F %T %D %R %e"), "2026-12-08 15:04:05 12/08/26 15:04  8");
  assert.equal(strftime(LOCAL, "%w %u"), "2 2");
  assert.equal(strftime(LOCAL, "log %q"), "");
  assert.equal(strftime(LOCAL, "trailing %"), "");
});

test("FixHTMLString turns < > & and the double quote into entities", () => {
  assert.equal(fixHtml(`<a href="x">&</a>`), "&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
});

test("OpenLog, WriteLog, FlushLog, CloseLog and their result codes", () => {
  const h = harness({ log: false });
  const c = h.core;
  assert.equal(c.logOpen, false);
  assert.equal(c.writeLog("x"), 30014, "eLogFileNotOpen");
  assert.equal(c.flushLog(), 30014);
  assert.equal(c.closeLog(), 30014);
  // No name and no automatic name: eCouldNotOpenFile.
  assert.equal(c.openLog("", false), 30013);
  assert.equal(c.openLog("bad:x", false), 30013);
  assert.equal(c.openLog("a.txt", false), 0);
  assert.equal(c.logOpen, true);
  // Opened, closed and opened again (so it shows in the folder), nothing written.
  assert.deepEqual(h.logWriter.opens, ["a.txt w", "a.txt w"]);
  assert.equal(h.logWriter.files.get("a.txt"), "");
  assert.equal(c.openLog("b.txt", false), 30015, "eLogFileAlreadyOpen");
  // WriteLog adds a new line to everything except "\n" itself.
  assert.equal(c.writeLog("one"), 0);
  assert.equal(c.writeLog("two\n"), 0);
  assert.equal(c.writeLog("\n"), 0);
  assert.equal(h.logWriter.files.get("a.txt"), "one\ntwo\n\n\n");
  assert.equal(c.flushLog(), 0);
  assert.equal(h.logWriter.flushes, 1);
  h.logWriter.failWrites = true;
  assert.equal(c.writeLog("x"), 30016, "eLogFileBadWrite; the log stays open");
  assert.equal(c.logOpen, true);
  h.logWriter.failWrites = false;
  assert.equal(c.closeLog(), 0);
  assert.equal(c.logOpen, false);
  assert.equal(h.logWriter.openCount, 0);
});

test("OpenLog with no name takes the automatic log file name with its substitutions", () => {
  const h = harness({
    log: false,
    connect: false,
    world(core) {
      core.model.options.setAlpha("name", "My World");
      core.model.options.setAlpha("auto_log_file_name", "%L%N %Y-%m-%d.txt");
    },
  });
  h.clock.time = LOCAL;
  assert.equal(h.core.openLog("", true), 0);
  assert.deepEqual(h.logWriter.opens, [
    "C:\\MUSHclient\\logs\\My World 2026-12-08.txt a+",
    "C:\\MUSHclient\\logs\\My World 2026-12-08.txt a+",
  ]);
});

test("MUD lines are logged with their preamble and postamble; notes and commands only when asked", () => {
  const h = harness({
    world(core) {
      const o = core.model.options;
      o.setAlpha("log_line_preamble_output", "[%H:%M:%S] ");
      o.setAlpha("log_line_postamble_output", " <");
      o.setAlpha("log_line_preamble_notes", "N:");
      o.setAlpha("log_line_preamble_input", "I:%n");
    },
  });
  h.clock.time = LOCAL;
  h.mud("hello\n");
  h.core.note("a note", { fore: 0xffffff, back: 0, flags: 0 });
  h.type("look");
  assert.equal(file(h), "[15:04:05] hello <\n", "notes and input are off by default");
  h.core.model.options.setNumber("log_notes", 1);
  h.core.model.options.setNumber("log_input", 1);
  h.core.note("second note", { fore: 0xffffff, back: 0, flags: 0 });
  h.type("north");
  h.core.model.options.setNumber("log_output", 0);
  h.mud("unlogged\n");
  assert.equal(file(h), "[15:04:05] hello <\nN:second note\nI:\nnorth\n");
});

test("an omitted line is still logged; omit from log keeps it out; send-to log writes only the text", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "gone", match: "gone", omit_from_output: true });
      core.model.triggers.add({ name: "quiet", match: "quiet", omit_from_log: true });
      core.model.triggers.add({ name: "tolog", match: "tolog", send: "sent: %0", send_to: 6 });
      core.model.options.setAlpha("log_line_preamble_output", "> ");
    },
  });
  h.mud("gone\nquiet\ntolog\n");
  assert.equal(file(h), "> gone\nsent: tolog\n> tolog\n");
});

test("a note a trigger's script writes for an omitted line is logged once, and only when notes are logged", () => {
  const h = harness({
    world(core, scripts) {
      core.model.triggers.add({
        name: "gone",
        match: "gone",
        omit_from_output: true,
        send_to: 12,
        send: "note",
      });
      scripts.onChunk(null, () => core.note("noted", { fore: 0x0000ff, back: 0, flags: 0 }));
    },
  });
  h.mud("gone\n");
  assert.equal(file(h), "gone\n");
  h.core.model.options.setNumber("log_notes", 1);
  h.mud("gone\nafter\n");
  assert.equal(file(h), "gone\nnoted\ngone\nafter\n");
  h.core.model.triggers.update("gone", { omit_from_log: true });
  h.mud("gone\n");
  assert.equal(file(h), "gone\nnoted\ngone\nafter\nnoted\n");
});

test("HTML logs: the text made HTML-safe; in colour, each style in a font and a span off black", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("log_html", 1);
    },
  });
  h.core.model.options.setNumber("log_notes", 1);
  h.core.note("a < b", { fore: 0xffffff, back: 0, flags: 0 });
  assert.equal(file(h), "a &lt; b\n");
  h.core.model.options.setNumber("log_in_colour", 1);
  h.core.tell("red", { fore: 0x0000ff, back: 0, flags: 0 });
  h.core.tell("&blue", { fore: 0xff0000, back: 0x00ff00, flags: 2 });
  h.core.note("", { fore: 0xff0000, back: 0x00ff00, flags: 2 });
  assert.equal(
    file(h),
    'a &lt; b\n<font color="#FF0000">red</font><font color="#0000FF">' +
      '<span style="color: #0000FF; background: #00FF00"><u>&amp;blue</u>\n</span></font>',
  );
});

test("commands in an HTML colour log take the echo colour", () => {
  const h = harness({
    world(core) {
      const o = core.model.options;
      o.setNumber("log_html", 1);
      o.setNumber("log_in_colour", 1);
      o.setNumber("log_input", 1);
      o.setNumber("echo_colour", 2);
    },
  });
  h.type("say <hi>");
  const colour = h.core.model.customText[1] ?? 0;
  const hex = [colour & 0xff, (colour >> 8) & 0xff, (colour >> 16) & 0xff]
    .map((n) => n.toString(16).toUpperCase().padStart(2, "0"))
    .join("");
  assert.equal(file(h), `<font color="#${hex}">say &lt;hi&gt;</font>\n`);
});

test("a raw log has the bytes from the MUD and nothing else", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("log_raw", 1);
      core.model.options.setNumber("log_notes", 1);
      core.model.options.setAlpha("log_file_postamble", "bye");
    },
  });
  h.mud("one\r\ntwo\n");
  h.core.note("note", { fore: 0xffffff, back: 0, flags: 0 });
  h.core.simulate("simulated\n");
  h.core.closeLog();
  assert.equal(file(h), "one\r\ntwo\n");
});

test("the automatic log opens at connect with its preambles and closes at disconnect with its postamble", () => {
  const h = harness({
    log: false,
    connect: false,
    world(core) {
      const o = core.model.options;
      o.setAlpha("name", "W");
      o.setAlpha("auto_log_file_name", "%N.txt");
      o.setAlpha("log_file_preamble", "Start %Y%nline two");
      o.setAlpha("log_file_postamble", "End %H");
    },
  });
  h.clock.time = LOCAL;
  h.core.submit({ kind: "connected" });
  h.loop.run();
  assert.equal(h.core.logOpen, true);
  h.mud("text\n");
  h.core.submit({ kind: "disconnected" });
  h.loop.run();
  assert.equal(h.core.logOpen, false);
  const heading = "W - Tuesday, December 08, 2026, 3:04 PM";
  assert.equal(
    h.logWriter.files.get("W.txt"),
    `Start 2026\nline two\n\n${heading}\n${"-".repeat(heading.length)}\n\ntext\nEnd 15\n`,
  );
});

test("an automatic log that cannot be opened is reported in the output", () => {
  const h = harness({
    log: false,
    connect: false,
    world(core) {
      core.model.options.setAlpha("auto_log_file_name", "bad:%Y");
    },
  });
  h.clock.time = LOCAL;
  h.core.submit({ kind: "connected" });
  h.loop.run();
  assert.equal(h.core.logOpen, false);
  assert.ok(h.take().some((t) => t.includes('Could not open log file "bad:2026"')));
});

test("a write that fails closes the log and is reported", () => {
  const h = harness();
  h.take();
  h.logWriter.failWrites = true;
  h.mud("lost\n");
  assert.equal(h.core.logOpen, false);
  assert.ok(
    h.take().some((t) => t.includes('An error occurred writing to log file "harness.log"')),
  );
});

test("every two minutes the log is closed and opened again for appending", () => {
  const h = harness();
  h.logWriter.opens.length = 0;
  h.loop.advance(60_000, 1000);
  assert.deepEqual(h.logWriter.opens, []);
  h.loop.advance(61_000, 1000);
  assert.deepEqual(h.logWriter.opens, ["harness.log a+"]);
  assert.equal(h.core.logOpen, true);
});

test("closing the world closes the log, with its postamble", () => {
  const h = harness({
    world(core) {
      core.model.options.setAlpha("log_file_postamble", "closed");
    },
  });
  h.core.submit({ kind: "close" });
  h.loop.run();
  assert.equal(h.core.logOpen, false);
  assert.equal(file(h), "closed\n");
});

// File > Log Session (doc.cpp `OnFileLogsession`), against the core's real buffer.

/** The dialog's answer, with this test's defaults. */
function choice(
  h: ReturnType<typeof harness>,
  over: Partial<Parameters<typeof h.core.logSession>[0]> = {},
): Parameters<typeof h.core.logSession>[0] {
  return {
    name: "s.txt",
    append: false,
    lines: 0,
    linesThen: h.core.buffer.count(),
    worldName: false,
    preamble: "",
    output: true,
    commands: true,
    notes: true,
    ...over,
  };
}

test("Log Session: the comment, the world's name over hyphens, then n + 1 earlier lines by kind", () => {
  const h = harness({
    log: false,
    world(core) {
      const o = core.model.options;
      o.setAlpha("name", "W");
      o.setAlpha("log_line_preamble_output", "[%H] ");
      o.setAlpha("log_line_postamble_output", " <");
      o.setAlpha("log_line_preamble_input", "> ");
      o.setAlpha("log_line_preamble_notes", "N: ");
      o.setAlpha("log_line_postamble_notes", "%n.");
    },
  });
  h.clock.time = LOCAL;
  h.mud("one\ntwo\n");
  h.core.note("a note", { fore: 0xffffff, back: 0, flags: 0 });
  h.type("look");
  h.mud("three\n");
  // The newest line is still being written: asking for 4 reaches back to "two".
  assert.equal(
    h.core.logSession(choice(h, { lines: 4, worldName: true, preamble: "Hi %Y%nthere\r\n" })),
    0,
  );
  const heading = "W - Tuesday, December 08, 2026, 3:04 PM";
  assert.equal(
    file(h, "s.txt"),
    `Hi 2026\nthere\n\n${heading}\n${"-".repeat(heading.length)}\n\n` +
      "[15] two <\nN: a note\n.\n> look\n[15] three <\n",
  );
  assert.equal(h.logWriter.flushes, 1, "flushed once written");
  assert.deepEqual(h.output.logChanges, ["open s.txt"]);
  // The choices of what to log stay as the world's options.
  assert.equal(h.core.model.options.num("log_input"), 1);
  assert.equal(h.core.model.options.num("log_notes"), 1);
});

test("Log Session: notes and commands left out when not logged; MUD lines only if logged as they came", () => {
  const h = harness({ log: false });
  h.mud("kept\n");
  h.core.model.options.setNumber("log_output", 0);
  h.mud("not logged then\n");
  h.core.note("a note", { fore: 0xffffff, back: 0, flags: 0 });
  h.type("look");
  assert.equal(
    h.core.logSession(choice(h, { lines: 100, commands: false, notes: false, output: true })),
    0,
  );
  assert.equal(file(h, "s.txt"), "kept\n");
  assert.equal(h.core.model.options.num("log_output"), 1);
  assert.equal(h.core.model.options.num("log_input"), 0);
});

test("Log Session: lines that came while the dialog was up are added to those asked for", () => {
  const h = harness({ log: false });
  h.mud("a\nb\n");
  const then = h.core.buffer.count();
  h.mud("c\nd\n");
  assert.equal(h.core.logSession(choice(h, { lines: 1, linesThen: then })), 0);
  assert.equal(file(h, "s.txt"), "b\nc\nd\n");
});

test("Log Session: appending puts a blank line before the heading; a name without an extension gets .txt", () => {
  const h = harness({ log: false, world: (core) => core.model.options.setAlpha("name", "W") });
  h.clock.time = LOCAL;
  h.logWriter.files.set("old.txt", "before\n");
  assert.equal(h.core.logSession(choice(h, { name: "old", append: true, worldName: true })), 0);
  const heading = "W - Tuesday, December 08, 2026, 3:04 PM";
  assert.equal(file(h, "old.txt"), `before\n\n${heading}\n${"-".repeat(heading.length)}\n\n`);
  assert.deepEqual(h.logWriter.opens, ["old.txt a+", "old.txt a+"]);
});

test("Log Session in HTML and in colour: each style in a font, a new line per physical line", () => {
  const h = harness({
    log: false,
    world(core) {
      const o = core.model.options;
      o.setAlpha("name", "<W>");
      o.setNumber("wrap_column", 20);
      o.setNumber("log_html", 1);
      o.setAlpha("log_line_preamble_output", "<p>");
      o.setAlpha("log_line_postamble_output", "</p>");
    },
  });
  h.clock.time = LOCAL;
  h.mud("\x1b[31mred\x1b[0m & <b> plain words that go on past the column\n");
  assert.equal(h.core.logSession(choice(h, { lines: 3, worldName: true, append: true })), 0);
  const heading = "<W> - Tuesday, December 08, 2026, 3:04 PM";
  assert.equal(
    file(h, "s.txt"),
    `<br>\n&lt;W&gt; - Tuesday, December 08, 2026, 3:04 PM<br>\n${"-".repeat(heading.length)}` +
      "<br><br><p>red &amp; &lt;b&gt; plain words that go on past the column</p>\n",
  );
  h.core.closeLog();
  h.core.model.options.setNumber("log_in_colour", 1);
  assert.equal(h.core.logSession(choice(h, { name: "c.txt", lines: 3 })), 0);
  assert.equal(
    file(h, "c.txt"),
    '<p><font color="#800000">red</font><font color="#C0C0C0"> &amp; &lt;b&gt; plain</font>\n' +
      '<font color="#C0C0C0"> words that go on</font>\n' +
      '<font color="#C0C0C0"> past the column</font>\n</p>',
  );
});

test("Log Session on a raw log writes nothing but what comes from the MUD; a file that cannot open", () => {
  const h = harness({ log: false, world: (core) => core.model.options.setNumber("log_raw", 1) });
  h.mud("before\n");
  assert.equal(
    h.core.logSession(choice(h, { lines: 10, worldName: true, preamble: "x", notes: false })),
    0,
  );
  assert.equal(file(h, "s.txt"), "");
  assert.equal(h.core.model.options.num("log_notes"), 0, "unchanged: a raw log has no dialog");
  h.mud("after\n");
  assert.equal(file(h, "s.txt"), "after\n");
  assert.equal(h.core.logSession(choice(h, { name: "t.txt" })), 30015, "already open");
  h.core.closeLog();
  assert.equal(h.core.logSession(choice(h, { name: "bad:x" })), 30013);
  assert.equal(h.core.logOpen, false);
  assert.equal(h.core.logName, "bad:x.txt", "the name is kept, as m_logfile_name is");
  assert.deepEqual(h.output.logChanges, ["open s.txt", "closed s.txt"]);
});

test("the suggested name: the automatic name through its time format, or the world's name in the log folder", () => {
  const h = harness({
    log: false,
    world: (core) => core.model.options.setAlpha("name", 'My <World>: "a/b\\c" #1%;|?'),
  });
  h.clock.time = LOCAL;
  assert.equal(h.core.logSessionStart(false).name, "C:\\MUSHclient\\logs\\My World abc 1 log.txt");
  h.core.model.options.setAlpha("auto_log_file_name", "%L%Y-%m-%d");
  assert.equal(h.core.logSessionStart(true).name, "C:\\MUSHclient\\logs\\2026-12-08.txt");
  h.core.model.options.setAlpha("auto_log_file_name", "x.log");
  const start = h.core.logSessionStart(true);
  assert.equal(start.name, "x.log");
  assert.equal(start.append, true);
  assert.equal(start.lines, h.core.buffer.count());
  assert.equal(start.raw, false);
  assert.equal(start.worldName, true);
  assert.equal(start.output, true);
  assert.equal(start.commands, false);
  assert.equal(start.notes, false);
});

test("the core says when the log opens and closes, whoever does it, once per change", () => {
  const h = harness({
    log: false,
    connect: false,
    world(core) {
      core.model.options.setAlpha("auto_log_file_name", "auto.txt");
    },
  });
  const changes = h.output.logChanges;
  assert.equal(h.core.openLog("a.txt", false), 0);
  assert.equal(h.core.openLog("b.txt", false), 30015);
  assert.equal(h.core.closeLog(), 0);
  assert.equal(h.core.closeLog(), 30014);
  assert.deepEqual(changes, ["open a.txt", "closed a.txt"]);
  // The automatic log at connect and disconnect.
  h.core.submit({ kind: "connected" });
  h.loop.run();
  h.core.submit({ kind: "disconnected" });
  h.loop.run();
  assert.deepEqual(changes.slice(2), ["open auto.txt", "closed auto.txt"]);
  // The flush every two minutes closes and opens again without a word; a write that fails closes it.
  assert.equal(h.core.openLog("c.txt", false), 0);
  h.loop.advance(121_000, 1000);
  assert.equal(h.core.logOpen, true);
  h.logWriter.failWrites = true;
  h.core.simulate("lost\n");
  assert.equal(h.core.logOpen, false);
  assert.deepEqual(changes.slice(4), ["open c.txt", "closed c.txt"]);
});

test("Wrap Output turns the world's wrap over; No Command Echo the player's echo-off cause", () => {
  const h = harness({ log: false });
  const o = h.core.model.options;
  assert.equal(o.num("wrap"), 1);
  h.core.toggleWrap();
  assert.equal(o.num("wrap"), 0);
  assert.equal(h.core.model.modified, true);
  h.core.toggleWrap();
  assert.equal(o.num("wrap"), 1);
  assert.equal(h.core.facts.noEcho, false);
  h.core.toggleNoEcho();
  assert.equal(h.core.facts.noEcho, false, "the MUD's cause is untouched");
  assert.equal(h.core.facts.playerNoEcho, true);
  h.core.toggleNoEcho();
  assert.equal(h.core.facts.playerNoEcho, false);
  assert.deepEqual(h.output.echoes, [], "nothing typed became secret");
});
