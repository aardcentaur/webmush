// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's own settings kept in this browser: a setting off unless kept as
// on, and a bar shown unless kept as off, each under its own key; the alias
// setting travels to the engine in the page state.

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMessage } from "../protocol/messages.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { ChoiceStore } from "./pagesettings.ts";
import { pageStateFrom, samePageState } from "./startup.ts";
import {
  ALIASES_UTF8_KEY,
  ALIASES_UTF8_LABEL,
  DefaultFlag,
  DOWNLOAD_LOG_KEY,
  DOWNLOAD_LOG_NOTE,
  Flag,
  HIDE_TYPING_KEY,
  HIDE_TYPING_LABEL,
  HIDE_TYPING_NOTE,
  KEEP_AWAKE_KEY,
  OFF,
  ON,
  SHOW_STATUS_BAR_KEY,
  SHOW_TOOLBAR_KEY,
  SHOW_WORLD_TOOLBAR_KEY,
  ShownFlag,
} from "./pagesettings.ts";

function memory(value: string | null = null): ChoiceStore & { value: string | null } {
  const store = {
    value,
    get: () => store.value,
    set: (v: string | null) => {
      store.value = v;
    },
  };
  return store;
}

test("a flag is off unless kept as on", () => {
  const store = memory();
  const f = new Flag(store);
  assert.equal(f.on, false);
  assert.equal(f.set(true), true);
  assert.equal(store.value, ON);
  assert.equal(f.set(true), false, "already on");
  assert.equal(new Flag(store).on, true);
  f.set(false);
  assert.equal(store.value, null);
  assert.equal(new Flag(null).on, false, "no storage: the default");
});

test("a bar is shown unless kept as off, and nothing is kept while it is shown", () => {
  const store = memory();
  const bar = new ShownFlag(store);
  assert.equal(bar.on, true);
  assert.equal(bar.set(false), true);
  assert.equal(store.value, OFF);
  assert.equal(new ShownFlag(store).on, false);
  assert.equal(bar.set(true), true);
  assert.equal(store.value, null);
  assert.equal(new ShownFlag(memory("something else")).on, true);
  assert.equal(new ShownFlag(null).on, true, "no storage: shown");
  const keys = [SHOW_TOOLBAR_KEY, SHOW_WORLD_TOOLBAR_KEY, SHOW_STATUS_BAR_KEY];
  assert.equal(new Set(keys).size, 3);
  for (const k of keys) assert.match(k, /^webmush\./);
});

test("a defaulted flag follows its default until the player chooses, then keeps on or off", () => {
  // Nothing kept: the default, which may arrive or change later.
  const store = memory();
  const f = new DefaultFlag(store);
  assert.equal(f.on, false);
  assert.equal(f.kept, false);
  assert.equal(f.setDefault(true), true, "the setting changed with the default");
  assert.equal(f.on, true);
  assert.equal(f.setDefault(true), false);
  assert.equal(store.value, null, "a default is never kept");
  // The player unticks: kept as off, which a default of on cannot undo.
  assert.equal(f.set(false), true);
  assert.equal(store.value, OFF);
  assert.equal(f.kept, true);
  assert.equal(f.setDefault(true), false);
  assert.equal(f.on, false);
  assert.equal(f.set(true), true);
  assert.equal(store.value, ON);
  assert.equal(f.setDefault(false), false);
  assert.equal(f.on, true);
  // What players have kept already: "on", or nothing.
  const on = new DefaultFlag(memory(ON));
  assert.equal(on.on, true);
  assert.equal(on.setDefault(false), false);
  assert.equal(on.on, true);
  const off = new DefaultFlag(memory(OFF), true);
  assert.equal(off.on, false);
  assert.equal(new DefaultFlag(memory(), true).on, true);
  assert.equal(new DefaultFlag(memory("something else")).on, false);
  assert.equal(new DefaultFlag(null).on, false, "no storage: the default");
});

test("the echo-off and log download settings: their words, and the key players have kept", () => {
  assert.equal(HIDE_TYPING_KEY, "webmush.hideTypingWhileEchoOff");
  assert.equal(HIDE_TYPING_LABEL, "Mask what I type while the MUD has echo off");
  assert.equal(
    HIDE_TYPING_NOTE,
    "Some MUDs turn echo off while you enter your password; this setting masks your input " +
      "field whenever echo is turned off.",
  );
  assert.equal(
    DOWNLOAD_LOG_NOTE,
    "When the connection closes and a log was open while connected, the browser saves the log " +
      "file as a download to your device.",
  );
});

test("matching aliases as UTF-8 text is off by default, kept under its own key, and told in the page state", () => {
  const store = memory();
  const setting = new Flag(store);
  assert.equal(setting.on, false);
  assert.equal(ALIASES_UTF8_LABEL, "Match aliases as UTF-8 text in a UTF-8 world");
  const keys = [ALIASES_UTF8_KEY, DOWNLOAD_LOG_KEY, HIDE_TYPING_KEY, KEEP_AWAKE_KEY];
  assert.equal(new Set(keys).size, keys.length);
  assert.match(ALIASES_UTF8_KEY, /^webmush\./);
  const measured = {
    width: 800,
    height: 400,
    fontFamily: "monospace",
    fontSize: 13,
    charWidth: 8,
    lineHeight: 16,
    focused: true,
    dark: false,
    devicePixelRatio: 1,
  };
  const off = pageStateFrom({ ...measured, aliasesUtf8: setting.on });
  assert.equal("aliasesUtf8" in off, false, "off is left out, as MUSHclient's behaviour");
  setting.set(true);
  const on = pageStateFrom({ ...measured, aliasesUtf8: setting.on });
  assert.equal(on.aliasesUtf8, true);
  assert.equal(samePageState(off, on), false, "a change is sent to the engine");
  assert.equal(samePageState(on, pageStateFrom({ ...measured, aliasesUtf8: true })), true);
  assert.deepEqual(
    checkMessage("page", { version: PROTOCOL_VERSION, kind: "pageState", page: on }),
    [],
  );
  assert.equal(
    checkMessage("page", {
      version: PROTOCOL_VERSION,
      kind: "pageState",
      page: { ...on, aliasesUtf8: "yes" },
    }).length,
    1,
  );
});
