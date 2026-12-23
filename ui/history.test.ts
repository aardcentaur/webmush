// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The input line: history keys, what typing does to them, sending, Escape
// and the keypad, as MUSHclient's command window behaves with a new world's
// defaults and with its options turned on.

import assert from "node:assert/strict";
import { test } from "node:test";
import { asciiBytes } from "./text.ts";
import type { Outcome } from "./history.ts";
import {
  CommandHistory,
  commandOptionsFrom,
  DEFAULT_COMMAND_OPTIONS,
  keypadCommand,
} from "./history.ts";

/** Plays the outcome as the input line would, answering any question with `reply`. */
function line(h: CommandHistory, reply = true) {
  let text = "";
  const asked: string[] = [];
  const play = (o: Outcome): void => {
    if (o.kind === "set") text = o.text;
    else if (o.kind === "confirm") {
      asked.push(`${o.current} -> ${o.replacement}`);
      play(o.answer(reply));
    }
  };
  return {
    get text() {
      return text;
    },
    asked,
    type(t: string) {
      text = t;
      h.typed();
    },
    up: () => play(h.previous(text)),
    down: () => play(h.next(text)),
    altUp: () => play(h.altPrevious(text)),
    altDown: () => play(h.altNext(text)),
    send: () => play(h.sent(text)),
    escape: () => play(h.escape(text)),
  };
}

function withHistory(entries: string[], options = {}) {
  const h = new CommandHistory(options);
  const l = line(h);
  for (const e of entries) {
    l.type(e);
    l.send();
  }
  return { h, l };
}

test("sending clears the line and records it, but not an empty line or a repeat of the last", () => {
  const { h, l } = withHistory(["north", "look", "look", ""]);
  assert.deepEqual(h.entries, ["north", "look"]);
  assert.equal(l.text, "");
});

test("stacked commands go into the history as typed, in one entry", () => {
  const { h } = withHistory(["n;e;look"]);
  assert.deepEqual(h.entries, ["n;e;look"]);
});

test("up walks back to the oldest, then clears the line; down walks forward and clears below the newest", () => {
  const { l } = withHistory(["a", "b", "c"]);
  l.up();
  assert.equal(l.text, "c");
  l.up();
  assert.equal(l.text, "b");
  l.up();
  assert.equal(l.text, "a");
  l.up();
  assert.equal(l.text, "", "past the oldest the line is cleared");
  l.up();
  assert.equal(l.text, "", "at the top without wrapping, up stays empty");
  l.down();
  assert.equal(l.text, "a", "down from the top starts at the oldest");
  l.down();
  l.down();
  assert.equal(l.text, "c");
  l.down();
  assert.equal(l.text, "", "below the newest the line is cleared, nothing restored");
  l.down();
  assert.equal(l.text, "");
});

test("with arrow_keys_wrap the history wraps round", () => {
  const { l } = withHistory(["a", "b"], { arrowKeysWrap: true });
  l.up();
  l.up();
  assert.equal(l.text, "a");
  l.up();
  assert.equal(l.text, "");
  l.up();
  assert.equal(l.text, "b", "wrapped to the newest");
});

test("replacing typed text asks first (default); keeping it leaves the line and returns to the bottom", () => {
  const h = new CommandHistory();
  const keep = line(h, false);
  keep.type("north");
  keep.send();
  keep.type("half typed");
  keep.up();
  assert.deepEqual(keep.asked, ["half typed -> north"]);
  assert.equal(keep.text, "half typed");
  const yes = line(h, true);
  yes.type("half typed");
  yes.up();
  assert.equal(yes.text, "north");
  assert.deepEqual(h.entries, ["north"], "the typing is lost without save_deleted_command");
});

test("a recalled entry is not typing: moving on from it does not ask", () => {
  const { l } = withHistory(["a", "b"]);
  l.up();
  l.up();
  assert.deepEqual(l.asked, []);
});

test("save_deleted_command keeps the replaced typing in the history", () => {
  const { h, l } = withHistory(["a"], {
    saveDeletedCommand: true,
    confirmBeforeReplacingTyping: false,
  });
  l.type("draft");
  l.up();
  assert.equal(l.text, "a");
  assert.deepEqual(h.entries, ["a", "draft"]);
  assert.deepEqual(l.asked, []);
});

