// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// File > Log Session's rules (its dialog's checks, the close question, the
// status pane) and the log file's download when the connection closes, in
// the rules and through the page's core.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { ConnectionStatus, WorldStatus } from "../protocol/session.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import {
  checkLogDialog,
  closeLogQuestion,
  LOG_DIALOG,
  type LogDialogValues,
  LogDownloads,
  logNameProblem,
  logPaneText,
  NOT_LOGGING_OUTPUT,
  parseLines,
  replaceQuestion,
} from "./logsession.ts";
import { statusBarView } from "./statusbar.ts";
import { asciiBytes } from "./text.ts";

const V = PROTOCOL_VERSION;
const b = asciiBytes;

const VALUES: LogDialogValues = {
  lines: "120",
  preamble: "",
  output: true,
  commands: false,
  notes: false,
  append: false,
  worldName: true,
};

test("the dialog's words are MUSHclient's", () => {
  assert.equal(LOG_DIALOG.title, "Log game session");
  assert.equal(LOG_DIALOG.include, "Include:");
  assert.equal(LOG_DIALOG.lines, "lines from screen buffer in log file.");
  assert.equal(LOG_DIALOG.comment, "Comment to put in log file:");
  assert.deepEqual(
    [LOG_DIALOG.output, LOG_DIALOG.commands, LOG_DIALOG.notes],
    ["Log Output", "Log Commands", "Log Notes"],
  );
  assert.equal(LOG_DIALOG.append, "Append to existing log file");
  assert.equal(LOG_DIALOG.worldName, "Write world name to log file");
});

test("the dialog's checks: a whole number from 0 to 500000, then the question about output", () => {
  assert.deepEqual(checkLogDialog(VALUES), { kind: "ok", lines: 120 });
  assert.deepEqual(checkLogDialog({ ...VALUES, lines: " 0 " }), { kind: "ok", lines: 0 });
  assert.deepEqual(checkLogDialog({ ...VALUES, lines: "500000" }), { kind: "ok", lines: 500000 });
  for (const bad of ["", "abc", "1.5", "12x"]) {
    assert.deepEqual(
      checkLogDialog({ ...VALUES, lines: bad }),
      { kind: "problem", field: "lines", text: "Please enter an integer." },
      bad,
    );
  }
  for (const out of ["-1", "500001"]) {
    assert.deepEqual(checkLogDialog({ ...VALUES, lines: out }), {
      kind: "problem",
      field: "lines",
      text: "Please enter an integer between 0 and 500000.",
    });
  }
  // The count is checked before the question is asked.
  assert.equal(checkLogDialog({ ...VALUES, lines: "x", output: false }).kind, "problem");
  assert.deepEqual(checkLogDialog({ ...VALUES, output: false }), {
    kind: "ask",
    question: NOT_LOGGING_OUTPUT,
  });
  assert.equal(
    NOT_LOGGING_OUTPUT,
    "You are not logging output from the MUD - is this intentional?",
  );
  assert.deepEqual(checkLogDialog({ ...VALUES, output: false }, true), { kind: "ok", lines: 120 });
  assert.equal(parseLines("+7"), 7);
});

test("the close question, the replace question, the name's check and the LOG pane", () => {
  assert.equal(
    closeLogQuestion("C:\\MUSHclient\\logs\\W log.txt"),
    "Close log file C:\\MUSHclient\\logs\\W log.txt?",
  );
  assert.equal(replaceQuestion("a.txt"), "a.txt already exists. Do you want to replace it?");
  assert.equal(logNameProblem("  "), "Type a name for the log file.");
  assert.equal(logNameProblem("x"), null);
  assert.equal(logPaneText(true, true), "LOG");
  assert.equal(logPaneText(true, false), "");
  assert.equal(logPaneText(false, true), "");
  const pane = (logOpen: boolean) =>
    statusBarView({
      statusText: "",
      flyBy: null,
      world: { state: "open", file: b("w.mcl"), name: b("w"), encoding: "utf-8" },
      worldName: "w",
      connection: { state: "connected", since: 0 },
      frozen: false,
      atEnd: true,
      connectedFor: 0,
      lines: 1,
      logOpen,
      capsLock: false,
    }).log;
  assert.equal(pane(true), "LOG");
  assert.equal(pane(false), "");
});

const CONNECTED: ConnectionStatus = { state: "connected", since: 1 };
const CLOSED: ConnectionStatus = {
  state: "closed",
  reason: { kind: "mud-closed", code: 4000 },
  at: 2,
};
const text = (x: Uint8Array | null): string | null =>
  x === null ? null : new TextDecoder().decode(x);

