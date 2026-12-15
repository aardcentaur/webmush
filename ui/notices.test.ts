// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The notices beside the output: what stays and what goes by itself, repeats
// counted, plugins that did not load and a plugin's script errors grouped,
// dismissal remembered, and what the folded area shows.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION as V } from "../protocol/envelope.ts";
import type { Notice } from "../protocol/session.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import {
  actionLabel,
  changeMessage,
  fileKey,
  folded,
  messageLifetime,
  NoticeBoard,
  noticeFromEngine,
  noticeTimes,
  outcomeTone,
  PASSING_MS,
  PAST_KEPT,
} from "./notices.ts";

const b = (s: string): Uint8Array => new TextEncoder().encode(s);

const plugin = { id: "abc123", name: b("Mapper") };

function scriptError(item: string, message: string, owner: typeof plugin | null = plugin): Notice {
  return {
    notice: "scriptError",
    source: { plugin: owner, item: { type: "callback", name: b(item) } },
    message: b(message),
    traceback: b("stack traceback:\n\t[C]: in function 'error'"),
  };
}

function notLoaded(file: string, why: string): Notice {
  return {
    notice: "pluginNotLoaded",
    report: {
      file: b(file),
      failure: { file: b(file), line: 3, type: b("Error"), message: b(why) },
      warnings: [],
    },
  };
}

const add = (board: NoticeBoard, n: Notice, at = 0): boolean =>
  board.add(noticeFromEngine(n, "windows-1252"), at);

test("a script error folds to where it was; its message and traceback wait in the detail", () => {
  const board = new NoticeBoard();
  add(board, scriptError("OnPluginInstall", "attempt to index a nil value"));
  const [n] = board.shown;
  assert.equal(n?.text, "Script error in plugin “Mapper”, callback “OnPluginInstall”.");
  assert.match(n?.detail ?? "", /^attempt to index a nil value\nstack traceback:/);
  assert.equal(n?.lasting, true);
});

test("the same script error again is one notice with a count, moved to the newest", () => {
  const board = new NoticeBoard();
  add(board, scriptError("OnPluginInstall", "boom"), 0);
  board.add({ kind: "saved", text: "Saved.", detail: null, key: "saved", lasting: false }, 1);
  for (let t = 2; t < 6; t++) add(board, scriptError("OnPluginInstall", "boom"), t);
  assert.equal(board.shown.length, 2);
  const newest = board.shown.at(-1);
  assert.equal(newest?.kind, "scriptError");
  assert.equal(newest?.count, 5);
  assert.equal(noticeTimes(newest!), "5 times");
  assert.equal(newest?.at, 5);
});

test("several script errors of one plugin are one notice, each still readable", () => {
  const board = new NoticeBoard();
  add(board, scriptError("OnPluginInstall", "first"));
  add(board, scriptError("OnPluginScreendraw", "second"));
  add(board, scriptError("OnPluginScreendraw", "second"));
  add(board, scriptError("OnWorld", "elsewhere", null));
  assert.equal(board.shown.length, 2);
  const group = board.shown[0];
  assert.equal(group?.text, "2 script errors in plugin “Mapper”.");
  assert.equal(group?.detail, null);
  assert.equal(noticeTimes(group!), "", "a group's line says its count in its headline");
  assert.deepEqual(
    group?.parts.map((p) => [p.text, p.count]),
    [
      ["Script error in plugin “Mapper”, callback “OnPluginInstall”.", 1],
      ["Script error in plugin “Mapper”, callback “OnPluginScreendraw”.", 2],
    ],
  );
  assert.match(group?.parts[1]?.detail ?? "", /^second\nstack traceback:/);
  assert.equal(board.shown[1]?.text, "Script error in the world's callback “OnWorld”.");
});

test("a dismissed script error stays quiet when it comes again, until the world opens again", () => {
  const board = new NoticeBoard();
  add(board, scriptError("tick", "boom"));
  const id = board.shown[0]!.id;
  board.dismiss(id);
  assert.deepEqual(board.shown, []);
  assert.equal(add(board, scriptError("tick", "boom")), false);
  assert.equal(board.quieted, 1);
  assert.equal(add(board, scriptError("tick", "another message")), true);
  board.dismissAll();
  assert.equal(add(board, scriptError("tick", "another message")), false);
  board.worldOpening();
  assert.equal(add(board, scriptError("tick", "boom")), true);
});