test("down while typing at the bottom asks, then clears the line", () => {
  const { l } = withHistory(["a"]);
  l.type("draft");
  l.down();
  assert.deepEqual(l.asked, ["draft -> "]);
  assert.equal(l.text, "");
});

test("the question shows at most 200 characters of each side", () => {
  const h = new CommandHistory();
  const l = line(h, false);
  l.type("x");
  l.send();
  l.type("y".repeat(300));
  l.up();
  assert.equal(l.asked[0], `${"y".repeat(200)} ... -> x`);
});

test("alt and arrows are the plain arrows unless partial recall is on", () => {
  const { l } = withHistory(["say hi", "look", "say bye"]);
  l.altUp();
  assert.equal(l.text, "say bye");
  l.altUp();
  assert.equal(l.text, "look");
});

test("partial recall: alt-up finds entries starting with the typing, ignoring case, skipping an exact repeat", () => {
  const { l } = withHistory(["say hi", "look", "Say bye", "say"], {
    altArrowRecallsPartial: true,
  });
  l.type("say");
  l.altUp();
  assert.equal(l.text, "Say bye", "the exact 'say' is skipped");
  l.altUp();
  assert.equal(l.text, "say hi");
  l.altUp();
  assert.equal(l.text, "", "past the oldest match the line is cleared");
  l.type("say");
  l.altDown();
  assert.equal(l.text, "say hi", "alt-down from fresh typing starts at the oldest");
  l.altDown();
  assert.equal(l.text, "Say bye");
});

test("arrow_recalls_partial makes the plain arrows match on the typing", () => {
  const { l } = withHistory(["kill orc", "look", "kill rat"], { arrowRecallsPartial: true });
  l.type("ki");
  l.up();
  assert.equal(l.text, "kill rat");
  l.up();
  assert.equal(l.text, "kill orc");
  assert.deepEqual(l.asked, [], "partial recall replaces without asking, as MUSHclient's does");
});

test("auto_repeat keeps the sent line, selected, and up skips the entry already shown", () => {
  const h = new CommandHistory({ autoRepeat: true });
  const seen: Outcome[] = [];
  h.typed();
  seen.push(h.sent("a"));
  h.typed();
  seen.push(h.sent("b"));
  assert.deepEqual(seen[1], { kind: "set", text: "b", selectAll: true });
  const up = h.previous("b");
  assert.deepEqual(up, { kind: "set", text: "a", selectAll: false });
});

test("with auto_repeat up does not skip the newest entry when the player typed something else", () => {
  const { l } = withHistory(["a", "b"], { autoRepeat: true, confirmBeforeReplacingTyping: false });
  l.type("x");
  l.up();
  assert.equal(l.text, "b");
});

test("with auto_repeat up does not skip the newest entry when the player typed it again", () => {
  const { l } = withHistory(["a", "b"], { autoRepeat: true, confirmBeforeReplacingTyping: false });
  l.type("b");
  l.up();
  assert.equal(l.text, "b");
});

test("with auto_repeat up does not skip the newest entry when a link put other text in the line", () => {
  const { h } = withHistory(["a", "b"], { autoRepeat: true });
  assert.deepEqual(h.prompted("b", "x"), { kind: "set", text: "x", selectAll: false });
  assert.deepEqual(h.previous("x"), { kind: "set", text: "b", selectAll: false });
});

test("the history keeps at most history_lines entries", () => {
  const { h } = withHistory(["a", "b", "c"], { historyLines: 2 });
  assert.deepEqual(h.entries, ["b", "c"]);
});

test("Escape does nothing by default; with escape_deletes_input it clears, saving with save_deleted_command", () => {
  const off = withHistory([]);
  off.l.type("draft");
  off.l.escape();
  assert.equal(off.l.text, "draft");
  const on = withHistory(["a"], { escapeDeletesInput: true, saveDeletedCommand: true });
  on.l.type("draft");
  on.l.escape();
  assert.equal(on.l.text, "");
  assert.deepEqual(on.h.entries, ["a", "draft"]);
});