test("the download: once per closed connection, only when a log was open while connected", () => {
  const d = new LogDownloads();
  // No log at all: nothing.
  assert.equal(d.connection(CONNECTED), null);
  assert.equal(d.connection({ state: "disconnected" }), null);
  // A log opened while connected, closed before the connection closes: downloaded once.
  d.connection(CONNECTED);
  d.log(true, b("C:\\a.txt"));
  d.log(false, b("C:\\a.txt"));
  assert.equal(text(d.connection(CLOSED)), "C:\\a.txt");
  assert.equal(d.connection(CLOSED), null, "the same close reported again");
  assert.equal(d.connection({ state: "disconnected" }), null);
  // A log open before connecting counts; the automatic log closing at disconnect too.
  d.log(true, b("C:\\b.txt"));
  assert.equal(d.connection({ state: "connecting" }), null);
  d.connection(CONNECTED);
  d.log(false, b("C:\\b.txt"));
  assert.equal(text(d.connection({ state: "disconnected" })), "C:\\b.txt");
  // A log closed before the connection: not this connection's.
  d.connection(CONNECTED);
  assert.equal(d.connection({ state: "disconnected" }), null);
  // Two logs in one connection: the last one, once.
  d.connection(CONNECTED);
  d.log(true, b("C:\\c.txt"));
  d.log(false, b("C:\\c.txt"));
  d.log(true, b("C:\\d.txt"));
  assert.equal(text(d.connection(CLOSED)), "C:\\d.txt");
  // A connection that never connected closes nothing, even with a log open.
  assert.equal(d.connection({ state: "connecting" }), null);
  assert.equal(d.connection(CLOSED), null);
});

const OPEN: WorldStatus = {
  state: "open",
  file: b("worlds\\w.mcl"),
  name: b("w"),
  encoding: "utf-8",
};

function page() {
  const env = new FakeEnv();
  const core = new PageCore(env);
  const status = (connection: ConnectionStatus, world: WorldStatus = OPEN) =>
    core.receive({ version: V, kind: "status", world, connection, lines: 1 });
  const effect = (e: Parameters<PageCore["onEffect"]>[0]) =>
    core.receive({ version: V, kind: "effect", effect: e });
  return { env, core, status, effect };
}

test("the page holds the log's state and the wrap option from the engine's effects", () => {
  const { env, core, status, effect } = page();
  status({ state: "disconnected" });
  effect({ effect: "logFile", open: true, path: b("C:\\x.txt") });
  assert.equal(core.view.logFile.open, true);
  assert.equal(text(core.view.logFile.path), "C:\\x.txt");
  assert.ok(env.parts.includes("toggles"));
  effect({ effect: "logFile", open: false, path: b("C:\\x.txt") });
  assert.equal(core.view.logFile.open, false);
  assert.equal(text(core.view.logFile.path), "C:\\x.txt", "kept after closing");
  // Wrap: the tick's state, and the options the Output page shows, follow it.
  core.view.worldOptions = { wrap: 1, wrap_column: 80 };
  effect({ effect: "wrapOutput", on: false });
  assert.equal(core.view.wrap, false);
  assert.deepEqual(core.view.worldOptions, { wrap: 0, wrap_column: 80 });
  assert.ok(env.parts.includes("options"));
  // The world closing forgets both.
  status({ state: "disconnected" }, { state: "none" });
  assert.equal(core.view.logFile.open, false);
  assert.equal(core.view.logFile.path.length, 0);
  assert.equal(core.view.wrap, true);
});

test("the page asks for the log file when a connection closes, only with the setting on", () => {
  const { env, core, status, effect } = page();
  const downloads = (): (string | null)[] => {
    const got: (string | null)[] = [];
    if (env.parts.includes("logDownload")) got.push(text(core.view.logToDownload));
    core.view.logToDownload = null;
    env.parts.length = 0;
    return got;
  };
  // Off (the default): nothing.
  status(CONNECTED);
  effect({ effect: "logFile", open: true, path: b("C:\\x.txt") });
  status(CLOSED);
  assert.deepEqual(downloads(), []);
  // On: one download, for the log open during the connection.
  core.downloadLog = true;
  status(CONNECTED);
  status(CLOSED);
  assert.deepEqual(downloads(), ["C:\\x.txt"]);
  status(CLOSED);
  assert.deepEqual(downloads(), [], "once per closed connection");
  effect({ effect: "logFile", open: false, path: b("C:\\x.txt") });
  status(CONNECTED);
  status({ state: "disconnected" });
  assert.deepEqual(downloads(), [], "no log was open during it");
});