test("plugins that did not load are one notice that opens the Plugins tab", () => {
  const board = new NoticeBoard();
  add(board, notLoaded("C:\\MUSHclient\\worlds\\plugins\\a.xml", "bad"));
  const one = board.shown[0];
  assert.equal(one?.text, "The plugin worlds\\plugins\\a.xml did not load: bad (line 3).");
  assert.equal(actionLabel(one!.action), "Show why");
  add(board, notLoaded("C:\\MUSHclient\\worlds\\plugins\\b.xml", "worse"));
  add(board, notLoaded("C:\\MUSHclient\\worlds\\plugins\\c.xml", "worst"));
  assert.equal(board.shown.length, 1);
  assert.equal(board.shown[0]?.text, "3 plugins did not load: a.xml, b.xml, c.xml.");
  assert.equal(board.shown[0]?.count, 3);
});

test("a plugin failing again in the same opening replaces its part rather than repeating", () => {
  const board = new NoticeBoard();
  add(board, notLoaded("C:\\MUSHclient\\worlds\\plugins\\a.xml", "bad"));
  add(board, notLoaded("C:\\MUSHclient\\worlds\\plugins\\b.xml", "bad"));
  add(board, scriptError("OnPluginInstall", "needs a.xml"));
  // Loaded again by another plugin's script, its path spelled differently.
  add(board, notLoaded("c:/mushclient/worlds/plugins/A.xml", "bad"));
  add(board, notLoaded("worlds\\plugins\\a.xml", "bad"));
  const group = board.shown.find((n) => n.kind === "pluginNotLoaded");
  assert.equal(board.shown.length, 2);
  assert.equal(group?.parts.length, 2);
  assert.ok(group?.parts.every((p) => p.count === 1));
  // Dismissed, the same failure stays quiet; a different reason is news.
  board.dismiss(group!.id);
  assert.equal(add(board, notLoaded("C:\\MUSHclient\\worlds\\plugins\\a.xml", "bad")), false);
  assert.equal(add(board, notLoaded("C:\\MUSHclient\\worlds\\plugins\\a.xml", "new")), true);
  // The next opening is a new attempt: a failure is told again, in the notice still showing.
  board.worldOpening();
  assert.equal(add(board, notLoaded("C:\\MUSHclient\\worlds\\plugins\\a.xml", "bad")), true);
  assert.equal(board.shown.filter((n) => n.kind === "pluginNotLoaded").length, 1);
  assert.equal(add(board, notLoaded("C:\\MUSHclient\\worlds\\plugins\\a.xml", "bad")), true);
  assert.equal(board.shown.filter((n) => n.kind === "pluginNotLoaded")[0]?.parts.length, 1);
});

test("a plugin file is the same file however its path is spelled", () => {
  assert.equal(
    fileKey("worlds\\plugins\\X.xml"),
    fileKey("C:\\MUSHclient\\worlds\\plugins\\x.xml"),
  );
  assert.equal(fileKey("c:/MUSHclient/worlds/plugins/x.xml"), "worlds\\plugins\\x.xml");
  assert.notEqual(fileKey("worlds\\plugins\\x.xml"), fileKey("worlds\\plugins\\y.xml"));
});

test("the world file's warnings are one notice that shows them", () => {
  const board = new NoticeBoard();
  add(board, {
    notice: "worldWarnings",
    report: {
      file: b("C:\\MUSHclient\\worlds\\x.mcl"),
      failure: null,
      warnings: [{ file: b("x.mcl"), line: 9, type: b("trigger not loaded"), message: b("bad") }],
    },
  });
  const n = board.shown[0];
  assert.equal(actionLabel(n!.action), "Show them");
  assert.match(n?.text ?? "", /gave 1 warning as it opened/);
  assert.match(n?.detail ?? "", /x\.mcl, line 9: bad/);
});

test("confirmations go by themselves and are kept as past ones; problems stay", () => {
  const board = new NoticeBoard();
  add(board, { notice: "stopped", source: { plugin, item: { type: "alias", name: b("go") } } }, 0);
  add(
    board,
    {
      notice: "disabled",
      source: { plugin, item: { type: "alias", name: b("go") } },
      because: "stopped",
    },
    10,
  );
  add(
    board,
    {
      notice: "disabled",
      source: { plugin, item: { type: "timer", name: b("t") } },
      because: "module-died",
    },
    20,
  );
  board.add(
    { kind: "saveFailed", text: "No.", detail: null, key: "saveFailed", lasting: true },
    30,
  );
  assert.equal(board.nextExpiry(), PASSING_MS);
  assert.equal(board.expire(PASSING_MS - 1), false);
  assert.equal(board.expire(PASSING_MS + 10), true);
  assert.deepEqual(
    board.shown.map((n) => n.kind),
    ["disabled", "saveFailed"],
  );
  assert.ok(board.shown.every((n) => n.lasting && n.expires === null));
  assert.deepEqual(
    board.past.map((n) => n.kind),
    ["stopped", "disabled"],
  );
  assert.equal(board.nextExpiry(), null);
  for (let i = 0; i < 10; i++) {
    board.add({ kind: "saved", text: `Saved ${i}`, detail: null, key: null, lasting: false }, 100);
  }
  board.expire(100 + PASSING_MS);
  assert.equal(board.past.length, PAST_KEPT);
  assert.equal(board.past.at(-1)?.text, "Saved 9");
});