test("the keypad sends MUSHclient's commands with Num Lock on and no modifier, and leaves the history at the bottom", () => {
  const o = DEFAULT_COMMAND_OPTIONS;
  assert.equal(keypadCommand(o, { code: "Numpad8", key: "8", modified: false }), "north");
  assert.equal(keypadCommand(o, { code: "Numpad5", key: "5", modified: false }), "WHO");
  assert.equal(keypadCommand(o, { code: "NumpadAdd", key: "+", modified: false }), "down");
  assert.equal(keypadCommand(o, { code: "Numpad8", key: "ArrowUp", modified: false }), null);
  assert.equal(keypadCommand(o, { code: "Numpad8", key: "8", modified: true }), null);
  assert.equal(keypadCommand(o, { code: "Digit8", key: "8", modified: false }), null);
  assert.equal(
    keypadCommand({ ...o, keypadEnable: false }, { code: "Numpad8", key: "8", modified: false }),
    null,
  );
  const { h, l } = withHistory(["a", "b"]);
  l.up();
  h.keypadSent();
  l.up();
  assert.equal(l.text, "b", "after a keypad command up starts again from the newest");
});

test("the keypad uses the world's strings, and Ctrl the world's Ctrl strings when they are set", () => {
  const o = commandOptionsFrom({
    "keypad:8": asciiBytes("run north"),
    "keypad:Ctrl+5": asciiBytes("score"),
  });
  assert.equal(keypadCommand(o, { code: "Numpad8", key: "8", modified: false }), "run north");
  assert.equal(keypadCommand(o, { code: "Numpad2", key: "2", modified: false }), "south");
  assert.equal(
    keypadCommand(o, { code: "Numpad5", key: "5", modified: false, ctrl: true }),
    "score",
  );
  assert.equal(
    keypadCommand(o, { code: "NumpadAdd", key: "+", modified: false, ctrl: true }),
    null,
    "an empty Ctrl string leaves Ctrl and plus to the browser",
  );
  assert.equal(keypadCommand(o, { code: "Numpad5", key: "5", modified: true, ctrl: true }), null);
  const utf8 = commandOptionsFrom({ "keypad:0": new TextEncoder().encode("café") }, "utf-8");
  assert.equal(utf8.keypad["0"], "café");
});

test("the options are read from a world's values by MUSHclient's names, defaults for the rest", () => {
  const o = commandOptionsFrom({ arrow_keys_wrap: 1, auto_repeat: true, history_lines: 3 });
  assert.equal(o.arrowKeysWrap, true);
  assert.equal(o.autoRepeat, true);
  assert.equal(o.historyLines, 20, "kept within MUSHclient's range of 20 to 5000");
  assert.equal(o.confirmBeforeReplacingTyping, true);
  assert.equal(commandOptionsFrom({ history_lines: 99999 }).historyLines, 5000);
});

const SAVING = {
  escapeDeletesInput: true,
  saveDeletedCommand: true,
  confirmBeforeReplacingTyping: false,
};

test("dropping the oldest entry while it is shown leaves the history at the top", () => {
  const { h, l } = withHistory(["a", "b"], { ...SAVING, historyLines: 2 });
  l.up();
  l.up();
  l.type("c");
  l.escape();
  assert.deepEqual(h.entries, ["b", "c"]);
  l.up();
  assert.equal(l.text, "");
  l.down();
  assert.equal(l.text, "b");
});

test("dropping the oldest entry keeps the position on the entry shown", () => {
  const down = withHistory(["a", "b", "c"], { ...SAVING, historyLines: 3 });
  down.l.up();
  down.l.up();
  down.l.type("d");
  down.l.escape();
  down.l.down();
  assert.equal(down.l.text, "c");
  const up = withHistory(["a", "b", "c"], { ...SAVING, historyLines: 3 });
  up.l.up();
  up.l.type("d");
  up.l.escape();
  up.l.up();
  assert.equal(up.l.text, "b");
});

test("when saving the typed text drops the oldest entry as it is recalled, the history is left at the top", () => {
  const { h, l } = withHistory(["a", "b"], { ...SAVING, historyLines: 2 });
  l.up();
  l.type("c");
  l.up();
  assert.equal(l.text, "a");
  assert.deepEqual(h.entries, ["b", "c"]);
  l.down();
  assert.equal(l.text, "b");
});