test("a confirmation that comes again waits its full time from the last one", () => {
  const board = new NoticeBoard();
  const saved = { kind: "saved", text: "Saved.", detail: null, key: "saved", lasting: false };
  board.add({ ...saved, kind: "saved" }, 0);
  board.add({ ...saved, kind: "saved" }, 5000);
  assert.equal(board.nextExpiry(), 5000 + PASSING_MS);
});

test("folded: nothing for no notices; the newest and how many more", () => {
  assert.equal(folded([]), null);
  const board = new NoticeBoard();
  board.add({ kind: "saved", text: "one", detail: null, key: null, lasting: true }, 0);
  assert.deepEqual(
    [folded(board.shown)?.newest.text, folded(board.shown)?.more, folded(board.shown)?.moreText],
    ["one", 0, ""],
  );
  board.add({ kind: "saved", text: "two", detail: null, key: null, lasting: true }, 0);
  board.add({ kind: "saved", text: "three", detail: null, key: null, lasting: true }, 0);
  const f = folded(board.shown);
  assert.equal(f?.newest.text, "three");
  assert.equal(f?.moreText, "and 2 more");
  board.dismiss(f!.newest.id);
  assert.equal(folded(board.shown)?.newest.text, "two");
  board.dismissAll();
  assert.equal(folded(board.shown), null);
});

test("the page's notices: logged, counted, dismissed, gone by themselves, reset as a world opens", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  const notify = (notice: Notice): void => core.receive({ version: V, kind: "notify", notice });
  notify(notLoaded("C:\\MUSHclient\\worlds\\plugins\\a.xml", "bad"));
  notify(scriptError("tick", "boom"));
  notify(scriptError("tick", "boom"));
  assert.equal(core.view.notices.length, 2);
  assert.equal(core.view.notices[1]?.count, 2);
  // Each one is in the debug log, with its detail, as it came.
  assert.equal(core.view.log.filter((l) => /^Script error/.test(l.text)).length, 2);
  assert.match(core.view.log.at(-1)?.text ?? "", /callback “tick”\.\nboom\nstack traceback/);
  core.stop(false);
  assert.equal(
    core.view.notices.at(-1)?.text,
    "Scripts cannot be stopped in this session: " + "there is no shared memory.",
  );
  assert.equal(core.nextNoticeExpiry, PASSING_MS);
  env.time = PASSING_MS;
  core.expireNotices();
  assert.equal(core.view.notices.length, 2);
  assert.equal(core.view.pastNotices.length, 1);
  core.dismissNotice(core.view.notices[1]!.id);
  notify(scriptError("tick", "boom"));
  assert.equal(core.view.notices.length, 1, "a dismissed script error stays quiet");
  assert.ok(core.view.log.filter((l) => /^Script error/.test(l.text)).length === 3);
  core.receive({
    version: V,
    kind: "status",
    world: { state: "opening", file: b("worlds/x.mcl"), progress: "" },
    connection: { state: "disconnected" },
    lines: 0,
  });
  assert.equal(core.view.notices.length, 1, "what still shows stays as a world opens");
  notify(scriptError("tick", "boom"));
  assert.equal(core.view.notices.length, 2, "a dismissed script error speaks again");
  core.dismissAllNotices();
  assert.deepEqual(core.view.notices, []);
  assert.ok(env.parts.includes("notices"));
});

test("a confirmation goes by itself and a failure stays, in the panels' message lines", () => {
  assert.equal(messageLifetime("done"), PASSING_MS);
  assert.equal(messageLifetime("problem"), null);
  assert.equal(messageLifetime("working"), null);
  assert.equal(outcomeTone(true, true), "done");
  assert.equal(outcomeTone(true, false), "problem", "changed but not saved is news");
  assert.equal(outcomeTone(false, false), "problem");
});

test("a change the player can see says nothing once made and saved; a refusal or an unsaved world is said", () => {
  assert.equal(changeMessage("Added the variable", { ok: true, saved: true }), null);
  assert.deepEqual(changeMessage("Enabled “x”", { ok: true, saved: false }), {
    text: "Enabled “x”, but the world could not be saved (see the notices).",
    tone: "problem",
  });
  assert.deepEqual(changeMessage("Deleted “x”", { ok: false, problem: "No such trigger." }), {
    text: "No such trigger.",
    tone: "problem",
  });
});
